const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

let stockReserved = false;
let stockReleased = false;
let enqueueCalls = 0;
let stripeCalls = 0;

class IdempotencyError extends Error {}
class ValidationError extends Error {}
class PricingError extends Error {}
class OrderCreationError extends Error {}

const mocks = {
  idempotency: {
    IdempotencyError,
    validateRequestId: value => value,
    buildRequestFingerprint: () => "fingerprint",
    getOrCreatePaymentAttempt: async () => ({ status: "new", existing: false })
  },
  catalog: {
    getFormules: async () => [],
    getProduits: async () => [],
    getDessertsConfigurables: async () => [],
    getCommandesConfig: async () => ({})
  },
  validation: {
    validateCartIntent: async () => ({
      lignes: [{ type: "formule", formuleNom: "Test" }]
    }),
    validateScheduleIntent: () => ({
      modeReception: "retrait",
      date: "2026-12-10",
      creneau: "12:00"
    }),
    ValidationError
  },
  pricing: {
    calculateValidatedOrder: () => ({
      sousTotalCentimes: 1000,
      montants: { totalCentimes: 1000, devise: "eur" }
    }),
    PricingError
  },
  delivery: { getDeliveryDistance: async () => ({ distanceKm: 0 }) },
  order: {
    createPendingPaymentAttempt: async () => ({
      commandeId: "commande_panne_test",
      numeroCommande: "CDC-PANNE-TEST",
      montants: { totalCentimes: 1000, devise: "eur" }
    }),
    reserveOrderStock: async () => { stockReserved = true; },
    finalizeFreeOrder: async () => ({}),
    OrderCreationError
  },
  stripe: {
    enqueueCheckoutRecovery: async () => {
      enqueueCalls++;
      throw new Error("Cloud Tasks indisponible");
    },
    createCheckoutSession: async () => {
      stripeCalls++;
      throw new Error("Stripe indisponible");
    },
    sendNewOrderNotificationEmail: async () => ({})
  },
  promotionAdmin: {
    validatePromotionCode: async () => null,
    releasePromotionReservation: async () => { stockReleased = true; }
  }
};

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (parent?.filename?.endsWith("/createPayment.js")) {
    const map = {
      "./idempotency": "idempotency",
      "./catalog": "catalog",
      "./validation": "validation",
      "./pricing": "pricing",
      "./delivery": "delivery",
      "./order": "order",
      "./stripe": "stripe",
      "./promotionAdmin": "promotionAdmin"
    };
    if (map[request]) return mocks[map[request]];
  }
  if (request === "firebase-admin/firestore") {
    return { getFirestore: () => ({}) };
  }
  return originalLoad.call(this, request, parent, isMain);
};

let paymentModule;
try {
  paymentModule = require("../createPayment");
} finally {
  Module._load = originalLoad;
}

test("Cloud Tasks et Stripe indisponibles : le stock reste réservé", async () => {
  stockReserved = false;
  stockReleased = false;
  enqueueCalls = 0;
  stripeCalls = 0;

  await assert.rejects(
    paymentModule.createPayment({
      requestId: "panne_combinee_test",
      lignes: [{ type: "formule", formuleNom: "Test" }],
      modeReception: "retrait",
      creneau: "12:00",
      date: "2026-12-10",
      client: {}
    }),
    error => error.code === "PAYMENT_PROVIDER_ERROR"
  );

  assert.equal(enqueueCalls, 1, "Cloud Tasks doit avoir été appelé");
  assert.equal(stripeCalls, 1, "Stripe doit avoir été appelé malgré l'échec Cloud Tasks");
  assert.equal(stockReserved, true, "la réservation de stock doit rester active");
  assert.equal(stockReleased, false, "aucune libération du stock ne doit avoir lieu");
});
