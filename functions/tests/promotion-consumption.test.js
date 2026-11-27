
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
        const documentId = id || `generated_${documents.size}`;
        return {
          id: documentId,
          _key: key(collectionName, documentId),
        };
      },
    };
  },

  async runTransaction(callback) {
    const writes = [];

    const transaction = {
      get: async (ref) => snapshot(ref),

      getAll: async (...refs) => refs.map(snapshot),

      update(ref, data) {
        writes.push({ type: "update", ref, data: clone(data) });
      },

      create(ref, data) {
        writes.push({ type: "create", ref, data: clone(data) });
      },
    };

    const result = await callback(transaction);

    for (const write of writes) {
      if (write.type === "create") {
        if (documents.has(write.ref._key)) {
          throw new Error(`Document déjà existant : ${write.ref._key}`);
        }
        documents.set(write.ref._key, clone(write.data));
      } else {
        if (!documents.has(write.ref._key)) {
          throw new Error(`Document absent : ${write.ref._key}`);
        }
        documents.set(write.ref._key, {
          ...documents.get(write.ref._key),
          ...clone(write.data),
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
      Timestamp: { now: () => new Date() },
    };
  }

  if (
    request === "./idempotency" &&
    parent?.filename?.endsWith("/order.js")
  ) {
    return {
      validateRequestId: (value) => value,
    };
  }

  return originalLoad.call(this, request, parent, isMain);
};

let order;

try {
  order = require("../order");
} finally {
  Module._load = originalLoad;
}

const requestId = "promo_consumption_test_123";
const commandeId = "commande_promo_test_123";
const transactionId = "pi_promo_test_123";
const code = "CDC-TEST";
const campaignId = "campagne_test";

function prepare(status, totalCentimes) {
  documents.clear();

  const promotion = { code, campaignId };

  documents.set(key("paymentAttempts", requestId), {
    status: "awaiting_payment",
    commandeId,
    numeroCommande: "CDC-PROMO-123",
    paymentTransactionId: transactionId,
    stripeCheckoutSessionId: "cs_promo_test",
    orderData: {
      requestId,
      commandeId,
      numeroCommande: "CDC-PROMO-123",
      promotion,
      lignes: [],
      montants: {
        sousTotalCentimes: status === "free" ? 1000 : 2000,
        reductionCentimes: status === "free" ? 1000 : 500,
        sousTotalApresRemiseCentimes: status === "free" ? 0 : 1500,
        fraisLivraisonCentimes: 0,
        totalCentimes,
      },
      paiement: {},
    },
  });

  documents.set(key("promotionReservations", requestId), {
    status: "reserved",
    code,
    campaignId,
  });

  documents.set(key("promotionCodes", code), {
    reservations: 1,
    utilisations: 2,
  });

  documents.set(key("promotionCampaigns", campaignId), {
    nombreUtilisations: 7,
    reservations: 1,
    utilisationMax: 50,
  });
}

function assertConsumedCounters() {
  assert.deepEqual(
    documents.get(key("promotionCodes", code)),
    {
      reservations: 0,
      utilisations: 3,
      updatedAt: assert.anything,
    }
  );
}

test("consomme les compteurs après une commande payée par Stripe", async () => {
  prepare("paid", 1500);

  const result = await order.finalizePaidOrder({
    requestId,
    transactionId,
    stripeCheckoutSessionId: "cs_promo_test",
  });

  assert.equal(result.idempotent, false);
  assert.equal(documents.get(key("promotionCodes", code)).reservations, 0);
  assert.equal(documents.get(key("promotionCodes", code)).utilisations, 3);
  assert.equal(documents.get(key("promotionCampaigns", campaignId)).nombreUtilisations, 8);
  assert.equal(documents.get(key("promotionCampaigns", campaignId)).reservations, 0);
  assert.equal(documents.get(key("promotionReservations", requestId)).status, "consumed");
});

test("ne consomme pas deux fois les compteurs après un paiement Stripe", async () => {
  prepare("paid", 1500);

  await order.finalizePaidOrder({
    requestId,
    transactionId,
    stripeCheckoutSessionId: "cs_promo_test",
  });

  const result = await order.finalizePaidOrder({
    requestId,
    transactionId,
    stripeCheckoutSessionId: "cs_promo_test",
  });

  assert.equal(result.idempotent, true);
  assert.equal(documents.get(key("promotionCodes", code)).reservations, 0);
  assert.equal(documents.get(key("promotionCodes", code)).utilisations, 3);
  assert.equal(documents.get(key("promotionCampaigns", campaignId)).nombreUtilisations, 8);
  assert.equal(documents.get(key("promotionCampaigns", campaignId)).reservations, 0);
});

test("consomme les compteurs pour une commande offerte", async () => {
  prepare("free", 0);

  const result = await order.finalizeFreeOrder({ requestId });

  assert.equal(result.idempotent, false);
  assert.equal(documents.get(key("promotionCodes", code)).reservations, 0);
  assert.equal(documents.get(key("promotionCodes", code)).utilisations, 3);
  assert.equal(documents.get(key("promotionCampaigns", campaignId)).nombreUtilisations, 8);
  assert.equal(documents.get(key("promotionCampaigns", campaignId)).reservations, 0);
  assert.equal(documents.get(key("promotionReservations", requestId)).status, "consumed");
});

test("ne consomme pas deux fois les compteurs après une commande offerte", async () => {
  prepare("free", 0);

  await order.finalizeFreeOrder({ requestId });

  const result = await order.finalizeFreeOrder({ requestId });

  assert.equal(result.idempotent, true);
  assert.equal(documents.get(key("promotionCodes", code)).reservations, 0);
  assert.equal(documents.get(key("promotionCodes", code)).utilisations, 3);
  assert.equal(documents.get(key("promotionCampaigns", campaignId)).nombreUtilisations, 8);
  assert.equal(documents.get(key("promotionCampaigns", campaignId)).reservations, 0);
});
