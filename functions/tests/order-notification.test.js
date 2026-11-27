"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const documents = new Map();

const db = {
  collection(name) {
    return {
      doc(id) {
        const documentKey = `${name}/${id}`;
        return {
          get: async () => ({
            exists: documents.has(documentKey),
            data: () => documents.get(documentKey),
          }),
          set: async (data, options = {}) => {
            const previous = documents.get(documentKey) || {};
            documents.set(
              documentKey,
              options.merge ? { ...previous, ...data } : data
            );
          },
        };
      },
    };
  },
};

class FakeStripe {}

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
  process.env.RESEND_API_KEY = "re_test_fake";
  process.env.RESEND_FROM_EMAIL = "test@example.com";
  stripeModule = require("../stripe");
} finally {
  Module._load = originalLoad;
}

const originalFetch = global.fetch;

function prepareOrder(id, overrides = {}) {
  documents.set(`commandes/${id}`, {
    numeroCommande: "CDC-TEST-001",
    client: {
      prenom: "<script>alert(1)</script>",
      nom: "Client & Test",
      email: "client@example.com",
      telephone: "0600000000",
    },
    montants: { totalCentimes: 2500 },
    lignes: [{ nom: "<b>Plat</b>", quantite: 2 }],
    ...overrides,
  });
}

test("envoie la notification et enregistre son statut après succès", async () => {
  documents.clear();
  prepareOrder("commande_test_1");

  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return {
      ok: true,
      json: async () => ({ id: "email_test_123" }),
    };
  };

  try {
    const result = await stripeModule.sendNewOrderNotificationEmail({
      commandeId: "commande_test_1",
      numeroCommande: "CDC-TEST-001",
    });

    assert.equal(result.sent, true);
    assert.equal(result.emailId, "email_test_123");
    assert.equal(request.url, "https://api.resend.com/emails");
    assert.equal(
      request.options.headers["Idempotency-Key"],
      "commande-admin/commande_test_1"
    );

    const body = JSON.parse(request.options.body);
    assert.match(body.html, /&lt;script&gt;/);
    assert.match(body.html, /Client &amp; Test/);
    assert.match(body.html, /&lt;b&gt;Plat&lt;\/b&gt;/);

    const saved = documents.get("commandes/commande_test_1");
    assert.equal(saved.notifications.commandeAdmin.status, "sent");
    assert.equal(saved.notifications.commandeAdmin.messageId, "email_test_123");
  } finally {
    global.fetch = originalFetch;
  }
});

test("ne marque pas la notification envoyée si Resend échoue", async () => {
  documents.clear();
  prepareOrder("commande_test_2");

  global.fetch = async () => ({
    ok: false,
    status: 503,
    text: async () => "Service unavailable",
  });

  try {
    await assert.rejects(
      stripeModule.sendNewOrderNotificationEmail({
        commandeId: "commande_test_2",
        numeroCommande: "CDC-TEST-002",
      }),
      /Resend 503/
    );

    const saved = documents.get("commandes/commande_test_2");
    assert.equal(saved.notifications?.commandeAdmin?.status, undefined);
  } finally {
    global.fetch = originalFetch;
  }
});

test("ne renvoie pas une notification déjà enregistrée comme envoyée", async () => {
  documents.clear();
  prepareOrder("commande_test_3", {
    notifications: {
      commandeAdmin: {
        status: "sent",
        messageId: "email_already_sent",
      },
    },
  });

  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    throw new Error("Resend ne devrait pas être appelé");
  };

  try {
    const result = await stripeModule.sendNewOrderNotificationEmail({
      commandeId: "commande_test_3",
      numeroCommande: "CDC-TEST-003",
    });

    assert.equal(result.sent, true);
    assert.equal(result.idempotent, true);
    assert.equal(result.emailId, "email_already_sent");
    assert.equal(fetchCalls, 0);
  } finally {
    global.fetch = originalFetch;
  }
});
