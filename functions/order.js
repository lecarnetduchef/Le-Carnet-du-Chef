const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { validateRequestId } = require("./idempotency");

const db = getFirestore();
const ORDER_SOURCE = "site";
const INITIAL_STATUS = "en_attente_paiement";
const PAYMENT_STATUS = "en_attente";
const CURRENCY = "EUR";

class OrderCreationError extends Error {
  constructor(message, code = "ORDER_CREATION_FAILED") { super(message); this.name = "OrderCreationError"; this.code = code; }
}
function fail(message, code) { throw new OrderCreationError(message, code); }
function requiredText(value, label) { if (typeof value !== "string" || !value.trim()) fail(`${label} est obligatoire.`, "INVALID_ORDER_DATA"); return value.trim(); }
function optionalText(value) { return typeof value === "string" ? value.trim() : ""; }

function validateValidatedPricing(pricing) {
  if (!pricing || !Array.isArray(pricing.lignes) || !pricing.lignes.length) fail("Montants serveur absents.", "INVALID_SERVER_PRICING");
  for (const line of pricing.lignes) {
    if (!Number.isInteger(line.prixUnitaireCentimes) || line.prixUnitaireCentimes < 0 || !Number.isInteger(line.sousTotalCentimes) || line.sousTotalCentimes < 0 || !Number.isInteger(line.quantite) || line.quantite <= 0) fail("Prix ou quantité serveur invalide.", "INVALID_SERVER_PRICING");
  }
  const reduction = pricing.reductionCentimes ?? 0;
  const sousTotalApresRemise = pricing.sousTotalApresRemiseCentimes ?? pricing.sousTotalCentimes - reduction;

  if (!Number.isInteger(pricing.sousTotalCentimes) || pricing.sousTotalCentimes < 0
      || !Number.isInteger(reduction) || reduction < 0 || reduction > pricing.sousTotalCentimes
      || !Number.isInteger(sousTotalApresRemise) || sousTotalApresRemise !== pricing.sousTotalCentimes - reduction
      || !Number.isInteger(pricing.fraisLivraisonCentimes) || pricing.fraisLivraisonCentimes < 0
      || !Number.isInteger(pricing.totalCentimes) || pricing.totalCentimes < 0) {
    fail("Montants serveur invalides.", "INVALID_SERVER_PRICING");
  }

  if (pricing.totalCentimes !== sousTotalApresRemise + pricing.fraisLivraisonCentimes) {
    fail("Total serveur incohérent.", "INVALID_SERVER_PRICING");
  }
}

function buildLines(pricing) {
  return pricing.lignes.map((line) => ({
    type: String(line.type || "formule"),
    formuleId: String(line.formuleId || ""),
    formuleNom: String(line.formuleNom || ""),
    formatId: String(line.formatId || ""),
    formatNom: String(line.formatNom || ""),
    personnes: Number(line.personnes || 0),
    produitId: String(line.produitId || ""),
    produitNom: String(line.produitNom || ""),
    categorie: String(line.categorie || ""),
    prixUnitaireCentimes: line.prixUnitaireCentimes,
    quantite: line.quantite,
    sousTotalCentimes: line.sousTotalCentimes,
    composants: Array.isArray(line.composants)
      ? line.composants.map((component) => ({
          produitId: String(component.produitId),
          produitNom: String(component.produitNom || ""),
          categorie: String(component.categorie),
          quantiteParFormule: component.quantiteParFormule,
        }))
      : [],
  }));
}

function buildOrderData({ commandeId, numeroCommande, requestId, pricing, client, modeReception, dateCommande, creneau, adresse, codePostal, ville, precisions, allergies }) {
  validateValidatedPricing(pricing);
  const reception = requiredText(modeReception, "Mode de réception").toLowerCase();
  if (reception !== "retrait" && reception !== "livraison") fail("Mode de réception invalide.", "INVALID_ORDER_DATA");
  const date = requiredText(dateCommande, "Date de commande");
  const slot = requiredText(creneau, "Créneau");
  const sourceRequestId = validateRequestId(requestId);
  if (!client || typeof client !== "object") fail("Informations client absentes.", "INVALID_CLIENT_DATA");

  const cleanClient = {
    prenom: requiredText(client.prenom, "Prénom"),
    nom: requiredText(client.nom, "Nom"),
    telephone: requiredText(client.telephone, "Téléphone"),
    email: requiredText(client.email, "Email"),
  };

  const cleanAddress = reception === "livraison" ? requiredText(adresse, "Adresse") : null;
  const cleanPostalCode = reception === "livraison" ? requiredText(codePostal, "Code postal") : null;
  const cleanCity = reception === "livraison" ? requiredText(ville, "Ville") : null;

  return {
    commandeId,
    numeroCommande,
    requestId: sourceRequestId,
    createdAt: Timestamp.now(),
    statut: INITIAL_STATUS,
    source: ORDER_SOURCE,
    lignes: buildLines(pricing),
    client: cleanClient,
    modeReception: reception,
    dateCommande: date,
    creneau: slot,
    adresse: cleanAddress,
    codePostal: cleanPostalCode,
    ville: cleanCity,
    precisions: optionalText(precisions),
    allergies: optionalText(allergies),
    montants: {
      sousTotalCentimes: pricing.sousTotalCentimes,
      reductionCentimes: pricing.reductionCentimes ?? 0,
      sousTotalApresRemiseCentimes: pricing.sousTotalApresRemiseCentimes ?? pricing.sousTotalCentimes,
      fraisLivraisonCentimes: pricing.fraisLivraisonCentimes,
      totalCentimes: pricing.totalCentimes,
      devise: CURRENCY,
    },
    promotion: pricing.promotion || null,
    livraison: {
      distanceKm: pricing.livraison?.distanceKm ?? null,
      fraisCentimes: pricing.fraisLivraisonCentimes,
    },
    paiement: {
      provider: "stripe",
      statut: PAYMENT_STATUS,
      orderId: null,
      transactionId: null,
      checkoutSessionId: null,
      checkoutUrl: null,
      invoiceStripeId: null,
      invoicePdfUrl: null,
      invoiceHostedUrl: null,
      paidAt: null,
    },
  };
}

async function createPendingPaymentAttempt(args) {
  const validRequestId = validateRequestId(args.requestId);
  const attemptRef = db.collection("paymentAttempts").doc(validRequestId);

  return db.runTransaction(async (transaction) => {
    const attemptSnapshot = await transaction.get(attemptRef);
    if (!attemptSnapshot.exists) fail("Tentative de paiement introuvable.", "PAYMENT_ATTEMPT_NOT_FOUND");

    const attempt = attemptSnapshot.data();

    if (["paid", "free", "awaiting_payment"].includes(attempt.status) && attempt.commandeId) {
      if (
        !attempt.orderData ||
        typeof attempt.orderData !== "object" ||
        Array.isArray(attempt.orderData) ||
        String(attempt.orderData.commandeId || "") !== String(attempt.commandeId) ||
        attempt.orderData.requestId !== validRequestId
      ) {
        fail("Les données de la commande existante sont absentes ou incohérentes.", "PAYMENT_ATTEMPT_NOT_READY");
      }

      const existingOrderData = attempt.orderData;
      const existingPromotion = existingOrderData?.promotion || null;

      if (existingPromotion) {
        const reservationRef = db.collection("promotionReservations").doc(validRequestId);
        const reservationSnapshot = await transaction.get(reservationRef);

        if (!reservationSnapshot.exists) {
          fail("Réservation promotionnelle introuvable.", "PROMO_RESERVATION_NOT_FOUND");
        }

        const reservation = reservationSnapshot.data();
        if (
          reservation.status !== "reserved" &&
          !(attempt.status === "paid" && reservation.status === "consumed") &&
          !(attempt.status === "free" && reservation.status === "consumed")
        ) {
          fail("La réservation promotionnelle n'est plus valide.", "PROMO_RESERVATION_NOT_ACTIVE");
        }

        if (
          reservation.code !== existingPromotion.code ||
          reservation.campaignId !== existingPromotion.campaignId
        ) {
          fail("La réservation ne correspond pas à la commande existante.", "PROMO_RESERVATION_CONFLICT");
        }
      }

      return { idempotent: true, ...attempt };
    }

    if (attempt.status !== "creating") {
      fail("Cette tentative ne peut plus être préparée.", "PAYMENT_ATTEMPT_NOT_READY");
    }

    const promotion = args.pricing?.promotion || null;
    if (promotion) {
      if (
        typeof promotion.code !== "string" ||
        !promotion.code.trim() ||
        typeof promotion.campaignId !== "string" ||
        !promotion.campaignId.trim()
      ) {
        fail("Informations de réservation promotionnelle invalides.", "PROMO_RESERVATION_INVALID");
      }

      const reservationRef = db.collection("promotionReservations").doc(validRequestId);
      const reservationSnapshot = await transaction.get(reservationRef);

      if (!reservationSnapshot.exists) {
        fail("Réservation promotionnelle introuvable.", "PROMO_RESERVATION_NOT_FOUND");
      }

      const reservation = reservationSnapshot.data();
      if (
        reservation.status !== "reserved" ||
        reservation.code !== promotion.code ||
        reservation.campaignId !== promotion.campaignId
      ) {
        fail("La réservation promotionnelle n'est plus valide.", "PROMO_RESERVATION_NOT_ACTIVE");
      }
    }

    const commandeId = attempt.commandeId || db.collection("commandes").doc().id;
    const numeroCommande = attempt.numeroCommande || `CDC-${commandeId.slice(0, 8).toUpperCase()}`;
    const orderData = buildOrderData({ ...args, commandeId, numeroCommande });

    transaction.update(attemptRef, {
      status: "awaiting_payment",
      commandeId,
      numeroCommande,
      orderData,
      totalCentimes: orderData.montants.totalCentimes,
      devise: orderData.montants.devise,
      updatedAt: Timestamp.now(),
    });

    return {
      idempotent: false,
      status: "awaiting_payment",
      commandeId,
      numeroCommande,
      ...orderData,
    };
  });
}

function requiredStockByProduct(orderData) {
  const requirements = new Map();
  for (const line of Array.isArray(orderData?.lignes) ? orderData.lignes : []) {
    const quantity = Number(line.quantite);

    if (!Number.isInteger(quantity) || quantity <= 0) {
      fail("Quantité de stock invalide.", "INVALID_STOCK_DATA");
    }

    if (String(line.type || "").toLowerCase() === "produit") {
      const produitId = String(line.produitId || "").trim();
      if (!produitId) {
        fail("Produit individuel invalide.", "INVALID_STOCK_DATA");
      }
      requirements.set(produitId, (requirements.get(produitId) || 0) + quantity);
      continue;
    }

    for (const component of Array.isArray(line.composants) ? line.composants : []) {
      const produitId = String(component.produitId || "").trim();
      const perFormula = Number(component.quantiteParFormule);
      if (!produitId || !Number.isInteger(perFormula) || perFormula <= 0) {
        fail("Composition de stock invalide.", "INVALID_STOCK_DATA");
      }
      requirements.set(produitId, (requirements.get(produitId) || 0) + perFormula * quantity);
    }
  }
  return requirements;
}


function stockReservationMatchesOrder(reservation, orderData) {
  if (!Array.isArray(reservation?.items)) return false;

  const expected = requiredStockByProduct(orderData);
  const actual = new Map();

  for (const item of reservation.items) {
    const productId = String(item?.productId || "").trim();
    const quantity = Number(item?.quantity);

    if (!productId || !Number.isSafeInteger(quantity) || quantity <= 0
        || actual.has(productId)) {
      return false;
    }

    actual.set(productId, quantity);
  }

  if (actual.size !== expected.size) return false;

  for (const [productId, quantity] of expected) {
    if (actual.get(productId) !== quantity) return false;
  }

  return true;
}


async function reserveOrderStock({ requestId }) {
  const validRequestId = validateRequestId(requestId);
  const attemptRef = db.collection("paymentAttempts").doc(validRequestId);
  const reservationRef = db.collection("stockReservations").doc(validRequestId);

  return db.runTransaction(async (transaction) => {
    const [attemptSnapshot, reservationSnapshot] = await Promise.all([
      transaction.get(attemptRef),
      transaction.get(reservationRef),
    ]);

    if (!attemptSnapshot.exists) fail("Tentative de paiement introuvable.", "PAYMENT_ATTEMPT_NOT_FOUND");

    const attempt = attemptSnapshot.data() || {};
    if (attempt.status !== "awaiting_payment" || !attempt.orderData) {
      fail("La tentative n'est pas prête pour la réservation du stock.", "PAYMENT_ATTEMPT_NOT_READY");
    }

    const requirements = requiredStockByProduct(attempt.orderData);

    if (reservationSnapshot.exists) {
      const existing = reservationSnapshot.data() || {};

      if (existing.status !== "reserved") {
        fail("La réservation de stock n'est plus active.", "STOCK_RESERVATION_NOT_ACTIVE");
      }

      if (!stockReservationMatchesOrder(existing, attempt.orderData)) {
        fail("La réservation existante ne correspond pas à la commande.", "STOCK_RESERVATION_INCONSISTENT");
      }

      const existingEntries = [...requirements.entries()];
      const existingRefs = existingEntries.map(([productId]) =>
        db.collection("produits").doc(productId)
      );
      const existingSnapshots = existingRefs.length
        ? await transaction.getAll(...existingRefs)
        : [];

      for (let i = 0; i < existingSnapshots.length; i += 1) {
        const snapshot = existingSnapshots[i];
        const [productId, needed] = existingEntries[i];
        const reserved = Number(snapshot.data()?.stockReserve ?? 0);

        if (!snapshot.exists || !Number.isSafeInteger(reserved) || reserved < needed) {
          fail(`Réservation de stock incohérente pour ${productId}.`, "STOCK_RESERVATION_INCONSISTENT");
        }
      }

      return { idempotent: true, items: existing.items };
    }
    const entries = [...requirements.entries()];
    const refs = entries.map(([productId]) => db.collection("produits").doc(productId));
    const snapshots = refs.length ? await transaction.getAll(...refs) : [];

    const items = [];

    for (let i = 0; i < snapshots.length; i += 1) {
      const snapshot = snapshots[i];
      const [productId, needed] = entries[i];

      if (!snapshot.exists) fail(`Produit ${productId} introuvable.`, "STOCK_PRODUCT_NOT_FOUND");

      const data = snapshot.data() || {};
      const available = Number(data.stockDisponible);
      const reserved = Number(data.stockReserve ?? 0);

      if (!Number.isSafeInteger(available) || available < 0 ||
          !Number.isSafeInteger(reserved) || reserved < 0) {
        fail(`Stock invalide pour ${productId}.`, "INVALID_STOCK_DATA");
      }

      if (available - reserved < needed) {
        fail(`Stock insuffisant pour ${productId}.`, "INSUFFICIENT_STOCK");
      }

      items.push({ productId, quantity: needed, previousReserved: reserved });
    }

    for (let i = 0; i < snapshots.length; i += 1) {
      const data = snapshots[i].data() || {};
      transaction.update(refs[i], {
        stockReserve: Number(data.stockReserve ?? 0) + entries[i][1],
        updatedAt: Timestamp.now(),
      });
    }

    transaction.create(reservationRef, {
      requestId: validRequestId,
      status: "reserved",
      items: items.map(({ productId, quantity }) => ({ productId, quantity })),
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });

    transaction.update(attemptRef, {
      stockReserved: true,
      stockReservationStatus: "reserved",
      updatedAt: Timestamp.now(),
    });

    return { idempotent: false, items };
  });
}

async function releaseOrderStockReservation({
  requestId,
  reason = "checkout_expired",
  stripeCheckoutSessionId = null
}) {
  const validRequestId = validateRequestId(requestId);
  const attemptRef = db.collection("paymentAttempts").doc(validRequestId);
  const reservationRef = db.collection("stockReservations").doc(validRequestId);

  return db.runTransaction(async (transaction) => {
    const [attemptSnapshot, reservationSnapshot] = await Promise.all([
      transaction.get(attemptRef),
      transaction.get(reservationRef),
    ]);

    if (!reservationSnapshot.exists) {
      return { released: false, reason: "not_found" };
    }

    const reservation = reservationSnapshot.data() || {};
    if (reservation.status !== "reserved") {
      return { released: false, reason: reservation.status || "not_reserved" };
    }

    if (stripeCheckoutSessionId) {
      const reservedSessionId = reservation.stripeCheckoutSessionId || null;
      const attemptSessionId = attemptSnapshot.exists
        ? attemptSnapshot.data()?.stripeCheckoutSessionId || null
        : null;

      if (
        (reservedSessionId && reservedSessionId !== stripeCheckoutSessionId) ||
        (attemptSessionId && attemptSessionId !== stripeCheckoutSessionId)
      ) {
        return { released: false, reason: "session_mismatch" };
      }
    }

    const items = Array.isArray(reservation.items) ? reservation.items : [];
    const refs = items.map((item) =>
      db.collection("produits").doc(String(item.productId))
    );
    const snapshots = refs.length ? await transaction.getAll(...refs) : [];

    for (let i = 0; i < snapshots.length; i += 1) {
      const item = items[i];
      const snapshot = snapshots[i];
      const reserved = Number(snapshot.data()?.stockReserve ?? 0);
      const quantity = Number(item.quantity);

      if (
        !snapshot.exists ||
        !Number.isSafeInteger(reserved) ||
        !Number.isSafeInteger(quantity) ||
        quantity <= 0 ||
        reserved < quantity
      ) {
        fail(
          `Réservation de stock incohérente pour ${item.productId}.`,
          "STOCK_RESERVATION_INCONSISTENT"
        );
      }
    }

    for (let i = 0; i < snapshots.length; i += 1) {
      const reserved = Number(snapshots[i].data()?.stockReserve ?? 0);
      transaction.update(refs[i], {
        stockReserve: reserved - Number(items[i].quantity),
        updatedAt: Timestamp.now(),
      });
    }

    transaction.update(reservationRef, {
      status: "released",
      releaseReason: reason,
      releasedAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });

    if (attemptSnapshot.exists) {
      transaction.update(attemptRef, {
        stockReserved: false,
        stockReservationStatus: "released",
        updatedAt: Timestamp.now(),
      });
    }

    return { released: true };
  });
}


async function markCheckoutAsyncPaymentFailed({ requestId, stripeCheckoutSessionId }) {
  const validRequestId = validateRequestId(requestId);
  const sessionId = requiredText(stripeCheckoutSessionId, "Session Stripe");
  const attemptRef = db.collection("paymentAttempts").doc(validRequestId);
  const reservationRef = db.collection("stockReservations").doc(validRequestId);

  return db.runTransaction(async (transaction) => {
    const [attemptSnapshot, reservationSnapshot] = await Promise.all([
      transaction.get(attemptRef),
      transaction.get(reservationRef),
    ]);

    if (!attemptSnapshot.exists) return { failed: false, reason: "attempt_not_found" };

    const attempt = attemptSnapshot.data() || {};
    if (attempt.stripeCheckoutSessionId !== sessionId) {
      return { failed: false, reason: "session_mismatch" };
    }

    if (attempt.status === "failed") {
      if (!reservationSnapshot.exists) {
        fail("Réservation de stock introuvable après l'échec du paiement.", "STOCK_RESERVATION_NOT_FOUND");
      }
      const reservation = reservationSnapshot.data() || {};
      if (reservation.stripeCheckoutSessionId !== sessionId) {
        return { failed: false, reason: "session_mismatch" };
      }
      if (reservation.status !== "released") {
        fail("Réservation de stock incohérente après l'échec du paiement.", "STOCK_RESERVATION_INCONSISTENT");
      }
      return { failed: false, reason: "already_failed" };
    }

    if (attempt.status !== "awaiting_payment") {
      return { failed: false, reason: attempt.status || "status_not_eligible" };
    }
    if (!reservationSnapshot.exists) {
      fail("Réservation de stock introuvable lors de l'échec du paiement.", "STOCK_RESERVATION_NOT_FOUND");
    }

    const reservation = reservationSnapshot.data() || {};
    if (reservation.status !== "reserved") {
      fail("La réservation de stock n'est plus active.", "STOCK_RESERVATION_NOT_ACTIVE");
    }
    if (reservation.stripeCheckoutSessionId !== sessionId) {
      return { failed: false, reason: "session_mismatch" };
    }
    if (!stockReservationMatchesOrder(reservation, attempt.orderData)) {
      fail("La réservation de stock ne correspond pas à la commande.", "STOCK_RESERVATION_INCONSISTENT");
    }

    const items = reservation.items;
    const refs = items.map((item) => db.collection("produits").doc(String(item.productId)));
    const snapshots = refs.length ? await transaction.getAll(...refs) : [];

    for (let i = 0; i < snapshots.length; i += 1) {
      const reserved = Number(snapshots[i].data()?.stockReserve ?? 0);
      const quantity = Number(items[i].quantity);
      if (!snapshots[i].exists || !Number.isSafeInteger(reserved)
          || !Number.isSafeInteger(quantity) || quantity <= 0 || reserved < quantity) {
        fail(`Réservation de stock incohérente pour ${items[i].productId}.`, "STOCK_RESERVATION_INCONSISTENT");
      }
    }

    const now = Timestamp.now();
    for (let i = 0; i < snapshots.length; i += 1) {
      transaction.update(refs[i], {
        stockReserve: Number(snapshots[i].data()?.stockReserve ?? 0) - Number(items[i].quantity),
        updatedAt: now,
      });
    }

    transaction.update(reservationRef, {
      status: "released",
      releaseReason: "checkout_async_payment_failed",
      releasedAt: now,
      updatedAt: now,
    });
    transaction.update(attemptRef, {
      status: "failed",
      failureAt: now,
      failureReason: "checkout_async_payment_failed",
      stockReserved: false,
      stockReservationStatus: "released",
      updatedAt: now,
    });

    return { failed: true, reason: "released" };
  });
}

async function finalizePaidOrder({ requestId, transactionId, paidAt = null, stripeCheckoutSessionId = null }) {
  const validRequestId = validateRequestId(requestId);
  const cleanTransactionId = requiredText(transactionId, "Référence de transaction");
  const attemptRef = db.collection("paymentAttempts").doc(validRequestId);

  return db.runTransaction(async (transaction) => {
    const attemptSnapshot = await transaction.get(attemptRef);
    if (!attemptSnapshot.exists) fail("Tentative de paiement introuvable.", "PAYMENT_ATTEMPT_NOT_FOUND");

    const attempt = attemptSnapshot.data();
    if (attempt.status === "paid" && attempt.commandeId) {
      const commandeId = String(attempt.commandeId);
      const orderRef = db.collection("commandes").doc(commandeId);
      const orderSnapshot = await transaction.get(orderRef);
      const existingOrder = orderSnapshot.exists ? orderSnapshot.data() || {} : {};
      const payment = existingOrder.paiement || {};
      const orderData = attempt.orderData || {};

      if (!orderSnapshot.exists
          || orderData.requestId !== validRequestId
          || orderData.commandeId !== commandeId
          || existingOrder.requestId !== validRequestId
          || existingOrder.commandeId !== commandeId
          || payment.provider !== "stripe"
          || payment.statut !== "paye"
          || payment.transactionId !== cleanTransactionId
          || (attempt.paymentTransactionId && attempt.paymentTransactionId !== cleanTransactionId)
          || (stripeCheckoutSessionId && payment.checkoutSessionId !== stripeCheckoutSessionId)
          || (attempt.stripeCheckoutSessionId && payment.checkoutSessionId !== attempt.stripeCheckoutSessionId)) {
        fail("La commande payée ne correspond pas à la tentative de paiement.", "PAID_ORDER_INCONSISTENT");
      }

      return {
        idempotent: true,
        commandeId,
        numeroCommande: String(attempt.numeroCommande || existingOrder.numeroCommande || ""),
      };
    }

    if (attempt.status !== "awaiting_payment" || !attempt.orderData || !attempt.commandeId) {
      fail("La tentative de paiement n'est pas prête à être finalisée.", "PAYMENT_ATTEMPT_NOT_READY");
    }

    const commandeId = String(attempt.commandeId);
    const orderRef = db.collection("commandes").doc(commandeId);
    const orderSnapshot = await transaction.get(orderRef);

    let promotionReservationRef = null;
    let promotionReservationSnapshot = null;
    let promotionCodeRef = null;
    let promotionCodeSnapshot = null;
    let promotionCampaignRef = null;
    let promotionCampaignSnapshot = null;

    const promotion = attempt.orderData.promotion || null;

    if (promotion) {
      if (!promotion.code || !promotion.campaignId) {
        fail("Informations de réservation promotionnelle invalides.", "INVALID_PROMOTION_RESERVATION");
      }

      promotionReservationRef = db.collection("promotionReservations").doc(validRequestId);
      promotionCodeRef = db.collection("promotionCodes").doc(String(promotion.code));
      promotionCampaignRef = db.collection("promotionCampaigns").doc(String(promotion.campaignId));

      [
        promotionReservationSnapshot,
        promotionCodeSnapshot,
        promotionCampaignSnapshot,
      ] = await Promise.all([
        transaction.get(promotionReservationRef),
        transaction.get(promotionCodeRef),
        transaction.get(promotionCampaignRef),
      ]);

      if (!promotionReservationSnapshot.exists || !promotionCodeSnapshot.exists || !promotionCampaignSnapshot.exists) {
        fail("Réservation promotionnelle introuvable.", "PROMO_RESERVATION_NOT_FOUND");
      }

      const reservation = promotionReservationSnapshot.data();
      const existingOrderIsPaid = orderSnapshot.exists
        && orderSnapshot.data()?.paiement?.provider === "stripe"
        && orderSnapshot.data()?.paiement?.statut === "paye";
      const expectedReservationStatus = existingOrderIsPaid ? "consumed" : "reserved";

      if (reservation.status !== expectedReservationStatus
          || reservation.code !== promotion.code
          || reservation.campaignId !== promotion.campaignId) {
        fail(
          "État de réservation promotionnelle incohérent avec la commande.",
          existingOrderIsPaid ? "PAID_ORDER_INCONSISTENT" : "PROMO_RESERVATION_NOT_ACTIVE"
        );
      }
    }

    if (orderSnapshot.exists) {
      const existingOrder = orderSnapshot.data() || {};
      if (existingOrder.paiement?.provider === "stripe" && existingOrder.paiement?.statut === "paye") {
        const payment = existingOrder.paiement;
        if (attempt.orderData?.requestId !== validRequestId
            || String(attempt.orderData?.commandeId || "") !== commandeId
            || existingOrder.requestId !== validRequestId
            || existingOrder.commandeId !== commandeId
            || payment.transactionId !== cleanTransactionId
            || (stripeCheckoutSessionId && payment.checkoutSessionId !== stripeCheckoutSessionId)
            || (attempt.stripeCheckoutSessionId && payment.checkoutSessionId !== attempt.stripeCheckoutSessionId)) {
          fail("La commande payée ne correspond pas à la tentative de paiement.", "PAID_ORDER_INCONSISTENT");
        }

        const stockReservationRef = db.collection("stockReservations").doc(validRequestId);
        const stockReservationSnapshot = await transaction.get(stockReservationRef);

        if (stockReservationSnapshot.exists) {
          const stockReservation = stockReservationSnapshot.data() || {};

          if (
            stockReservation.status !== "consumed" ||
            !stockReservationMatchesOrder(stockReservation, attempt.orderData) ||
            (stockReservation.stripeCheckoutSessionId &&
              stockReservation.stripeCheckoutSessionId !== payment.checkoutSessionId)
          ) {
            fail(
              "La réservation de stock ne correspond pas à la commande déjà payée.",
              "STOCK_RESERVATION_INCONSISTENT"
            );
          }
        }

        transaction.update(attemptRef, {
          status: "paid",
          paymentTransactionId: existingOrder.paiement.transactionId || cleanTransactionId,
          stripeCheckoutSessionId: stripeCheckoutSessionId || existingOrder.paiement.checkoutSessionId || attempt.stripeCheckoutSessionId || null,
          paidAt: existingOrder.paiement.paidAt || paidAt || Timestamp.now(),
          stockReserved: false,
          stockReservationStatus: "consumed",
          updatedAt: Timestamp.now(),
        });
        return { idempotent: true, commandeId, numeroCommande: String(attempt.numeroCommande || existingOrder.numeroCommande || "") };
      }
      fail("Une commande existe déjà pour cette tentative sans paiement Stripe confirmé.", "ORDER_ALREADY_EXISTS");
    }

    const stockReservationRef = db.collection("stockReservations").doc(validRequestId);
    const stockReservationSnapshot = await transaction.get(stockReservationRef);
    const hasActiveStockReservation = stockReservationSnapshot.exists
      && stockReservationSnapshot.data()?.status === "reserved";

    if (stockReservationSnapshot.exists && !hasActiveStockReservation) {
      fail("La réservation de stock n'est plus active.", "STOCK_RESERVATION_NOT_ACTIVE");
    }

    const requirements = requiredStockByProduct(attempt.orderData);
    const stockEntries = [...requirements.entries()];
const stockTargets = stockEntries.map(([productId, needed]) => ({
      productId,
      needed
    }));
    const stockRefs = stockTargets.map(({ productId }) =>
      db.collection("produits").doc(productId)
    );
    const stockSnapshots = stockRefs.length
      ? await transaction.getAll(...stockRefs)
      : [];
    const paidAtValue = paidAt || Timestamp.now();

    for (let i = 0; i < stockSnapshots.length; i += 1) {
      const snapshot = stockSnapshots[i];
      const target = stockTargets[i];

      if (!snapshot.exists) {
        fail(
          `${target.productId} introuvable lors de la finalisation.`,
          "STOCK_PRODUCT_NOT_FOUND"
        );
      }

      const data = snapshot.data() || {};
      const available = Number(data.stockDisponible);
      const reserved = Number(data.stockReserve ?? 0);

      if (!Number.isInteger(available) || available < target.needed) {
        fail(
          `Stock insuffisant pour ${target.productId} lors de la finalisation.`,
          "INSUFFICIENT_STOCK_AFTER_PAYMENT"
        );
      }

      if (hasActiveStockReservation &&
          (!Number.isInteger(reserved) || reserved < target.needed)) {
        fail(
          `Réservation de stock insuffisante pour ${target.productId}.`,
          "STOCK_RESERVATION_INCONSISTENT"
        );
      }
    }

    if (promotion) {
      const codeData = promotionCodeSnapshot.data();
      const campaignData = promotionCampaignSnapshot.data();
      const reservations = Number(codeData.reservations || 0);
      const utilisations = Number(codeData.utilisations || 0);
      const nombreUtilisations = Number(campaignData.nombreUtilisations || 0);
      const reservationsCampagne = Number(campaignData.reservations || 0);

      if (!Number.isSafeInteger(reservations) || reservations < 1
          || !Number.isSafeInteger(utilisations) || utilisations < 0
          || !Number.isSafeInteger(nombreUtilisations) || nombreUtilisations < 0
          || !Number.isSafeInteger(reservationsCampagne) || reservationsCampagne < 1) {
        fail("Compteurs promotionnels incohérents.", "PROMO_COUNTERS_INVALID");
      }

      transaction.update(promotionCodeRef, {
        reservations: reservations - 1,
        utilisations: utilisations + 1,
        updatedAt: Timestamp.now(),
      });

      transaction.update(promotionCampaignRef, {
        nombreUtilisations: nombreUtilisations + 1,
        reservations: reservationsCampagne - 1,
        updatedAt: Timestamp.now(),
      });

      transaction.update(promotionReservationRef, {
        status: "consumed",
        consumedAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      });
    }

    transaction.create(orderRef, {
      ...attempt.orderData,
      statut: "nouvelle",
      paiement: {
        ...(attempt.orderData.paiement || {}),
        provider: "stripe",
        statut: "paye",
        orderId: stripeCheckoutSessionId || attempt.stripeCheckoutSessionId || null,
        transactionId: cleanTransactionId,
        checkoutSessionId: stripeCheckoutSessionId || attempt.stripeCheckoutSessionId || null,
        checkoutUrl: attempt.checkoutUrl || null,
        invoiceStripeId: attempt.invoiceStripeId || null,
        invoicePdfUrl: attempt.invoicePdfUrl || null,
        invoiceHostedUrl: attempt.invoiceHostedUrl || null,
        paidAt: paidAtValue,
      },
    });

    for (let i = 0; i < stockSnapshots.length; i += 1) {
      const target = stockTargets[i];
      const data = stockSnapshots[i].data() || {};
      const current = Number(data.stockDisponible);
      const update = {
        stockDisponible: current - target.needed,
        updatedAt: Timestamp.now()
      };

      if (hasActiveStockReservation) {
        update.stockReserve = Number(data.stockReserve ?? 0) - target.needed;
      }

      transaction.update(stockRefs[i], update);
    }

    if (hasActiveStockReservation) {
      transaction.update(stockReservationRef, {
        status: "consumed",
        consumedAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      });
    }

    transaction.update(attemptRef, {
      status: "paid",
      stockReserved: false,
      stockReservationStatus: hasActiveStockReservation ? "consumed" : "legacy_consumed",
      paymentTransactionId: cleanTransactionId,
      stripeCheckoutSessionId: stripeCheckoutSessionId || attempt.stripeCheckoutSessionId || null,
      paidAt: paidAtValue,
      updatedAt: Timestamp.now(),
    });

    return { idempotent: false, commandeId, numeroCommande: String(attempt.numeroCommande || "") };
  });
}


async function finalizeFreeOrder({ requestId }) {
  const validRequestId = validateRequestId(requestId);
  const attemptRef = db.collection("paymentAttempts").doc(validRequestId);

  return db.runTransaction(async (transaction) => {
    const attemptSnapshot = await transaction.get(attemptRef);

    if (!attemptSnapshot.exists) {
      fail("Tentative de paiement introuvable.", "PAYMENT_ATTEMPT_NOT_FOUND");
    }

    const attempt = attemptSnapshot.data();
    const commandeId = String(attempt.commandeId || "");

    if (!commandeId) {
      fail("Commande introuvable.", "PAYMENT_ATTEMPT_NOT_READY");
    }

    const orderRef = db.collection("commandes").doc(commandeId);
    const orderSnapshot = await transaction.get(orderRef);

    if (attempt.status === "free" && orderSnapshot.exists) {
      const existingOrder = orderSnapshot.data();
      const existingPromotion = attempt.orderData?.promotion || null;
      const reservationRef = db.collection("promotionReservations").doc(validRequestId);
      const reservationSnapshot = await transaction.get(reservationRef);
      const reservation = reservationSnapshot.exists ? reservationSnapshot.data() : null;

      if (
        !existingOrder ||
        existingOrder.commandeId !== commandeId ||
        existingOrder.requestId !== validRequestId ||
        existingOrder.paiement?.statut !== "offert" ||
        existingOrder.paiement?.provider !== "promotion" ||
        !existingPromotion?.code ||
        !existingPromotion?.campaignId ||
        !reservation ||
        reservation.status !== "consumed" ||
        reservation.code !== existingPromotion.code ||
        reservation.campaignId !== existingPromotion.campaignId
      ) {
        fail("La commande offerte existante est incohérente.", "FREE_ORDER_INCONSISTENT");
      }

      return {
        idempotent: true,
        commandeId,
        numeroCommande: String(attempt.numeroCommande || ""),
      };
    }

    if (attempt.status !== "awaiting_payment" || !attempt.orderData) {
      fail("La tentative de paiement n'est pas prête à être finalisée.", "PAYMENT_ATTEMPT_NOT_READY");
    }

    const orderData = attempt.orderData;
    const montants = orderData.montants || {};
    const reduction = Number(montants.reductionCentimes);
    const sousTotal = Number(montants.sousTotalCentimes);
    const apresRemise = Number(montants.sousTotalApresRemiseCentimes);
    const livraison = Number(montants.fraisLivraisonCentimes);
    const total = Number(montants.totalCentimes);

    if (
      !Number.isSafeInteger(sousTotal) || sousTotal < 0 ||
      !Number.isSafeInteger(reduction) || reduction <= 0 ||
      !Number.isSafeInteger(apresRemise) || apresRemise !== sousTotal - reduction ||
      !Number.isSafeInteger(livraison) || livraison < 0 ||
      !Number.isSafeInteger(total) || total !== 0 ||
      apresRemise + livraison !== 0
    ) {
      fail("Cette commande ne peut pas être finalisée gratuitement.", "INVALID_FREE_ORDER_TOTAL");
    }

    const promotion = orderData.promotion || null;

    if (!promotion?.code || !promotion?.campaignId) {
      fail("Une réservation promotionnelle est obligatoire.", "INVALID_PROMOTION_RESERVATION");
    }

    const promotionReservationRef = db.collection("promotionReservations").doc(validRequestId);
    const promotionCodeRef = db.collection("promotionCodes").doc(String(promotion.code));
    const promotionCampaignRef = db.collection("promotionCampaigns").doc(String(promotion.campaignId));

    const [
      promotionReservationSnapshot,
      promotionCodeSnapshot,
      promotionCampaignSnapshot,
    ] = await Promise.all([
      transaction.get(promotionReservationRef),
      transaction.get(promotionCodeRef),
      transaction.get(promotionCampaignRef),
    ]);

    if (
      !promotionReservationSnapshot.exists ||
      !promotionCodeSnapshot.exists ||
      !promotionCampaignSnapshot.exists
    ) {
      fail("Réservation promotionnelle introuvable.", "PROMO_RESERVATION_NOT_FOUND");
    }

    const reservation = promotionReservationSnapshot.data();

    if (
      reservation.status !== "reserved" ||
      reservation.code !== promotion.code ||
      reservation.campaignId !== promotion.campaignId
    ) {
      fail("Réservation promotionnelle invalide ou déjà consommée.", "PROMO_RESERVATION_NOT_ACTIVE");
    }

    if (orderSnapshot.exists) {
      fail("Une commande existe déjà pour cette tentative.", "ORDER_ALREADY_EXISTS");
    }

    const requirements = requiredStockByProduct(orderData);
    const stockEntries = [...requirements.entries()];
    const stockTargets = stockEntries.map(([productId, needed]) => ({ productId, needed }));
    const stockRefs = stockTargets.map(({ productId }) => db.collection("produits").doc(productId));
    const stockSnapshots = stockRefs.length ? await transaction.getAll(...stockRefs) : [];

    for (let i = 0; i < stockSnapshots.length; i += 1) {
      const snapshot = stockSnapshots[i];
      const target = stockTargets[i];

      if (!snapshot.exists) {
        fail(`${target.productId} introuvable lors de la finalisation.`, "STOCK_PRODUCT_NOT_FOUND");
      }

      const stockData = snapshot.data() || {};
      const available = Number(stockData.stockDisponible);
      const reserved = Number(stockData.stockReserve ?? 0);
      if (!Number.isInteger(available) || !Number.isInteger(reserved)
          || available - reserved < target.needed) {
        fail(`Stock insuffisant pour ${target.productId}.`, "INSUFFICIENT_STOCK_AFTER_PAYMENT");
      }
    }

    const codeData = promotionCodeSnapshot.data();
    const campaignData = promotionCampaignSnapshot.data();
    const reservations = Number(codeData.reservations || 0);
    const utilisations = Number(codeData.utilisations || 0);
    const nombreUtilisations = Number(campaignData.nombreUtilisations || 0);
    const reservationsCampagne = Number(campaignData.reservations || 0);

    if (
      !Number.isSafeInteger(reservations) || reservations < 1 ||
      !Number.isSafeInteger(utilisations) || utilisations < 0 ||
      !Number.isSafeInteger(nombreUtilisations) || nombreUtilisations < 0 ||
      !Number.isSafeInteger(reservationsCampagne) || reservationsCampagne < 1
    ) {
      fail("Compteurs promotionnels incohérents.", "PROMO_COUNTERS_INVALID");
    }

    const now = Timestamp.now();

    transaction.update(promotionCodeRef, {
      reservations: reservations - 1,
      utilisations: utilisations + 1,
      updatedAt: now,
    });

    transaction.update(promotionCampaignRef, {
      nombreUtilisations: nombreUtilisations + 1,
      reservations: reservationsCampagne - 1,
      updatedAt: now,
    });

    transaction.update(promotionReservationRef, {
      status: "consumed",
      consumedAt: now,
      updatedAt: now,
    });

    transaction.create(orderRef, {
      ...orderData,
      statut: "nouvelle",
      paiement: {
        ...(orderData.paiement || {}),
        provider: "promotion",
        statut: "offert",
        orderId: null,
        transactionId: null,
        checkoutSessionId: null,
        checkoutUrl: null,
        paidAt: now,
      },
    });

    for (let i = 0; i < stockSnapshots.length; i += 1) {
      const target = stockTargets[i];
      const current = Number(stockSnapshots[i].data().stockDisponible);

      transaction.update(stockRefs[i], {
        stockDisponible: current - target.needed,
        updatedAt: now,
      });
    }

    transaction.update(attemptRef, {
      status: "free",
      paidAt: now,
      stockReserved: false,
      stockReservationStatus: "consumed_without_reservation",
      updatedAt: now,
    });

    return {
      idempotent: false,
      commandeId,
      numeroCommande: String(attempt.numeroCommande || ""),
    };
  });
}

async function attachInvoiceToOrder({ commandeId, invoiceStripeId, invoicePdfUrl = null, invoiceHostedUrl = null, invoiceStatus = null }) {
  const id = requiredText(String(commandeId || ""), "Commande");
  const ref = db.collection("commandes").doc(id);

  await ref.set({
    paiement: {
      invoiceStripeId: invoiceStripeId || null,
      invoicePdfUrl: invoicePdfUrl || null,
      invoiceHostedUrl: invoiceHostedUrl || null,
      ...(invoiceStatus ? { invoiceStatus } : {}),
    },
    facture: {
      stripeInvoiceId: invoiceStripeId || null,
      pdfUrl: invoicePdfUrl || null,
      hostedUrl: invoiceHostedUrl || null,
      statut: invoiceStatus || null,
      updatedAt: Timestamp.now(),
    },
    updatedAt: Timestamp.now(),
  }, { merge: true });

  return { commandeId: id, invoiceStripeId: invoiceStripeId || null };
}

module.exports = {
  ORDER_SOURCE,
  INITIAL_STATUS,
  PAYMENT_STATUS,
  OrderCreationError,
  buildOrderData,
  createPendingPaymentAttempt,
  finalizePaidOrder,
  markCheckoutAsyncPaymentFailed,
  reserveOrderStock,
  releaseOrderStockReservation,
  finalizeFreeOrder,
  attachInvoiceToOrder,
};
