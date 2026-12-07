const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const documents = new Map();

function key(collection, id) {
  return `${collection}/${id}`;
}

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
      async get(ref) {
        const value = documents.get(ref._key);
        return {
          exists: value !== undefined,
          data: () => value,
        };
      },

      async getAll(...refs) {
        return Promise.all(refs.map((ref) => this.get(ref)));
      },

      update(ref, data) {
        writes.push({ type: "update", ref, data });
      },

      create(ref, data) {
        writes.push({ type: "create", ref, data });
      },
    };

    const result = await callback(transaction);

    for (const write of writes) {
      if (write.type === "create" && documents.has(write.ref._key)) {
        throw new Error("Document already exists");
      }

      documents.set(write.ref._key, {
        ...(documents.get(write.ref._key) || {}),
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

  if (request === "./idempotency" && parent?.filename?.endsWith("/order.js")) {
    return { validateRequestId: (value) => value };
  }

  return originalLoad.call(this, request, parent, isMain);
};

let order;

try {
  order = require("../order");
} finally {
  Module._load = originalLoad;
}

const requestId = "stock_safety_test_123";
const commandeId = "commande_stock_test";

function prepareAttempt(overrides = {}) {
  documents.clear();

  documents.set(key("paymentAttempts", requestId), {
    status: "awaiting_payment",
    commandeId,
    numeroCommande: "CDC-STOCK-TEST",
    orderData: {
      requestId,
      commandeId,
      lignes: [
        {
          type: "produit",
          produitId: "produit_A",
          quantite: 2,
        },
      ],
    },
    ...overrides,
  });
}

test("refuse une réservation existante dont les quantités ne correspondent pas à la commande", async () => {
  prepareAttempt();

  documents.set(key("stockReservations", requestId), {
    requestId,
    status: "reserved",
    items: [{ productId: "produit_A", quantity: 1 }],
  });

  await assert.rejects(
    order.reserveOrderStock({ requestId }),
    { code: "STOCK_RESERVATION_INCONSISTENT" }
  );
});

test("refuse une commande déjà payée si sa réservation de stock est encore active", async () => {
  prepareAttempt({
    stripeCheckoutSessionId: "cs_stock_test",
  });

  documents.set(key("commandes", commandeId), {
    requestId,
    commandeId,
    numeroCommande: "CDC-STOCK-TEST",
    paiement: {
      provider: "stripe",
      statut: "paye",
      transactionId: "pi_stock_test",
      checkoutSessionId: "cs_stock_test",
    },
  });

  documents.set(key("stockReservations", requestId), {
    requestId,
    status: "reserved",
    stripeCheckoutSessionId: "cs_stock_test",
    items: [{ productId: "produit_A", quantity: 2 }],
  });

  await assert.rejects(
    order.finalizePaidOrder({
      requestId,
      transactionId: "pi_stock_test",
    }),
    { code: "STOCK_RESERVATION_INCONSISTENT" }
  );
});


test("un échec asynchrone tardif ne modifie pas une tentative déjà payée", async () => {
  prepareAttempt({ status: "paid", stripeCheckoutSessionId: "cs_stock_test" });
  documents.set(key("stockReservations", requestId), {
    status: "consumed",
    stripeCheckoutSessionId: "cs_stock_test",
    items: [{ productId: "produit_A", quantity: 2 }],
  });
  documents.set(key("produits", "produit_A"), { stockReserve: 0 });

  const result = await order.markCheckoutAsyncPaymentFailed({
    requestId, stripeCheckoutSessionId: "cs_stock_test",
  });
  assert.equal(result.failed, false);
  assert.equal(documents.get(key("paymentAttempts", requestId)).status, "paid");
  assert.equal(documents.get(key("stockReservations", requestId)).status, "consumed");
  assert.equal(documents.get(key("produits", "produit_A")).stockReserve, 0);
});

test("un échec asynchrone avec une mauvaise session ne libère pas le stock", async () => {
  prepareAttempt({ stripeCheckoutSessionId: "cs_stock_test" });
  documents.set(key("stockReservations", requestId), {
    status: "reserved",
    stripeCheckoutSessionId: "cs_stock_test",
    items: [{ productId: "produit_A", quantity: 2 }],
  });
  documents.set(key("produits", "produit_A"), { stockReserve: 2 });

  const result = await order.markCheckoutAsyncPaymentFailed({
    requestId, stripeCheckoutSessionId: "cs_different",
  });
  assert.equal(result.failed, false);
  assert.equal(result.reason, "session_mismatch");
  assert.equal(documents.get(key("paymentAttempts", requestId)).status, "awaiting_payment");
  assert.equal(documents.get(key("stockReservations", requestId)).status, "reserved");
  assert.equal(documents.get(key("produits", "produit_A")).stockReserve, 2);
});

test("un échec asynchrone valide libère le stock et marque failed atomiquement", async () => {
  prepareAttempt({ stripeCheckoutSessionId: "cs_stock_test" });
  documents.set(key("stockReservations", requestId), {
    status: "reserved",
    stripeCheckoutSessionId: "cs_stock_test",
    items: [{ productId: "produit_A", quantity: 2 }],
  });
  documents.set(key("produits", "produit_A"), { stockReserve: 2 });

  const result = await order.markCheckoutAsyncPaymentFailed({
    requestId, stripeCheckoutSessionId: "cs_stock_test",
  });
  assert.equal(result.failed, true);
  assert.equal(documents.get(key("paymentAttempts", requestId)).status, "failed");
  assert.equal(documents.get(key("paymentAttempts", requestId)).stockReserved, false);
  assert.equal(documents.get(key("stockReservations", requestId)).status, "released");
  assert.equal(documents.get(key("produits", "produit_A")).stockReserve, 0);
});

test("un rejeu du même échec asynchrone ne libère pas le stock deux fois", async () => {
  prepareAttempt({
    status: "failed",
    stripeCheckoutSessionId: "cs_stock_test",
    stockReserved: false,
    stockReservationStatus: "released",
  });
  documents.set(key("stockReservations", requestId), {
    status: "released",
    stripeCheckoutSessionId: "cs_stock_test",
    items: [{ productId: "produit_A", quantity: 2 }],
  });
  documents.set(key("produits", "produit_A"), { stockReserve: 0 });

  const result = await order.markCheckoutAsyncPaymentFailed({
    requestId, stripeCheckoutSessionId: "cs_stock_test",
  });

  assert.equal(result.failed, false);
  assert.equal(result.reason, "already_failed");
  assert.equal(documents.get(key("paymentAttempts", requestId)).status, "failed");
  assert.equal(documents.get(key("stockReservations", requestId)).status, "released");
  assert.equal(documents.get(key("produits", "produit_A")).stockReserve, 0);
});

test("un rejeu avec une autre session ne reprend pas la libération promotionnelle", async () => {
  prepareAttempt({
    status: "failed",
    stripeCheckoutSessionId: "cs_stock_test",
  });
  documents.set(key("stockReservations", requestId), {
    status: "released",
    stripeCheckoutSessionId: "cs_stock_test",
    items: [{ productId: "produit_A", quantity: 2 }],
  });

  const result = await order.markCheckoutAsyncPaymentFailed({
    requestId, stripeCheckoutSessionId: "cs_different",
  });

  assert.equal(result.failed, false);
  assert.equal(result.reason, "session_mismatch");
});
