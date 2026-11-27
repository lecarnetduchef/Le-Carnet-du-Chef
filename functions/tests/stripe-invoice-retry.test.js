const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const documents = new Map();
const invoices = new Map();
let emailCalls = 0;
let attachCalls = 0;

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
      where(field, operator, value) {
        assert.equal(field, "provider");
        assert.equal(operator, "==");
        assert.equal(value, "stripe");
        return {
          get: async () => {
            const docs = [...documents.entries()]
              .filter(([documentKey, data]) =>
                documentKey.startsWith(`${name}/`) &&
                data.provider === "stripe"
              )
              .map(([documentKey, data]) => ({
                id: documentKey.slice(name.length + 1),
                data: () => data,
              }));
            return { docs, size: docs.length };
          },
        };
      },
    };
  },
};

class FakeStripe {
  constructor() {
    this.invoices = {
      retrieve: async (id) => {
        if (!invoices.has(id)) throw new Error(`Facture inconnue : ${id}`);
        return invoices.get(id);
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
      Timestamp: {
        now: () => new Date(),
        fromMillis: (value) => new Date(value),
      },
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
      attachInvoiceToOrder: async () => {
        attachCalls++;
        return { handled: true };
      },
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

test("reprend l'envoi lorsque le PDF devient disponible, sans doublon", async () => {
  documents.clear();
  invoices.clear();
  emailCalls = 0;
  attachCalls = 0;

  documents.set(key("factures", "STRIPE-in_test_123"), {
    provider: "stripe",
    statut: "payee",
    type: "commande",
    stripeInvoiceId: "in_test_123",
    commandeId: "commande_test",
    paiementId: "paiement_test",
    email: { status: "pending" },
  });

  documents.set(key("commandes", "commande_test"), {
    client: { nom: "Client test", email: "client@example.com" },
  });

  const invoice = {
    id: "in_test_123",
    status: "paid",
    invoice_pdf: null,
    hosted_invoice_url: "https://stripe.test/invoice",
    customer_email: "client@example.com",
    customer_name: "Client test",
    total: 2500,
    currency: "eur",
    metadata: {
      type: "commande",
      commandeId: "commande_test",
      paiementId: "paiement_test",
    },
  };
  invoices.set(invoice.id, invoice);

  const originalFetch = global.fetch;
  global.fetch = async () => {
    emailCalls++;
    return {
      ok: true,
      status: 200,
      json: async () => ({ id: "email_test_123" }),
    };
  };

  try {
    const first = await stripeModule.retryPendingStripeInvoiceEmails();
    assert.equal(first.scanned, 1);
    assert.equal(first.sent, 0);
    assert.equal(first.skipped, 1);
    assert.equal(emailCalls, 0);

    invoice.invoice_pdf = "https://stripe.test/invoice.pdf";

    const second = await stripeModule.retryPendingStripeInvoiceEmails();
    assert.equal(second.scanned, 1);
    assert.equal(second.sent, 1);
    assert.equal(second.failed, 0);
    assert.equal(emailCalls, 1);
    assert.equal(attachCalls, 1);

    const saved = documents.get(key("factures", "STRIPE-in_test_123"));
    assert.equal(saved.email.status, "sent");
    assert.equal(saved.email.messageId, "email_test_123");
    assert.equal(saved.pdfUrl, "https://stripe.test/invoice.pdf");

    const third = await stripeModule.retryPendingStripeInvoiceEmails();
    assert.equal(third.sent, 0);
    assert.equal(third.skipped, 1);
    assert.equal(emailCalls, 1);
  } finally {
    global.fetch = originalFetch;
  }
});
