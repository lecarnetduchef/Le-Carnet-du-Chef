"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const documents = new Map();
const key = (collection, id) => `${collection}/${id}`;

const db = {
  collection(name) {
    return {
      doc(id) {
        return { id, _key: key(name, id) };
      },
    };
  },

  async runTransaction(callback) {
    const writes = [];

    const transaction = {
      get: async (ref) => ({
        exists: documents.has(ref._key),
        data: () => documents.get(ref._key),
      }),
      create: (ref, data) => writes.push({ type: "create", ref, data }),
      update: (ref, data) => writes.push({ type: "update", ref, data }),
    };

    const result = await callback(transaction);

    for (const write of writes) {
      if (write.type === "create" && documents.has(write.ref._key)) {
        throw new Error("Document déjà existant.");
      }

      if (write.type === "create") {
        documents.set(write.ref._key, write.data);
      } else {
        documents.set(write.ref._key, {
          ...documents.get(write.ref._key),
          ...write.data,
        });
      }
    }

    return result;
  },
};

const originalLoad = Module._load;

Module._load = function(request, parent, isMain) {
  if (request === "firebase-admin/firestore") {
    return {
      getFirestore: () => db,
      Timestamp: { now: () => new Date(), fromMillis: (value) => ({ toMillis: () => value, toDate: () => new Date(value) }) },
    };
  }

  if (request === "./idempotency" &&
      parent?.filename?.endsWith("/promotionAdmin.js")) {
    return { validateRequestId: (value) => value };
  }

  return originalLoad.call(this, request, parent, isMain);
};

let promotionAdmin;

try {
  promotionAdmin = require("../promotionAdmin");
} finally {
  Module._load = originalLoad;
}

const requestId = "test_request_123456";
const code = "CDC-TEST";
const campaignId = "campaign_test";
const subtotal = 5000;

function prepare({
  reservation = false,
  active = true,
  expired = false,
  nombreUtilisations = 0,
  reservationsCampagne = reservation ? 1 : 0,
  utilisationMax = 50,
} = {}) {
  documents.clear();

  const now = Date.now();

  documents.set(key("promotionCodes", code), {
    code,
    campaignId,
    active: true,
    utilisations: 0,
    reservations: reservation ? 1 : 0,
    utilisationMax: 5,
  });

  documents.set(key("promotionCampaigns", campaignId), {
    type: "percentage",
    pourcentage: 20,
    plafondCentimes: null,
    commandeMinimumCentimes: 0,
    nombreUtilisations,
    reservations: reservationsCampagne,
    utilisationMax,
    active,
    dateDebut: null,
    dateFin: expired ? { toMillis: () => now - 1000 } : null,
  });

  if (reservation) {
    documents.set(key("promotionReservations", requestId), {
      requestId,
      code,
      campaignId,
      status: "reserved",
    });
  }
}

test("reprend une réservation active après désactivation de la campagne", async () => {
  prepare({ reservation: true, active: false });

  const result = await promotionAdmin.validatePromotionCode(code, subtotal, requestId);

  assert.equal(result.reductionCentimes, 1000);
  assert.equal(documents.get(key("promotionCodes", code)).reservations, 1);
});

test("refuse de reprendre une réservation active après expiration de la campagne", async () => {
  prepare({ reservation: true, expired: true });

  await assert.rejects(
    promotionAdmin.validatePromotionCode(code, subtotal, requestId),
    { code: "PROMO_EXPIRED" }
  );

  assert.equal(documents.get(key("promotionCodes", code)).reservations, 1);
});

test("refuse une nouvelle réservation si la campagne est désactivée", async () => {
  prepare({ active: false });

  await assert.rejects(
    promotionAdmin.validatePromotionCode(code, subtotal, requestId),
    { code: "PROMO_INACTIVE" }
  );

  assert.equal(documents.has(key("promotionReservations", requestId)), false);
});

test("refuse une nouvelle réservation si la campagne est expirée", async () => {
  prepare({ expired: true });

  await assert.rejects(
    promotionAdmin.validatePromotionCode(code, subtotal, requestId),
    { code: "PROMO_EXPIRED" }
  );

  assert.equal(documents.has(key("promotionReservations", requestId)), false);
});


test("refuse une nouvelle réservation lorsque le plafond global est atteint", async () => {
  prepare({ nombreUtilisations: 50, utilisationMax: 50 });

  await assert.rejects(
    promotionAdmin.validatePromotionCode(code, subtotal, requestId),
    { code: "PROMO_LIMIT_REACHED" }
  );

  assert.equal(documents.get(key("promotionCampaigns", campaignId)).reservations, 0);
  assert.equal(documents.get(key("promotionCampaigns", campaignId)).nombreUtilisations, 50);
  assert.equal(documents.get(key("promotionCodes", code)).reservations, 0);
  assert.equal(documents.has(key("promotionReservations", requestId)), false);
});

test("accepte la dernière place disponible et réserve le quota global", async () => {
  prepare({ nombreUtilisations: 49, utilisationMax: 50 });

  await promotionAdmin.validatePromotionCode(code, subtotal, requestId);

  assert.equal(documents.get(key("promotionCampaigns", campaignId)).reservations, 1);
  assert.equal(documents.get(key("promotionCampaigns", campaignId)).nombreUtilisations, 49);
  assert.equal(documents.get(key("promotionCodes", code)).reservations, 1);
  assert.equal(documents.get(key("promotionReservations", requestId)).status, "reserved");
});

test("reprend une réservation active même lorsque le plafond global est atteint", async () => {
  prepare({
    reservation: true,
    nombreUtilisations: 49,
    reservationsCampagne: 1,
    utilisationMax: 50,
  });

  const result = await promotionAdmin.validatePromotionCode(code, subtotal, requestId);

  assert.equal(result.reductionCentimes, 1000);
  assert.equal(documents.get(key("promotionCampaigns", campaignId)).reservations, 1);
  assert.equal(documents.get(key("promotionCampaigns", campaignId)).nombreUtilisations, 49);
  assert.equal(documents.get(key("promotionCodes", code)).reservations, 1);
});


test("libère une réservation preview après échec de programmation", async () => {
  prepare({ reservation: true });

  const expiresAt = Date.now() - 1000;
  documents.set(key("promotionReservations", requestId), {
    requestId,
    code,
    campaignId,
    status: "reserved",
    phase: "preview",
    expiresAt: { toMillis: () => expiresAt },
  });

  const result = await promotionAdmin.releasePreviewReservationAfterEnqueueFailure({
    requestId, code, expiresAt
  });

  assert.equal(result.released, true);
  assert.equal(documents.get(key("promotionReservations", requestId)).status, "released");
  assert.equal(documents.get(key("promotionCodes", code)).reservations, 0);
  assert.equal(documents.get(key("promotionCampaigns", campaignId)).reservations, 0);
});

test("ne libère pas une réservation preview dont l'expiration a changé", async () => {
  prepare({ reservation: true });

  const expiresAt = Date.now() - 1000;
  documents.set(key("promotionReservations", requestId), {
    requestId, code, campaignId,
    status: "reserved",
    phase: "preview",
    expiresAt: { toMillis: () => expiresAt + 5000 },
  });

  const result = await promotionAdmin.releasePreviewReservationAfterEnqueueFailure({
    requestId, code, expiresAt
  });

  assert.equal(result.released, false);
  assert.equal(result.reason, "reservation_changed");
  assert.equal(documents.get(key("promotionCodes", code)).reservations, 1);
});

test("ne libère pas une réservation preview si une tentative de paiement existe", async () => {
  prepare({ reservation: true });

  const expiresAt = Date.now() - 1000;
  documents.set(key("promotionReservations", requestId), {
    requestId, code, campaignId,
    status: "reserved",
    phase: "preview",
    expiresAt: { toMillis: () => expiresAt },
  });
  documents.set(key("paymentAttempts", requestId), { status: "awaiting_payment" });

  const result = await promotionAdmin.releasePreviewReservationAfterEnqueueFailure({
    requestId, code, expiresAt
  });

  assert.equal(result.released, false);
  assert.equal(result.reason, "payment_attempt_exists");
  assert.equal(documents.get(key("promotionCodes", code)).reservations, 1);
});
