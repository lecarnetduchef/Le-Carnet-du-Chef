const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const documents = new Map();
const tasks = [];
let stripeRetrieveCalls = 0;
let stripeCreateCalls = 0;
let stripeCreateFails = true;

const key = (collection, id) => `${collection}/${id}`;

const db = {
  collection(name) {
    return {
      doc(id) {
        const k = key(name, id);
        return {
          id,
          get: async () => ({
            exists: documents.has(k),
            data: () => documents.get(k)
          }),
          update: async (data) => {
            if (!documents.has(k)) throw new Error(`Document absent : ${k}`);
            documents.set(k, { ...documents.get(k), ...data });
          }
        };
      }
    };
  }
};

const fakeTimestamp = {
  now: () => new Date(),
  fromMillis: (value) => ({ toMillis: () => value })
};

class FakeStripe {
  constructor() {
    this.checkout = {
      sessions: {
        create: async () => {
          stripeCreateCalls++;
          if (stripeCreateFails) throw new Error("Stripe indisponible");
          return {
            id: "cs_test_recovered",
            url: "https://checkout.stripe.test/recovered",
            created: 1800000000
          };
        },
        retrieve: async (id) => {
          stripeRetrieveCalls++;
          return {
            id,
            url: "https://checkout.stripe.test/session",
            status: "open",
            created: 1800000000
          };
        }
      }
    };
  }
}

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === "stripe") return FakeStripe;
  if (request === "firebase-admin/firestore") {
    return { getFirestore: () => db, Timestamp: fakeTimestamp, FieldValue: {} };
  }
  if (request === "firebase-admin/functions") {
    return {
      getFunctions: () => ({
        taskQueue: () => ({
          enqueue: async (data, options) => tasks.push({ data, options })
        })
      })
    };
  }
  if (request === "./idempotency" && parent?.filename?.endsWith("/stripe.js")) {
    return { validateRequestId: (value) => value };
  }
  if (request === "./promotionAdmin" && parent?.filename?.endsWith("/stripe.js")) {
    return {
      handleExpiredCheckoutReservation: async () => ({ handled: true }),
      releasePromotionReservation: async () => ({ released: true })
    };
  }
  if (request === "./order" && parent?.filename?.endsWith("/stripe.js")) {
    return {
      finalizePaidOrder: async () => ({ handled: true }),
      releaseOrderStockReservation: async () => ({ released: true }),
      OrderCreationError: class OrderCreationError extends Error {},
      attachInvoiceToOrder: async () => ({ handled: true })
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

let stripeModule;
try {
  process.env.STRIPE_SECRET_KEY = "sk_test_fake";
  stripeModule = require("../stripe");
} finally {
  Module._load = originalLoad;
}

test("la reprise répare les réservations d'une session Stripe existante", async () => {
  documents.clear();
  tasks.length = 0;
  stripeRetrieveCalls = 0;

  const requestId = "recovery_test_1";
  const sessionId = "cs_test_existing";
  const expiry = Date.now() + 600000;

  documents.set(key("paymentAttempts", requestId), {
    status: "awaiting_payment",
    commandeId: "commande_test",
    numeroCommande: "CDC-TEST",
    checkoutUrl: "https://checkout.stripe.test/session",
    stripeCheckoutSessionId: sessionId,
    orderData: { lignes: [], montants: {} }
  });

  documents.set(key("stockReservations", requestId), {
    status: "reserved",
    expiresAt: fakeTimestamp.fromMillis(expiry),
    items: []
  });

  documents.set(key("promotionReservations", requestId), {
    status: "reserved",
    phase: "preview"
  });

  const result = await stripeModule.recoverCheckoutSession({ requestId });

  assert.equal(result.alreadyCreated, true);
  assert.equal(result.stripeCheckoutSessionId, sessionId);
  assert.equal(stripeRetrieveCalls, 1);

  const stock = documents.get(key("stockReservations", requestId));
  assert.equal(stock.stripeCheckoutSessionId, sessionId);
  assert.equal(stock.expiresAt.toMillis(), expiry);

  const promotion = documents.get(key("promotionReservations", requestId));
  assert.equal(promotion.phase, "checkout");
  assert.equal(promotion.stripeCheckoutSessionId, sessionId);
  assert.equal(promotion.expiresAt.toMillis(), expiry);

  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].data.phase, "checkout");
  assert.equal(tasks[0].data.stripeCheckoutSessionId, sessionId);
});

test("la reprise ne contacte pas Stripe pour une tentative déjà payée", async () => {
  documents.clear();
  stripeRetrieveCalls = 0;

  documents.set(key("paymentAttempts", "recovery_paid"), {
    status: "paid",
    commandeId: "commande_payee"
  });

  const result = await stripeModule.recoverCheckoutSession({
    requestId: "recovery_paid"
  });

  assert.deepEqual(result, { recovered: false, reason: "paid" });
  assert.equal(stripeRetrieveCalls, 0);
});


test("la reprise périodique répare une réservation promotionnelle incomplète", async () => {
  documents.clear();
  tasks.length = 0;
  stripeRetrieveCalls = 0;

  const requestId = "recovery_promo_repair";
  const sessionId = "cs_test_promo_repair";
  const expiry = Date.now() + 600000;

  documents.set(key("paymentAttempts", requestId), {
    status: "awaiting_payment",
    commandeId: "commande_test",
    numeroCommande: "CDC-TEST",
    checkoutUrl: "https://checkout.stripe.test/session",
    stripeCheckoutSessionId: sessionId,
    stockReserved: true,
    orderData: { lignes: [], montants: {} }
  });

  documents.set(key("stockReservations", requestId), {
    status: "reserved",
    expiresAt: fakeTimestamp.fromMillis(expiry),
    stripeCheckoutSessionId: sessionId,
    items: []
  });

  documents.set(key("promotionReservations", requestId), {
    status: "reserved",
    phase: "preview"
  });

  const originalCollection = db.collection.bind(db);
  db.collection = (name) => {
    const collection = originalCollection(name);
    collection.where = (field, operator, value) => ({
      get: async () => ({
        docs: [...documents.entries()]
          .filter(([k, data]) => k.startsWith(name + "/") && data[field] === value)
          .map(([k, data]) => ({
            id: k.slice(name.length + 1),
            data: () => data
          }))
      })
    });
    return collection;
  };

  try {
    const result = await stripeModule.retryPendingCheckoutSessions();

    assert.equal(result.recovered, 1);
    assert.equal(result.failed, 0);
    assert.equal(stripeRetrieveCalls, 1);

    const promotion = documents.get(key("promotionReservations", requestId));
    assert.equal(promotion.phase, "checkout");
    assert.equal(promotion.stripeCheckoutSessionId, sessionId);
    assert.equal(promotion.expiresAt.toMillis(), expiry);
  } finally {
    db.collection = originalCollection;
  }
});


test("la reprise périodique recrée une session après une panne Stripe", async () => {
  documents.clear();
  tasks.length = 0;
  stripeRetrieveCalls = 0;
  stripeCreateCalls = 0;
  stripeCreateFails = true;

  const requestId = "recovery_after_stripe_outage";

  documents.set(key("paymentAttempts", requestId), {
    status: "awaiting_payment",
    commandeId: "commande_reprise",
    numeroCommande: "CDC-REPRISE",
    stockReserved: true,
    orderData: {
      lignes: [{
        type: "formule",
        formuleNom: "Commande test",
        prixUnitaireCentimes: 1000,
        quantite: 1
      }],
      montants: {
        sousTotalCentimes: 1000,
        reductionCentimes: 0,
        totalCentimes: 1000
      },
      client: {}
    }
  });

  documents.set(key("stockReservations", requestId), {
    status: "reserved",
    items: []
  });

  const originalCollection = db.collection.bind(db);
  db.collection = (name) => {
    const collection = originalCollection(name);
    collection.where = (field, operator, value) => ({
      get: async () => ({
        docs: [...documents.entries()]
          .filter(([k, data]) => k.startsWith(name + "/") && data[field] === value)
          .map(([k, data]) => ({
            id: k.slice(name.length + 1),
            data: () => data
          }))
      })
    });
    return collection;
  };

  try {
    const first = await stripeModule.retryPendingCheckoutSessions();

    assert.equal(first.failed, 1);
    assert.equal(stripeCreateCalls, 1);
    assert.equal(
      documents.get(key("paymentAttempts", requestId)).stripeCheckoutSessionId,
      undefined
    );
    assert.equal(
      documents.get(key("stockReservations", requestId)).status,
      "reserved"
    );

    stripeCreateFails = false;

    const second = await stripeModule.retryPendingCheckoutSessions();

    assert.equal(second.recovered, 1);
    assert.equal(second.failed, 0);
    assert.equal(stripeCreateCalls, 2);

    const attempt = documents.get(key("paymentAttempts", requestId));
    const reservation = documents.get(key("stockReservations", requestId));

    assert.equal(attempt.stripeCheckoutSessionId, "cs_test_recovered");
    assert.equal(attempt.checkoutUrl, "https://checkout.stripe.test/recovered");
    assert.equal(reservation.status, "reserved");
    assert.equal(reservation.stripeCheckoutSessionId, "cs_test_recovered");
    assert.equal(typeof reservation.expiresAt.toMillis(), "number");
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].data.stripeCheckoutSessionId, "cs_test_recovered");
  } finally {
    db.collection = originalCollection;
    stripeCreateFails = true;
  }
});
