const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const documents = new Map();
let currentEvent;
let constructEventError = null;

function key(collection, id) {
  return `${collection}/${id}`;
}

const db = {
  collection(name) {
    return {
      doc(id) {
        const documentKey = key(name, id);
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
    const writes = [];
    const transaction = {
      get: async (ref) => ({
        exists: documents.has(ref._key),
        data: () => documents.get(ref._key),
      }),
      set: (ref, data, options = {}) => writes.push({
        type: "set", ref, data, options,
      }),
      update: (ref, data) => writes.push({
        type: "update", ref, data,
      }),
    };

    const result = await callback(transaction);

    for (const write of writes) {
      const previous = documents.get(write.ref._key) || {};
      if (write.type === "set") {
        documents.set(
          write.ref._key,
          write.options.merge ? { ...previous, ...write.data } : write.data
        );
      } else {
        documents.set(write.ref._key, { ...previous, ...write.data });
      }
    }

    return result;
  },
};

class FakeStripe {
  constructor() {
    this.webhooks = {
      constructEvent: () => {
        if (constructEventError) throw constructEventError;
        return currentEvent;
      },
    };
  }
}

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === "stripe") return FakeStripe;

  if (request === "firebase-admin/firestore") {
    return {
      getFirestore: () => db,
      Timestamp: { now: () => new Date() },
    };
  }

  if (request === "./idempotency" && parent?.filename?.endsWith("/stripe.js")) {
    return { validateRequestId: (value) => value };
  }

  if (request === "./promotionAdmin" && parent?.filename?.endsWith("/stripe.js")) {
    return { handleExpiredCheckoutReservation: async () => ({ handled: true }) };
  }

  if (request === "./order" && parent?.filename?.endsWith("/stripe.js")) {
    return {
      finalizePaidOrder: async () => ({ handled: true }),
      OrderCreationError: class OrderCreationError extends Error {},
      attachInvoiceToOrder: async () => ({ handled: true }),
    };
  }

  return originalLoad.call(this, request, parent, isMain);
};

let stripeModule;
try {
  process.env.STRIPE_SECRET_KEY = "sk_test_fake";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_fake";
  stripeModule = require("../stripe");
} finally {
  Module._load = originalLoad;
}

function setEvent(id) {
  currentEvent = {
    id,
    type: "event.type.non.gere",
    data: { object: {} },
  };
}

test("refuse un webhook dont le verrou est encore actif", async () => {
  documents.clear();
  setEvent("evt_lock_active");
  documents.set(key("stripeWebhookEvents", currentEvent.id), {
    status: "processing",
    processingToken: "token_en_cours",
    processingLeaseUntil: new Date(Date.now() + 60_000),
  });

  await assert.rejects(
    stripeModule.handleStripeWebhook("body", "signature"),
    (error) => error.code === "STRIPE_WEBHOOK_BUSY"
      && /déjà en cours de traitement/.test(error.message)
  );

  assert.equal(
    documents.get(key("stripeWebhookEvents", currentEvent.id)).processingToken,
    "token_en_cours"
  );
});

test("reprend un webhook dont le verrou a expiré", async () => {
  documents.clear();
  setEvent("evt_lock_expired");
  documents.set(key("stripeWebhookEvents", currentEvent.id), {
    status: "processing",
    processingToken: "ancien_token",
    processingLeaseUntil: new Date(Date.now() - 60_000),
  });

  const result = await stripeModule.handleStripeWebhook("body", "signature");
  const saved = documents.get(key("stripeWebhookEvents", currentEvent.id));

  assert.equal(result.received, true);
  assert.equal(saved.status, "processed");
  assert.equal(saved.processingToken, null);
  assert.equal(saved.processingLeaseUntil, null);
});

test("ne retraite pas un webhook déjà traité", async () => {
  documents.clear();
  setEvent("evt_already_processed");
  documents.set(key("stripeWebhookEvents", currentEvent.id), {
    status: "processed",
  });

  const result = await stripeModule.handleStripeWebhook("body", "signature");

  assert.equal(result.duplicate, true);
  assert.equal(
    documents.get(key("stripeWebhookEvents", currentEvent.id)).status,
    "processed"
  );
});


test("refuse un webhook sans signature Stripe", async () => {
  documents.clear();
  setEvent("evt_missing_signature");

  await assert.rejects(
    stripeModule.handleStripeWebhook("body", ""),
    (error) => error.code === "STRIPE_WEBHOOK_INVALID_SIGNATURE"
  );

  assert.equal(documents.has(key("stripeWebhookEvents", currentEvent.id)), false);
});

test("identifie une signature Stripe invalide sans prendre de verrou", async () => {
  documents.clear();
  setEvent("evt_invalid_signature");
  constructEventError = Object.assign(
    new Error("Signature verification failed"),
    { type: "StripeSignatureVerificationError" }
  );

  try {
    await assert.rejects(
      stripeModule.handleStripeWebhook("body", "signature"),
      (error) => error.code === "STRIPE_WEBHOOK_INVALID_SIGNATURE"
    );
    assert.equal(documents.has(key("stripeWebhookEvents", currentEvent.id)), false);
  } finally {
    constructEventError = null;
  }
});
