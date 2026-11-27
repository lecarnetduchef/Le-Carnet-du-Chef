"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const documents = new Map();

function key(collection, id) {
  return `${collection}/${id}`;
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function snapshot(ref) {
  const data = documents.get(ref._key);
  return {
    exists: documents.has(ref._key),
    data: () => clone(data),
  };
}

const db = {
  collection(collectionName) {
    return {
      doc(id) {
        return {
          id,
          _key: key(collectionName, id),
        };
      },
    };
  },

  async runTransaction(callback) {
    const writes = [];
    const transaction = {
      get: async (ref) => snapshot(ref),
      update(ref, data) {
        writes.push({ ref, data: clone(data) });
      },
    };

    const result = await callback(transaction);

    for (const write of writes) {
      if (!documents.has(write.ref._key)) {
        throw new Error(`Document absent : ${write.ref._key}`);
      }
      documents.set(write.ref._key, {
        ...documents.get(write.ref._key),
        ...write.data,
      });
    }

    return result;
  },
};

const originalLoad = Module._load;

Module._load = function(request, parent, isMain) {
  if (request === "firebase-admin/firestore") {
    return {
      getFirestore: () => db,
      Timestamp: { now: () => new Date() },
    };
  }

  if (
    request === "./idempotency" &&
    parent?.filename?.endsWith("/promotionAdmin.js")
  ) {
    return { validateRequestId: (value) => value };
  }

  if (
    request === "./promotions" &&
    parent?.filename?.endsWith("/promotionAdmin.js")
  ) {
    return {
      validateCampaignDefinition: () => {},
      normalizePromotionCode: (value) => value,
    };
  }

  return originalLoad.call(this, request, parent, isMain);
};

let promotionAdmin;

try {
  promotionAdmin = require("../promotionAdmin");
} finally {
  Module._load = originalLoad;
}

const requestId = "promo_release_test_123";
const code = "CDC-TEST";
const campaignId = "campagne_test";
const stripeCheckoutSessionId = "cs_release_test";

function prepare({
  attemptStatus = "awaiting_payment",
  reservationStatus = "reserved",
  campaignReservations = 1,
  codeReservations = 1,
  commandeId = null,
  orderData = null,
} = {}) {
  documents.clear();

  documents.set(key("paymentAttempts", requestId), {
    status: attemptStatus,
    stripeCheckoutSessionId,
    commandeId,
    orderData,
  });

  documents.set(key("promotionReservations", requestId), {
    status: reservationStatus,
    code,
    campaignId,
  });

  documents.set(key("promotionCodes", code), {
    reservations: codeReservations,
    utilisations: 2,
  });

  documents.set(key("promotionCampaigns", campaignId), {
    reservations: campaignReservations,
    nombreUtilisations: 7,
    utilisationMax: 50,
  });
}

function assertReleasedCounters() {
  assert.equal(
    documents.get(key("promotionCodes", code)).reservations,
    0
  );
  assert.equal(
    documents.get(key("promotionCampaigns", campaignId)).reservations,
    0
  );
  assert.equal(
    documents.get(key("promotionReservations", requestId)).status,
    "released"
  );
}

test("libère les compteurs du code et de la campagne à l'expiration Stripe", async () => {
  prepare();

  const result = await promotionAdmin.handleExpiredCheckoutReservation({
    requestId,
    stripeCheckoutSessionId,
  });

  assert.equal(result.handled, true);
  assert.equal(result.released, true);
  assertReleasedCounters();
  assert.equal(
    documents.get(key("promotionCampaigns", campaignId)).nombreUtilisations,
    7
  );
});

test("libère les compteurs lors d'une libération explicite", async () => {
  prepare({ attemptStatus: "creating" });

  const result = await promotionAdmin.releasePromotionReservation(requestId);

  assert.equal(result.released, true);
  assertReleasedCounters();
  assert.equal(
    documents.get(key("promotionCampaigns", campaignId)).nombreUtilisations,
    7
  );
});

test("ne décrémente pas deux fois les compteurs après expiration Stripe", async () => {
  prepare();

  await promotionAdmin.handleExpiredCheckoutReservation({
    requestId,
    stripeCheckoutSessionId,
  });

  const result = await promotionAdmin.handleExpiredCheckoutReservation({
    requestId,
    stripeCheckoutSessionId,
  });

  assert.equal(result.handled, false);
  assert.equal(result.reason, "terminal_status");
  assertReleasedCounters();
});

test("ne décrémente pas deux fois les compteurs après libération explicite", async () => {
  prepare({ attemptStatus: "creating" });

  await promotionAdmin.releasePromotionReservation(requestId);
  const result = await promotionAdmin.releasePromotionReservation(requestId);

  assert.equal(result.released, false);
  assertReleasedCounters();
});

test("ne libère rien si la session Stripe ne correspond pas", async () => {
  prepare();

  const result = await promotionAdmin.handleExpiredCheckoutReservation({
    requestId,
    stripeCheckoutSessionId: "cs_incorrect",
  });

  assert.equal(result.handled, false);
  assert.equal(result.reason, "session_mismatch");
  assert.equal(
    documents.get(key("promotionCodes", code)).reservations,
    1
  );
  assert.equal(
    documents.get(key("promotionCampaigns", campaignId)).reservations,
    1
  );
  assert.equal(
    documents.get(key("promotionReservations", requestId)).status,
    "reserved"
  );
});

test("ne libère rien si la tentative explicite n'est pas éligible", async () => {
  prepare({ attemptStatus: "creating", commandeId: "commande_existante" });

  const result = await promotionAdmin.releasePromotionReservation(requestId);

  assert.equal(result.released, false);
  assert.equal(
    documents.get(key("promotionCodes", code)).reservations,
    1
  );
  assert.equal(
    documents.get(key("promotionCampaigns", campaignId)).reservations,
    1
  );
  assert.equal(
    documents.get(key("promotionReservations", requestId)).status,
    "reserved"
  );
});

test("refuse une expiration si le compteur global est incohérent", async () => {
  prepare({ campaignReservations: 0 });

  await assert.rejects(
    promotionAdmin.handleExpiredCheckoutReservation({
      requestId,
      stripeCheckoutSessionId,
    }),
    { code: "PROMO_COUNTERS_INVALID" }
  );

  assert.equal(
    documents.get(key("promotionCodes", code)).reservations,
    1
  );
  assert.equal(
    documents.get(key("promotionReservations", requestId)).status,
    "reserved"
  );
});
