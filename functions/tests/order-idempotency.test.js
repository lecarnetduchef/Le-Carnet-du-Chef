const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const documents = new Map();

function key(collection, id) {
  return `${collection}/${id}`;
}

const db = {
  collection(collectionName) {
    return {
      doc(id) {
        const documentKey = key(collectionName, id);
        return {
          id,
          _key: documentKey,
          get: async () => ({
            exists: documents.has(documentKey),
            data: () => documents.get(documentKey),
          }),
        };
      },
    };
  },

  async runTransaction(callback) {
    const transaction = {
      get: async (ref) => ({
        exists: documents.has(ref._key),
        data: () => documents.get(ref._key),
      }),
      update: () => {
        throw new Error("Écriture inattendue pendant une reprise idempotente.");
      },
      create: () => {
        throw new Error("Création inattendue pendant une reprise idempotente.");
      },
      getAll: async () => [],
    };

    return callback(transaction);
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

  if (request === "./idempotency" && parent?.filename?.endsWith("/order.js")) {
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

const requestId = "test_request_123456";
const commandeId = "commande_test_123";
const promotion = {
  code: "CDC-TEST",
  campaignId: "campagne_test",
};

function prepareAttempt(overrides = {}) {
  documents.clear();

  documents.set(key("paymentAttempts", requestId), {
    status: "awaiting_payment",
    commandeId,
    numeroCommande: "CDC-TEST123",
    orderData: {
      requestId,
      commandeId,
      promotion,
      montants: { totalCentimes: 0 },
    },
    ...overrides,
  });
}

function prepareReservation(status = "reserved", overrides = {}) {
  documents.set(key("promotionReservations", requestId), {
    status,
    code: promotion.code,
    campaignId: promotion.campaignId,
    ...overrides,
  });
}

test("réutilise une tentative existante avec réservation active", async () => {
  prepareAttempt();
  prepareReservation("reserved");

  const result = await order.createPendingPaymentAttempt({
    requestId,
    pricing: { promotion },
  });

  assert.equal(result.idempotent, true);
  assert.equal(result.commandeId, commandeId);
  assert.equal(result.orderData.montants.totalCentimes, 0);
});

test("refuse une tentative dont la réservation a été libérée", async () => {
  prepareAttempt();
  prepareReservation("released");

  await assert.rejects(
    order.createPendingPaymentAttempt({
      requestId,
      pricing: { promotion },
    }),
    { code: "PROMO_RESERVATION_NOT_ACTIVE" }
  );
});

test("refuse une tentative existante sans données de commande", async () => {
  prepareAttempt({ orderData: null });
  prepareReservation("reserved");

  await assert.rejects(
    order.createPendingPaymentAttempt({
      requestId,
      pricing: { promotion },
    }),
    { code: "PAYMENT_ATTEMPT_NOT_READY" }
  );
});

test("refuse une reprise gratuite si la commande existante n'est pas offerte", async () => {
  prepareAttempt({ status: "free" });

  documents.set(key("commandes", commandeId), {
    requestId,
    commandeId,
    paiement: {
      provider: "stripe",
      statut: "en_attente",
    },
  });

  await assert.rejects(
    order.finalizeFreeOrder({ requestId }),
    { code: "FREE_ORDER_INCONSISTENT" }
  );
});

test("réutilise une commande offerte déjà finalisée sans double consommation", async () => {
  prepareAttempt({ status: "free" });
  prepareReservation("consumed");

  documents.set(key("commandes", commandeId), {
    requestId,
    commandeId,
    paiement: {
      provider: "promotion",
      statut: "offert",
    },
  });

  const result = await order.finalizeFreeOrder({ requestId });

  assert.equal(result.idempotent, true);
  assert.equal(result.commandeId, commandeId);
  assert.equal(documents.get(key("promotionReservations", requestId)).status, "consumed");
});

test("refuse une reprise Stripe payée sans commande existante", async () => {
  prepareAttempt({ status: "paid" });

  await assert.rejects(
    order.finalizePaidOrder({
      requestId,
      transactionId: "pi_test_123",
    }),
    { code: "PAID_ORDER_INCONSISTENT" }
  );
});

test("réutilise une commande Stripe déjà payée sans nouvelle écriture", async () => {
  const transactionId = "pi_test_123";

  prepareAttempt({
    status: "paid",
    paymentTransactionId: transactionId,
    orderData: {
      requestId,
      commandeId,
      promotion,
      montants: { totalCentimes: 1500 },
    },
  });

  documents.set(key("commandes", commandeId), {
    requestId,
    commandeId,
    numeroCommande: "CDC-TEST123",
    paiement: {
      provider: "stripe",
      statut: "paye",
      transactionId,
    },
  });

  const result = await order.finalizePaidOrder({
    requestId,
    transactionId,
  });

  assert.equal(result.idempotent, true);
  assert.equal(result.commandeId, commandeId);
  assert.equal(result.numeroCommande, "CDC-TEST123");
});

test("refuse une reprise Stripe avec une référence de transaction différente", async () => {
  const transactionId = "pi_test_123";

  prepareAttempt({
    status: "paid",
    paymentTransactionId: transactionId,
  });

  documents.set(key("commandes", commandeId), {
    requestId,
    commandeId,
    paiement: {
      provider: "stripe",
      statut: "paye",
      transactionId,
    },
  });

  await assert.rejects(
    order.finalizePaidOrder({
      requestId,
      transactionId: "pi_test_456",
    }),
    { code: "PAID_ORDER_INCONSISTENT" }
  );
});

test("refuse une reprise Stripe avec une session Checkout différente", async () => {
  const transactionId = "pi_test_123";
  const sessionId = "cs_test_original";

  prepareAttempt({
    status: "paid",
    paymentTransactionId: transactionId,
    stripeCheckoutSessionId: sessionId,
  });

  documents.set(key("commandes", commandeId), {
    requestId,
    commandeId,
    paiement: {
      provider: "stripe",
      statut: "paye",
      transactionId,
      checkoutSessionId: sessionId,
    },
  });

  await assert.rejects(
    order.finalizePaidOrder({
      requestId,
      transactionId,
      stripeCheckoutSessionId: "cs_test_different",
    }),
    { code: "PAID_ORDER_INCONSISTENT" }
  );
});

test("refuse une commande Stripe payée avec une réservation promotionnelle encore active", async () => {
  const transactionId = "pi_test_123";

  prepareAttempt({
    status: "awaiting_payment",
    paymentTransactionId: transactionId,
  });

  prepareReservation("reserved");

  documents.set(key("commandes", commandeId), {
    requestId,
    commandeId,
    paiement: {
      provider: "stripe",
      statut: "paye",
      transactionId,
    },
  });

  documents.set(key("promotionCodes", promotion.code), {
    reservations: 1,
    utilisations: 0,
  });

  documents.set(key("promotionCampaigns", promotion.campaignId), {
    nombreUtilisations: 0,
  });

  await assert.rejects(
    order.finalizePaidOrder({
      requestId,
      transactionId,
    }),
    { code: "PAID_ORDER_INCONSISTENT" }
  );
});

test("refuse une commande Stripe payée si le requestId des données de tentative diffère", async () => {
  const transactionId = "pi_test_123";
  prepareAttempt({
    status: "awaiting_payment",
    paymentTransactionId: transactionId,
    orderData: {
      requestId: "autre_request_123456",
      commandeId,
      promotion,
      montants: { totalCentimes: 1500 },
    },
  });
  prepareReservation("consumed");
  documents.set(key("promotionCodes", promotion.code), {});
  documents.set(key("promotionCampaigns", promotion.campaignId), {});
  documents.set(key("commandes", commandeId), {
    requestId,
    commandeId,
    paiement: { provider: "stripe", statut: "paye", transactionId },
  });

  await assert.rejects(
    order.finalizePaidOrder({ requestId, transactionId }),
    { code: "PAID_ORDER_INCONSISTENT" }
  );
});

test("refuse une commande Stripe payée si le commandeId des données de tentative diffère", async () => {
  const transactionId = "pi_test_123";
  prepareAttempt({
    status: "awaiting_payment",
    paymentTransactionId: transactionId,
    orderData: {
      requestId,
      commandeId: "autre_commande_123",
      promotion,
      montants: { totalCentimes: 1500 },
    },
  });
  prepareReservation("consumed");
  documents.set(key("promotionCodes", promotion.code), {});
  documents.set(key("promotionCampaigns", promotion.campaignId), {});
  documents.set(key("commandes", commandeId), {
    requestId,
    commandeId,
    paiement: { provider: "stripe", statut: "paye", transactionId },
  });

  await assert.rejects(
    order.finalizePaidOrder({ requestId, transactionId }),
    { code: "PAID_ORDER_INCONSISTENT" }
  );
});
