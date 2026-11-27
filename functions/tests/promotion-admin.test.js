"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const documents = new Map();
const key = (collection, id) => `${collection}/${id}`;

function snapshot(ref) {
  const data = documents.get(ref._key);
  return {
    id: ref.id,
    ref,
    exists: data !== undefined,
    data: () => data,
  };
}

function querySnapshot(collection, field, value) {
  const docs = [];
  for (const [docKey, data] of documents) {
    const [name, ...parts] = docKey.split("/");
    if (name === collection && data[field] === value) {
      const id = parts.join("/");
      const ref = { id, _key: docKey };
      docs.push(snapshot(ref));
    }
  }
  return { docs, size: docs.length, empty: docs.length === 0 };
}

const db = {
  collection(name) {
    return {
      doc(id) {
        const ref = { id, _key: key(name, id) };
        ref.get = async () => snapshot(ref);
        return ref;
      },
      where(field, operator, value) {
        assert.equal(operator, "==");
        return {
          get: async () => querySnapshot(name, field, value),
          _collection: name,
          _field: field,
          _value: value,
        };
      },
    };
  },

  async runTransaction(callback) {
    const writes = [];
    const transaction = {
      get: async (ref) => {
        if (ref._collection) {
          return querySnapshot(ref._collection, ref._field, ref._value);
        }
        return snapshot(ref);
      },
      delete: (ref) => writes.push({ type: "delete", ref }),
      update: (ref, data) => writes.push({ type: "update", ref, data }),
    };

    const result = await callback(transaction);

    for (const write of writes) {
      if (write.type === "delete") {
        documents.delete(write.ref._key);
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
      Timestamp: { now: () => new Date() },
    };
  }
  if (
    request === "./idempotency" &&
    parent?.filename?.endsWith("/promotionAdmin.js")
  ) {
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

const campaignId = "campaign_test";

function prepare({
  active = false,
  nombreUtilisations = 0,
  reservations = 0,
  codeUtilisations = 0,
  codeReservations = 0,
  reservationStatuses = [],
  nombreCodes = 2,
} = {}) {
  documents.clear();

  documents.set(key("promotionCampaigns", campaignId), {
    nom: "Campagne de test",
    active,
    nombreCodes,
    nombreUtilisations,
    reservations,
  });

  for (let i = 1; i <= nombreCodes; i++) {
    const code = `CDC-TEST-${i}`;
    documents.set(key("promotionCodes", code), {
      code,
      campaignId,
      active: true,
      utilisations: codeUtilisations,
      reservations: codeReservations,
      utilisationMax: 5,
    });
  }

  reservationStatuses.forEach((status, index) => {
    documents.set(key("promotionReservations", `reservation-${index}`), {
      requestId: `reservation-${index}`,
      campaignId,
      code: "CDC-TEST-1",
      status,
    });
  });
}

test("liste les codes et leurs compteurs", async () => {
  prepare();
  const result = await promotionAdmin.listPromotionCodes(campaignId);
  assert.equal(result.campaignId, campaignId);
  assert.equal(result.codes.length, 2);
  assert.equal(result.codes[0].code, "CDC-TEST-1");
  assert.equal(result.codes[0].utilisations, 0);
  assert.equal(result.codes[0].reservations, 0);
});

test("refuse la lecture d'une campagne inexistante", async () => {
  await assert.rejects(
    promotionAdmin.listPromotionCodes("inconnue"),
    { code: "PROMOTION_NOT_FOUND" }
  );
});

test("supprime une campagne inactive et inutilisée en conservant les réservations libérées", async () => {
  prepare({ reservationStatuses: ["released"] });

  const result = await promotionAdmin.deletePromotionCampaign(campaignId);

  assert.equal(result.deleted, true);
  assert.equal(result.deletedCodes, 2);
  assert.equal(documents.has(key("promotionCampaigns", campaignId)), false);
  assert.equal(documents.has(key("promotionCodes", "CDC-TEST-1")), false);
  assert.equal(
    documents.has(key("promotionReservations", "reservation-0")),
    true
  );
});

test("refuse la suppression d'une campagne active", async () => {
  prepare({ active: true });

  await assert.rejects(
    promotionAdmin.deletePromotionCampaign(campaignId),
    { code: "PROMOTION_MUST_BE_INACTIVE" }
  );

  assert.equal(documents.has(key("promotionCampaigns", campaignId)), true);
});

test("refuse la suppression si la campagne a déjà des utilisations", async () => {
  prepare({ nombreUtilisations: 1 });

  await assert.rejects(
    promotionAdmin.deletePromotionCampaign(campaignId),
    { code: "PROMOTION_CAMPAIGN_IN_USE" }
  );
});

test("refuse la suppression si un code a été utilisé", async () => {
  prepare({ codeUtilisations: 1 });

  await assert.rejects(
    promotionAdmin.deletePromotionCampaign(campaignId),
    { code: "PROMOTION_CODE_IN_USE" }
  );
});

test("refuse la suppression si une réservation est comptabilisée", async () => {
  prepare({ reservations: 1 });

  await assert.rejects(
    promotionAdmin.deletePromotionCampaign(campaignId),
    { code: "PROMOTION_CAMPAIGN_IN_USE" }
  );
});

test("refuse la suppression si une réservation est encore active", async () => {
  prepare({ reservationStatuses: ["reserved"] });

  await assert.rejects(
    promotionAdmin.deletePromotionCampaign(campaignId),
    { code: "PROMOTION_RESERVATION_HISTORY" }
  );
});

test("refuse la suppression si une réservation a été consommée", async () => {
  prepare({ reservationStatuses: ["consumed"] });

  await assert.rejects(
    promotionAdmin.deletePromotionCampaign(campaignId),
    { code: "PROMOTION_RESERVATION_HISTORY" }
  );
});

test("refuse la suppression si le nombre de codes est incohérent", async () => {
  prepare({ nombreCodes: 3 });

  documents.delete(key("promotionCodes", "CDC-TEST-2"));

  await assert.rejects(
    promotionAdmin.deletePromotionCampaign(campaignId),
    { code: "PROMOTION_CODES_INCONSISTENT" }
  );
});
