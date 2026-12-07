const Stripe = require("stripe");
const crypto = require("crypto");
const { getFirestore, Timestamp, FieldValue } = require("firebase-admin/firestore");
const { getFunctions } = require("firebase-admin/functions");
const { validateRequestId } = require("./idempotency");
const { handleExpiredCheckoutReservation, releasePromotionReservation } = require("./promotionAdmin");
const { stripeObjectId, summarizeRefunds, selectRefundForRetry, listAllRefunds } = require("./refundReconciliation");
const { finalizePaidOrder, releaseOrderStockReservation, markCheckoutAsyncPaymentFailed, OrderCreationError, attachInvoiceToOrder } = require("./order");

const db = getFirestore();
const SITE_URL = process.env.SITE_URL || "https://lecarnetduchef.fr";

function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("STRIPE_SECRET_KEY est manquante.");
  return new Stripe(key);
}

function requiredText(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} est obligatoire.`);
  return value.trim();
}

function emailConfig() {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (!apiKey || !from) throw new Error("Configuration email Resend incomplète.");
  return { apiKey, from };
}

async function enqueueCheckoutRecovery({ requestId }) {
  await getFunctions()
    .taskQueue("locations/europe-west6/functions/expirePromotionReservation")
    .enqueue({
      requestId,
      phase: "checkout_recovery"
    }, {
      scheduleDelaySeconds: 60,
      dispatchDeadlineSeconds: 60
    });
}

async function recoverCheckoutSession({ requestId, existingStripeSession = null }) {
  const validRequestId = validateRequestId(requestId);
  const attemptRef = db.collection("paymentAttempts").doc(validRequestId);
  const snap = await attemptRef.get();

  if (!snap.exists) throw new Error("Tentative introuvable pour la reprise Checkout.");

  const attempt = snap.data() || {};
  if (attempt.status === "paid" || attempt.status === "refunded") {
    return { recovered: false, reason: attempt.status };
  }
  if (attempt.status !== "awaiting_payment") {
    return { recovered: false, reason: "attempt_not_payable" };
  }

  return createCheckoutSession({
    requestId: validRequestId,
    paymentAttempt: attempt,
    existingStripeSession
  });
}

async function createCheckoutSession({ requestId, paymentAttempt, existingStripeSession = null }) {
  const validRequestId = validateRequestId(requestId);
  const attemptRef = db.collection("paymentAttempts").doc(validRequestId);
  const snap = await attemptRef.get();
  if (!snap.exists) throw new Error("La tentative de paiement est introuvable.");

  const attempt = snap.data() || {};
  if (!attempt.commandeId || !attempt.orderData) throw new Error("La tentative de paiement n'est pas prête pour Stripe.");
  if (attempt.status === "paid") return { checkoutUrl: null, stripeCheckoutSessionId: attempt.stripeCheckoutSessionId || null, alreadyPaid: true };
  if (attempt.status === "refunded") return { checkoutUrl: null, stripeCheckoutSessionId: attempt.stripeCheckoutSessionId || null, alreadyRefunded: true };
  if (attempt.status !== "awaiting_payment") throw new Error("La tentative de paiement n'est pas prête pour Stripe.");
  if (attempt.checkoutUrl && attempt.stripeCheckoutSessionId) {
    const stripe = getStripe();
    const session = existingStripeSession
      || await stripe.checkout.sessions.retrieve(attempt.stripeCheckoutSessionId);

    if (session.status === "complete") {
      const completion = await handleCheckoutCompleted(session);
      return {
        checkoutUrl: attempt.checkoutUrl,
        stripeCheckoutSessionId: attempt.stripeCheckoutSessionId,
        alreadyCreated: true,
        alreadyCompleted: true,
        completion
      };
    }

    if (session.status !== "open" && session.status !== "expired") {
      throw new Error("État de session Stripe inconnu : réservation conservée.");
    }

    const stockReservationRef = db.collection("stockReservations").doc(validRequestId);
    const stockReservationSnap = await stockReservationRef.get();

    if (!stockReservationSnap.exists) {
      throw new Error("Réservation de stock introuvable : aucune libération automatique possible.");
    }

    const stockReservation = stockReservationSnap.data() || {};
    if (stockReservation.status !== "reserved") {
      throw new Error("La réservation de stock n'est plus active : intervention requise.");
    }
    if (stockReservation.stripeCheckoutSessionId &&
        stockReservation.stripeCheckoutSessionId !== session.id) {
      throw new Error("Une autre session Stripe est associée à la réservation de stock.");
    }

    const expiresAt = stockReservation.expiresAt?.toMillis?.()
      || (Number(session.created) * 1000 + 10 * 60 * 1000);

    await stockReservationRef.update({
      stripeCheckoutSessionId: session.id,
      expiresAt: Timestamp.fromMillis(expiresAt),
      updatedAt: Timestamp.now()
    });

    const reservationRef = db.collection("promotionReservations").doc(validRequestId);
    const reservationSnap = await reservationRef.get();

    if (reservationSnap.exists) {
      const reservation = reservationSnap.data() || {};
      if (reservation.status !== "reserved") {
        throw new Error("La réservation promotionnelle n'est plus active : intervention requise.");
      }
      if (reservation.stripeCheckoutSessionId &&
          reservation.stripeCheckoutSessionId !== session.id) {
        throw new Error("Une autre session Stripe est associée à la réservation promotionnelle.");
      }

      await reservationRef.update({
        phase: "checkout",
        stripeCheckoutSessionId: session.id,
        expiresAt: Timestamp.fromMillis(expiresAt),
        updatedAt: Timestamp.now()
      });
    }

    if (session.status === "expired") {
      return expirePromotionCheckoutSession({
        requestId: validRequestId,
        expiresAt,
        stripeCheckoutSessionId: session.id
      });
    }

    await enqueuePromotionCheckoutExpiry({
      requestId: validRequestId,
      expiresAt,
      stripeCheckoutSessionId: session.id
    });

    return {
      checkoutUrl: session.url || attempt.checkoutUrl,
      stripeCheckoutSessionId: session.id,
      alreadyCreated: true
    };
  }

  const order = attempt.orderData;
  const lines = Array.isArray(order.lignes) ? order.lignes : [];
  const reductionCentimes = Number(order.montants?.reductionCentimes || 0);
  const sousTotalCentimes = Number(order.montants?.sousTotalCentimes || 0);

  if (!Number.isSafeInteger(reductionCentimes) || reductionCentimes < 0
      || !Number.isSafeInteger(sousTotalCentimes) || sousTotalCentimes < reductionCentimes) {
    throw new Error("Montants de remise invalides pour Stripe.");
  }

  const lineTotals = lines.map((line) => {
    const total = Number(line.prixUnitaireCentimes) * Number(line.quantite);
    if (!Number.isSafeInteger(total) || total < 0) throw new Error("Ligne de commande invalide pour Stripe.");
    return total;
  });

  const calculatedSubtotal = lineTotals.reduce((sum, total) => sum + total, 0);
  if (calculatedSubtotal !== sousTotalCentimes) throw new Error("Sous-total incohérent pour Stripe.");

  const allocations = lineTotals.map((total, index) => {
    const exact = sousTotalCentimes > 0 ? reductionCentimes * total / sousTotalCentimes : 0;
    return { index, reduction: Math.floor(exact), remainder: exact - Math.floor(exact) };
  });

  let remaining = reductionCentimes - allocations.reduce((sum, item) => sum + item.reduction, 0);
  allocations.sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (let i = 0; i < remaining; i++) allocations[i].reduction++;
  allocations.sort((a, b) => a.index - b.index);

  const lineItems = lines.map((line, index) => {
    const originalTotal = lineTotals[index];
    const discountedTotal = originalTotal - allocations[index].reduction;
    if (discountedTotal < 0) throw new Error("Remise supérieure au montant de la ligne.");

    return {
      price_data: {
        currency: "eur",
        product_data: {
          name: String(line.type === "produit" ? line.produitNom || "Produit" : line.formuleNom || "Formule")
        },
        unit_amount: discountedTotal
      },
      quantity: 1
    };
  }).filter(item => item.price_data.unit_amount > 0);

  if (Number(order.montants?.fraisLivraisonCentimes || 0) > 0) {
    lineItems.push({
      price_data: {
        currency: "eur",
        product_data: { name: "Frais de livraison" },
        unit_amount: Number(order.montants.fraisLivraisonCentimes)
      },
      quantity: 1
    });
  }
  if (!lineItems.length) throw new Error("Aucune ligne Stripe à facturer.");

  const session = await getStripe().checkout.sessions.create({
    mode: "payment",
    expires_at: Math.floor(Date.now() / 1000) + 1800,
    line_items: lineItems,
    customer_email: order.client?.email || undefined,
    client_reference_id: validRequestId,
    success_url: `${SITE_URL}/pages/confirmation.html?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${SITE_URL}/pages/commande.html?paiement=annule`,
    invoice_creation: {
      enabled: true,
      invoice_data: {
        description: `Commande ${String(attempt.numeroCommande || attempt.commandeId)}`,
        metadata: {
          requestId: validRequestId,
          commandeId: String(paymentAttempt.commandeId),
          type: "commande"
        }
      }
    },
    metadata: {
      requestId: validRequestId,
      commandeId: String(paymentAttempt.commandeId),
      type: "commande"
    },
    payment_intent_data: {
      metadata: {
        requestId: validRequestId,
        commandeId: String(paymentAttempt.commandeId),
        type: "commande"
      }
    }
  }, { idempotencyKey: `checkout_${validRequestId}` });

  await attemptRef.update({
    status: "awaiting_payment",
    checkoutUrl: session.url || null,
    stripeCheckoutSessionId: session.id,
    updatedAt: Timestamp.now()
  });

  const expiresAt = Number(session.created) * 1000 + 10 * 60 * 1000;

  const stockReservationRef = db.collection("stockReservations").doc(validRequestId);
  const stockReservationSnap = await stockReservationRef.get();

  if (!stockReservationSnap.exists) {
    throw new Error("Réservation de stock introuvable après création de la session Stripe.");
  }

  const stockReservation = stockReservationSnap.data() || {};

  if (stockReservation.status !== "reserved") {
    throw new Error("La réservation de stock n'est plus active après création de la session Stripe.");
  }

  await stockReservationRef.update({
    stripeCheckoutSessionId: session.id,
    expiresAt: Timestamp.fromMillis(expiresAt),
    updatedAt: Timestamp.now()
  });

  const reservationRef = db.collection("promotionReservations").doc(validRequestId);
  const reservationSnap = await reservationRef.get();

  if (reservationSnap.exists) {
    const reservation = reservationSnap.data() || {};

    if (reservation.status !== "reserved") {
      throw new Error("La réservation promotionnelle n'est plus active.");
    }

    await reservationRef.update({
      phase: "checkout",
      expiresAt: Timestamp.fromMillis(expiresAt),
      stripeCheckoutSessionId: session.id,
      updatedAt: Timestamp.now()
    });
  }

  // Cette expiration concerne toutes les commandes, avec ou sans code promo.
  await enqueuePromotionCheckoutExpiry({
    requestId: validRequestId,
    expiresAt,
    stripeCheckoutSessionId: session.id
  });

  return { checkoutUrl: session.url, stripeCheckoutSessionId: session.id, alreadyCreated: false };
}


async function enqueuePromotionCheckoutExpiry({ requestId, expiresAt, stripeCheckoutSessionId }) {
  try {
    await getFunctions()
      .taskQueue("locations/europe-west6/functions/expirePromotionReservation")
      .enqueue({
        requestId,
        phase: "checkout",
        expiresAt,
        stripeCheckoutSessionId
      }, {
        scheduleDelaySeconds: Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)),
        dispatchDeadlineSeconds: 60
      });
  } catch (enqueueError) {
    console.error("Échec de programmation de l'expiration promotionnelle :", enqueueError);

    let result;
    try {
      result = await expirePromotionCheckoutSession({
        requestId,
        expiresAt,
        stripeCheckoutSessionId
      });
    } catch (expirationError) {
      console.error("Échec de la fermeture immédiate de la session Stripe :", expirationError);
      const error = new Error(
        "La programmation de l'expiration a échoué. La fermeture de la session Stripe n'a pas pu être confirmée."
      );
      error.code = "PROMOTION_CHECKOUT_EXPIRY_UNCONFIRMED";
      throw error;
    }

    if (result.reason === "session_completed") {
      const error = new Error(
        "La session Stripe est déjà terminée. Le traitement du paiement doit se poursuivre."
      );
      error.code = "PROMOTION_CHECKOUT_ALREADY_COMPLETED";
      throw error;
    }

    if (!result.expired) {
      const error = new Error(
        "La fermeture de la session Stripe n'a pas été confirmée. La réservation reste protégée."
      );
      error.code = "PROMOTION_CHECKOUT_EXPIRY_UNCONFIRMED";
      throw error;
    }

    const error = new Error(
      "La session Stripe a été fermée après un incident de programmation. Vous pouvez recommencer votre commande."
    );
    error.code = "PROMOTION_CHECKOUT_CLOSED_AFTER_SCHEDULING_FAILURE";
    throw error;
  }
}

async function expirePromotionCheckoutSession({ requestId, expiresAt, stripeCheckoutSessionId }) {
  const validRequestId = validateRequestId(requestId);

  if (typeof stripeCheckoutSessionId !== "string" || !stripeCheckoutSessionId.trim()) {
    throw new Error("Identifiant de session Stripe manquant pour l'expiration.");
  }

  const stockReservationRef = db.collection("stockReservations").doc(validRequestId);
  const stockReservationSnap = await stockReservationRef.get();

  if (!stockReservationSnap.exists) {
    return { expired: false, reason: "stock_reservation_not_found" };
  }

  const stockReservation = stockReservationSnap.data() || {};
  const currentExpiry = stockReservation.expiresAt?.toMillis?.();

  if (
    stockReservation.status !== "reserved" ||
    currentExpiry !== Number(expiresAt) ||
    stockReservation.stripeCheckoutSessionId !== stripeCheckoutSessionId
  ) {
    return { expired: false, reason: "reservation_changed" };
  }

  const stripe = getStripe();
  let session = await stripe.checkout.sessions.retrieve(stripeCheckoutSessionId);

  if (session.status === "complete") {
    return { expired: false, reason: "session_completed" };
  }

  if (session.status === "open") {
    try {
      session = await stripe.checkout.sessions.expire(stripeCheckoutSessionId);
    } catch (expireError) {
      // Un paiement peut avoir terminé la session entre retrieve() et expire().
      session = await stripe.checkout.sessions.retrieve(stripeCheckoutSessionId);

      if (session.status !== "complete" && session.status !== "expired") {
        throw expireError;
      }
    }
  }

  if (session.status === "complete") {
    return { expired: false, reason: "session_completed" };
  }

  if (session.status === "expired") {
    const stockResult = await releaseOrderStockReservation({
      requestId: validRequestId,
      stripeCheckoutSessionId,
      reason: "checkout_expired"
    });

    const promotionResult = await handleExpiredCheckoutReservation({
      requestId: validRequestId,
      stripeCheckoutSessionId
    });

    return {
      ...promotionResult,
      stockReleased: stockResult.released === true,
      stockReleaseReason: stockResult.reason || null
    };
  }

  return { expired: false, reason: "session_not_expired", status: session.status };
}

async function createInvoiceCheckoutSession({ factureId }) {
  const id = requiredText(factureId, "Identifiant de la facture");
  const factureRef = db.collection("factures").doc(id);
  const snap = await factureRef.get();
  if (!snap.exists) throw new Error("Facture introuvable.");
  const facture = snap.data() || {};
  if (String(facture.provider || "").toLowerCase() !== "stripe") throw new Error("Cette facture n'est pas compatible avec le paiement Stripe.");
  if (String(facture.statut || "").toLowerCase() === "payee") throw new Error("Cette facture est déjà payée.");
  const totalCentimes = Number(facture.totalCentimes ?? facture.montantCentimes ?? Math.round(Number(facture.total || 0) * 100));
  if (!Number.isFinite(totalCentimes) || totalCentimes <= 0) throw new Error("Montant de la facture invalide.");
  const client = facture.client || {};
  const email = String(facture.clientEmail || client.email || "").trim();
  let paymentRef;
  if (facture.paiementId) {
    const existingPaymentRef = db.collection("paiements").doc(String(facture.paiementId));
    const existingPaymentSnap = await existingPaymentRef.get();
    if (existingPaymentSnap.exists) {
      const existingPayment = existingPaymentSnap.data() || {};
      if (existingPayment.provider === "stripe" && existingPayment.statut === "en_attente" && existingPayment.checkoutUrl && existingPayment.stripeCheckoutSessionId) {
        return { checkoutUrl: existingPayment.checkoutUrl, stripeCheckoutSessionId: existingPayment.stripeCheckoutSessionId, paiementId: existingPaymentRef.id, alreadyCreated: true };
      }
    }
  }
  paymentRef = db.collection("paiements").doc();
  const session = await getStripe().checkout.sessions.create({
    mode: "payment",
    line_items: [{
      price_data: {
        currency: String(facture.devise || "EUR").toLowerCase(),
        product_data: { name: `Facture ${facture.numero || id}` },
        unit_amount: Math.round(totalCentimes)
      },
      quantity: 1
    }],
    ...(email ? { customer_email: email } : {}),
    success_url: `${SITE_URL}/pages/confirmation.html?facture=${encodeURIComponent(id)}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${SITE_URL}/pages/prestations.html?paiement=annule&facture=${encodeURIComponent(id)}`,
    metadata: { type: "facture", factureId: id, paiementId: paymentRef.id },
    payment_intent_data: { metadata: { type: "facture", factureId: id, paiementId: paymentRef.id } }
  }, { idempotencyKey: `invoice_${id}_${paymentRef.id}` });
  await paymentRef.set({
    type: "facture", factureId: id, factureNumero: facture.numero || id, statut: "en_attente", provider: "stripe",
    stripeCheckoutSessionId: session.id, checkoutSessionId: session.id, checkoutUrl: session.url || null,
    stripePaymentIntentId: session.payment_intent ? String(session.payment_intent) : null,
    transactionId: session.payment_intent ? String(session.payment_intent) : null,
    montantCentimes: Math.round(totalCentimes), devise: String(facture.devise || "EUR").toUpperCase(), client,
    createdAt: Timestamp.now(), updatedAt: Timestamp.now()
  });
  await factureRef.set({ statut: "paiement_demande", paiementId: paymentRef.id, stripeCheckoutSessionId: session.id, checkoutUrl: session.url || null, updatedAt: Timestamp.now() }, { merge: true });
  return { checkoutUrl: session.url, stripeCheckoutSessionId: session.id, paiementId: paymentRef.id };
}

async function createQuoteCheckoutSession({ devisId }) {
  const id = requiredText(devisId, "Identifiant du devis");
  const devisRef = db.collection("devis").doc(id);
  const snap = await devisRef.get();
  if (!snap.exists) throw new Error("Devis introuvable.");
  const devis = snap.data() || {};
  const acceptedStatuses = ["accepte", "accepted", "paiement_demande"];
  if (!acceptedStatuses.includes(String(devis.statut || "").toLowerCase())) throw new Error("Le devis doit être accepté avant le paiement.");
  const total = Number(devis.total || 0);
  if (!Number.isFinite(total) || total <= 0) throw new Error("Total du devis invalide.");
  const paymentRef = db.collection("paiements").doc();
  const session = await getStripe().checkout.sessions.create({
    mode: "payment",
    line_items: [{ price_data: { currency: "eur", product_data: { name: `Devis ${id}` }, unit_amount: Math.round(total * 100) }, quantity: 1 }],
    customer_email: devis.client?.email || undefined,
    invoice_creation: { enabled: true, invoice_data: { description: `Devis ${id}`, metadata: { type: "devis", devisId: id, paiementId: paymentRef.id } } },
    success_url: `${SITE_URL}/pages/confirmation.html?devis=${encodeURIComponent(id)}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${SITE_URL}/pages/prestations.html?paiement=annule&devis=${encodeURIComponent(id)}`,
    metadata: { type: "devis", devisId: id, paiementId: paymentRef.id },
    payment_intent_data: { metadata: { type: "devis", devisId: id, paiementId: paymentRef.id } }
  }, { idempotencyKey: `quote_${id}_${paymentRef.id}` });
  await paymentRef.set({
    type: "devis", devisId: id, statut: "en_attente", provider: "stripe", stripeCheckoutSessionId: session.id,
    checkoutSessionId: session.id, checkoutUrl: session.url || null,
    stripePaymentIntentId: session.payment_intent ? String(session.payment_intent) : null,
    transactionId: session.payment_intent ? String(session.payment_intent) : null,
    stripeInvoiceId: session.invoice ? String(session.invoice) : null, invoiceStripeId: session.invoice ? String(session.invoice) : null,
    montantCentimes: Math.round(total * 100), devise: "EUR", client: devis.client || {}, remboursement: { montantCentimes: 0, statut: null },
    createdAt: Timestamp.now(), updatedAt: Timestamp.now()
  });
  return { checkoutUrl: session.url, stripeCheckoutSessionId: session.id, paiementId: paymentRef.id };
}

async function upsertStripePayment({ session, transactionId, status, invoiceId = null }) {
  const metadata = session.metadata || {};
  const paiementId = metadata.paiementId || null;
  const ref = paiementId ? db.collection("paiements").doc(paiementId) : db.collection("paiements").doc(session.id);
  const existing = await ref.get();
  const base = existing.exists ? existing.data() : {};
  const paymentIntentId = transactionId || base.stripePaymentIntentId || (session.payment_intent ? String(session.payment_intent) : null);
  await ref.set({
    ...base, provider: "stripe", type: metadata.type || base.type || "commande", statut: status,
    commandeId: metadata.commandeId || base.commandeId || null, devisId: metadata.devisId || base.devisId || null,
    stripeCheckoutSessionId: session.id || base.stripeCheckoutSessionId || null, checkoutSessionId: session.id || base.checkoutSessionId || null,
    stripePaymentIntentId: paymentIntentId, transactionId: paymentIntentId,
    stripeInvoiceId: invoiceId || session.invoice || base.stripeInvoiceId || null, invoiceStripeId: invoiceId || session.invoice || base.invoiceStripeId || null,
    montantCentimes: session.amount_total ?? base.montantCentimes ?? 0, devise: String(session.currency || base.devise || "eur").toUpperCase(),
    client: base.client || { email: session.customer_details?.email || session.customer_email || null }, updatedAt: Timestamp.now(),
    ...(status === "paye" ? { paidAt: Timestamp.now() } : {})
  }, { merge: true });
  return ref.id;
}

async function retrieveInvoice(invoiceId) {
  if (!invoiceId) return null;
  try { return await getStripe().invoices.retrieve(String(invoiceId)); }
  catch (error) { console.error("Impossible de récupérer la facture Stripe :", error); return null; }
}

async function upsertInvoiceFromStripe({ session = null, invoice: providedInvoice = null, status = "payee" }) {
  const invoiceId = providedInvoice?.id || (session?.invoice ? String(session.invoice) : session?.metadata?.invoiceId || null);
  if (!invoiceId) return null;
  const invoice = providedInvoice || await retrieveInvoice(invoiceId);
  const metadata = invoice?.metadata || session?.metadata || {};
  if (metadata.type !== "devis" || !metadata.devisId) return null;
  const id = `STRIPE-${invoiceId}`;
  const ref = db.collection("factures").doc(id);
  const existing = await ref.get();
  const base = existing.exists ? existing.data() : {};
  const clientEmail = invoice?.customer_email || session?.customer_details?.email || session?.customer_email || base.clientEmail || null;
  const totalCentimes = invoice?.total ?? session?.amount_total ?? base.totalCentimes ?? 0;
  const devise = String(invoice?.currency || session?.currency || base.devise || "eur").toUpperCase();
  const pdfUrl = invoice?.invoice_pdf || base.pdfUrl || null;
  const hostedUrl = invoice?.hosted_invoice_url || base.hostedUrl || null;
  await ref.set({
    numero: invoice?.number || base.numero || id, provider: "stripe", stripeInvoiceId: invoiceId,
    statut: invoice?.status === "paid" ? "payee" : status, type: "devis", commandeId: null, devisId: metadata.devisId,
    paiementId: metadata.paiementId || base.paiementId || null, requestId: metadata.requestId || base.requestId || null,
    client: base.client || (invoice?.customer_name ? { nom: invoice.customer_name, email: clientEmail } : { email: clientEmail }),
    clientEmail, totalCentimes, devise, pdfUrl, hostedUrl,
    paidAt: invoice?.status_transitions?.paid_at ? Timestamp.fromMillis(Number(invoice.status_transitions.paid_at) * 1000) : base.paidAt || null,
    createdAt: base.createdAt || Timestamp.now(), updatedAt: Timestamp.now()
  }, { merge: true });
  return { id, invoiceId, commandeId: null, devisId: metadata.devisId, paiementId: metadata.paiementId || base.paiementId || null, clientEmail, totalCentimes, devise, pdfUrl, hostedUrl, status: invoice?.status === "paid" ? "payee" : status };
}

async function upsertCommandeInvoiceFromStripe({ session = null, invoice: providedInvoice = null, commandeId, paiementId = null }) {
  const idCommande = requiredText(String(commandeId || ""), "Commande");
  const invoiceId = providedInvoice?.id || (session?.invoice ? String(session.invoice) : null);
  if (!invoiceId) return null;

  const invoice = providedInvoice || await retrieveInvoice(invoiceId);
  if (!invoice) return null;

  const metadata = invoice.metadata || session?.metadata || {};
  if (metadata.type !== "commande") return null;

  const id = `STRIPE-${invoiceId}`;
  const ref = db.collection("factures").doc(id);
  const existing = await ref.get();
  const base = existing.exists ? existing.data() || {} : {};

  const commandeSnap = await db.collection("commandes").doc(idCommande).get();
  const commande = commandeSnap.exists ? commandeSnap.data() || {} : {};
  const client = commande.client || {};

  const clientEmail =
    invoice.customer_email ||
    session?.customer_details?.email ||
    session?.customer_email ||
    client.email ||
    base.clientEmail ||
    null;

  const totalCentimes =
    invoice.total ??
    session?.amount_total ??
    base.totalCentimes ??
    commande.montants?.totalCentimes ??
    0;

  const devise = String(
    invoice.currency ||
    session?.currency ||
    base.devise ||
    "eur"
  ).toUpperCase();

  const pdfUrl = invoice.invoice_pdf || base.pdfUrl || null;
  const hostedUrl = invoice.hosted_invoice_url || base.hostedUrl || null;
  const status = invoice.status === "paid" ? "payee" : "en_attente";

  await ref.set({
    numero: invoice.number || base.numero || id,
    provider: "stripe",
    stripeInvoiceId: invoiceId,
    statut: status,
    type: "commande",
    commandeId: idCommande,
    devisId: null,
    paiementId: paiementId || metadata.paiementId || base.paiementId || null,
    requestId: metadata.requestId || session?.metadata?.requestId || base.requestId || null,
    client,
    clientEmail,
    totalCentimes,
    devise,
    pdfUrl,
    hostedUrl,
    paidAt: invoice.status_transitions?.paid_at
      ? Timestamp.fromMillis(Number(invoice.status_transitions.paid_at) * 1000)
      : base.paidAt || null,
    createdAt: base.createdAt || Timestamp.now(),
    updatedAt: Timestamp.now()
  }, { merge: true });

  return {
    id,
    invoiceId,
    commandeId: idCommande,
    paiementId: paiementId || metadata.paiementId || base.paiementId || null,
    clientEmail,
    totalCentimes,
    devise,
    pdfUrl,
    hostedUrl,
    status
  };
}

async function sendCommandeInvoiceEmail({ commandeId, invoice }) {
  if (!commandeId || !invoice?.invoiceId || !invoice.pdfUrl) {
    return { sent: false, skipped: true, reason: "INVOICE_NOT_READY" };
  }

  const email = String(invoice.clientEmail || "").trim();
  if (!email) {
    return { sent: false, skipped: true, reason: "CLIENT_EMAIL_MISSING" };
  }

  const ref = db.collection("factures").doc(invoice.id);
  const old = await ref.get();

  if (old.exists && old.data()?.email?.status === "sent") {
    return {
      sent: true,
      alreadySent: true,
      emailId: old.data()?.email?.messageId || null
    };
  }

  const { apiKey, from } = emailConfig();

  const total = new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency: invoice.devise || "EUR"
  }).format(Number(invoice.totalCentimes || 0) / 100);

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `commande-invoice-email-${invoice.invoiceId}`
    },
    body: JSON.stringify({
      from,
      to: [email],
      subject: "Paiement confirmé — Le Carnet du Chef",
      html: `<p>Bonjour${invoice.client?.nom ? ` ${String(invoice.client.nom)}` : ""},</p>
<p>Votre paiement de la commande <strong>${String(commandeId)}</strong> a bien été confirmé.</p>
<p>Montant payé : <strong>${total}</strong>.</p>
<p>Votre facture est jointe à cet e-mail.</p>
${invoice.hostedUrl ? `<p><a href="${invoice.hostedUrl}">Consulter la facture en ligne</a></p>` : ""}
<p>Merci pour votre confiance,<br>Le Carnet du Chef</p>`,
      attachments: [{
        path: invoice.pdfUrl,
        filename: `facture-${commandeId}.pdf`
      }]
    })
  });

  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(`Resend email error ${response.status}: ${JSON.stringify(body)}`);
  }

  await ref.set({
    email: {
      status: "sent",
      messageId: body?.id || null,
      sentAt: Timestamp.now(),
      recipient: email
    },
    updatedAt: Timestamp.now()
  }, { merge: true });

  return {
    sent: true,
    emailId: body?.id || null
  };
}

async function sendInvoiceEmail({ devisId, invoice }) {
  if (!devisId || !invoice?.invoiceId || !invoice.pdfUrl) return { sent: false, skipped: true, reason: "INVOICE_NOT_READY" };
  const snap = await db.collection("devis").doc(String(devisId)).get();
  if (!snap.exists) return { sent: false, skipped: true, reason: "QUOTE_NOT_FOUND" };
  const devis = snap.data() || {};
  const email = String(invoice.clientEmail || devis.client?.email || "").trim();
  if (!email) return { sent: false, skipped: true, reason: "CLIENT_EMAIL_MISSING" };
  const ref = db.collection("factures").doc(invoice.id);
  const old = await ref.get();
  if (old.exists && old.data()?.email?.status === "sent") return { sent: true, alreadySent: true, emailId: old.data()?.email?.messageId || null };
  const { apiKey, from } = emailConfig();
  const total = new Intl.NumberFormat("fr-FR", { style: "currency", currency: invoice.devise || "EUR" }).format(Number(invoice.totalCentimes || 0) / 100);
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": `invoice-email-${invoice.invoiceId}` },
    body: JSON.stringify({
      from, to: [email], subject: "Paiement confirmé — Le Carnet du Chef",
      html: `<p>Bonjour ${String(devis.client?.nom || "")},</p><p>Votre paiement du devis <strong>${devisId}</strong> a bien été validé.</p><p>Montant payé : <strong>${total}</strong>.</p><p>Votre devis a bien été réglé et votre facture est jointe à cet e-mail.</p>${invoice.hostedUrl ? `<p><a href="${invoice.hostedUrl}">Consulter la facture en ligne</a></p>` : ""}<p>Merci pour votre confiance,<br>Le Carnet du Chef</p>`,
      attachments: [{ path: invoice.pdfUrl, filename: `facture-${devisId}.pdf` }]
    })
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Resend email error ${response.status}: ${JSON.stringify(body)}`);
  await ref.set({ email: { status: "sent", messageId: body?.id || null, sentAt: Timestamp.now(), recipient: email }, updatedAt: Timestamp.now() }, { merge: true });
  return { sent: true, emailId: body?.id || null };
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;",
    '"': "&quot;", "'": "&#39;",
  })[character]);
}

async function sendNewOrderNotificationEmail({ commandeId, numeroCommande }) {
  const validCommandeId = requiredText(String(commandeId || ""), "Identifiant de commande");
  const orderRef = db.collection("commandes").doc(validCommandeId);
  const orderSnap = await orderRef.get();

  if (!orderSnap.exists) {
    throw new Error(`Notification nouvelle commande : commande introuvable (${validCommandeId}).`);
  }

  const order = orderSnap.data() || {};
  if (order.notifications?.commandeAdmin?.status === "sent") {
    return {
      sent: true,
      idempotent: true,
      emailId: order.notifications.commandeAdmin.messageId || null,
    };
  }

  const client = order.client || {};
  const montants = order.montants || {};
  const lignes = Array.isArray(order.lignes) ? order.lignes : [];
  const linesHtml = lignes.map((line) => {
    const nom = escapeHtml(line.formuleNom || line.nom || "Article");
    const quantite = escapeHtml(Number(line.quantite || 0));
    return `<li>${nom} × ${quantite}</li>`;
  }).join("");

  const numero = String(numeroCommande || order.numeroCommande || validCommandeId);
  const { apiKey, from } = emailConfig();

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `commande-admin/${validCommandeId}`,
    },
    body: JSON.stringify({
      from,
      to: ["lecarnetduchef@gmail.com"],
      subject: `🔔 Nouvelle commande ${numero}`,
      html: `
        <h2>Nouvelle commande reçue</h2>
        <p><strong>Commande :</strong> ${escapeHtml(numero)}</p>
        <p><strong>Client :</strong> ${escapeHtml(client.prenom || "")} ${escapeHtml(client.nom || "")}</p>
        <p><strong>Email :</strong> ${escapeHtml(client.email || "")}</p>
        <p><strong>Téléphone :</strong> ${escapeHtml(client.telephone || "")}</p>
        <p><strong>Mode de réception :</strong> ${escapeHtml(order.modeReception || "")}</p>
        <p><strong>Date :</strong> ${escapeHtml(order.dateCommande || "")}</p>
        <p><strong>Créneau :</strong> ${escapeHtml(order.creneau || "")}</p>
        <p><strong>Total :</strong> ${(Number(montants.totalCentimes || 0) / 100).toFixed(2).replace(".", ",")} €</p>
        <h3>Articles</h3>
        <ul>${linesHtml || "<li>Aucun article</li>"}</ul>
        <p><a href="${SITE_URL}/admin/">Ouvrir l'administration</a></p>
      `,
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Resend ${response.status}: ${body}`);
  }

  const responseBody = await response.json();
  await orderRef.set({
    notifications: {
      commandeAdmin: {
        status: "sent",
        messageId: responseBody?.id || null,
        sentAt: Timestamp.now(),
        recipient: "lecarnetduchef@gmail.com",
      },
    },
    updatedAt: Timestamp.now(),
  }, { merge: true });

  console.log("Notification nouvelle commande envoyée", validCommandeId);
  return { sent: true, emailId: responseBody?.id || null };
}

async function sendPaymentReceivedNotificationEmail({ factureId, facture }) {
  try {
    const { apiKey, from } = emailConfig();
    const data = facture || {};
    const numero = String(data.numero || data.numeroFacture || factureId);
    const client = data.client || {};
    const montantCentimes = Number(
      data.totalCentimes ??
      data.montantCentimes ??
      data.montantTotalCentimes ??
      (Number(data.total || 0) * 100)
    );

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from,
        to: ["lecarnetduchef@gmail.com"],
        subject: `🔔 Paiement reçu — Facture ${numero}`,
        html: `
          <h2>Paiement reçu</h2>
          <p><strong>Facture :</strong> ${numero}</p>
          <p><strong>Montant :</strong> ${(montantCentimes / 100).toFixed(2).replace(".", ",")} €</p>
          <p><strong>Client :</strong> ${String(client.prenom || "")} ${String(client.nom || "")}</p>
          <p><strong>Email :</strong> ${String(client.email || data.email || "")}</p>
          <p><strong>Facture ID :</strong> ${factureId}</p>
          <p><a href="${SITE_URL}/admin/">Ouvrir l'administration</a></p>
        `
      })
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Resend ${response.status}: ${body}`);
    }

    console.log("Notification paiement reçu envoyée", factureId);
  } catch (error) {
    console.error("Échec notification paiement reçu :", error);
  }
}


async function handleCheckoutCompleted(session) {
  if (session.payment_status !== "paid") return { handled: false, paymentStatus: session.payment_status || null };
  const metadata = session.metadata || {};
  const transactionId = requiredText(String(session.payment_intent || ""), "Référence de paiement Stripe");
  if (metadata.type === "facture") {
    const factureId = requiredText(String(metadata.factureId || ""), "Identifiant de la facture");
    const factureRef = db.collection("factures").doc(factureId);
    const factureSnap = await factureRef.get();
    if (!factureSnap.exists) throw new Error("Facture introuvable pour ce paiement.");

    const factureData = factureSnap.data() || {};
    const alreadyPaid = factureData.statut === "payee";

    const paiementId = await upsertStripePayment({ session, transactionId, status: "paye", invoiceId: factureId });
    await factureRef.set({ statut: "payee", paiementId, stripeCheckoutSessionId: session.id, stripePaymentIntentId: transactionId, paidAt: Timestamp.now(), updatedAt: Timestamp.now() }, { merge: true });

    if (!alreadyPaid) {
      await sendPaymentReceivedNotificationEmail({
        factureId,
        facture: factureData
      });
    }

    return { handled: true, type: "facture", paiementId, factureId };
  }
  if (metadata.type === "devis") {
    const paiementId = await upsertStripePayment({ session, transactionId, status: "paye", invoiceId: session.invoice || null });
    await db.collection("devis").doc(String(metadata.devisId)).set({ statut: "paye", paiementId, stripeCheckoutSessionId: session.id, stripePaymentIntentId: transactionId, updatedAt: Timestamp.now() }, { merge: true });
    const facture = await upsertInvoiceFromStripe({ session });
    if (facture?.pdfUrl) await sendInvoiceEmail({ devisId: metadata.devisId, invoice: facture });
    return { handled: true, type: "devis", paiementId, factureId: facture?.id || null };
  }
  const requestId = validateRequestId(metadata.requestId || session.client_reference_id);
  let result;
  try {
    result = await finalizePaidOrder({ requestId, transactionId, paidAt: Timestamp.now(), stripeCheckoutSessionId: session.id });
  } catch (error) {
    if (error instanceof OrderCreationError && error.code === "INSUFFICIENT_STOCK_AFTER_PAYMENT") {
      const paiementId = await upsertStripePayment({ session, transactionId, status: "paye" });
      const refundResult = await refundPaidCheckout({
        session,
        requestId,
        reason: "stock_insuffisant_apres_paiement",
        paiementId
      });

      return {
        handled: true,
        type: "commande",
        paiementId,
        refunded: refundResult.paymentStatus === "rembourse",
        refundPending: refundResult.refundStatus === "pending",
        refundFailed: refundResult.refundStatus === "failed",
        refundStatus: refundResult.refundStatus,
        refundAmountCentimes: refundResult.refundAmountCentimes,
        reason: "INSUFFICIENT_STOCK_AFTER_PAYMENT"
      };
    }
    throw error;
  }
  const paiementId = await upsertStripePayment({ session, transactionId, status: "paye" });

  await sendNewOrderNotificationEmail({
    commandeId: result.commandeId,
    numeroCommande: result.numeroCommande
  });
  let facture = null;

  if (session.invoice) {
    facture = await upsertCommandeInvoiceFromStripe({
      session,
      commandeId: result.commandeId,
      paiementId
    });

    if (facture) {
      await attachInvoiceToOrder({
        commandeId: result.commandeId,
        invoiceStripeId: facture.invoiceId,
        invoicePdfUrl: facture.pdfUrl,
        invoiceHostedUrl: facture.hostedUrl,
        invoiceStatus: facture.status
      });

      if (facture.pdfUrl) {
        await sendCommandeInvoiceEmail({
          commandeId: result.commandeId,
          invoice: facture
        });
      }
    }
  }

  return {
    handled: true,
    type: "commande",
    paiementId,
    factureId: facture?.id || null,
    ...result
  };
}

async function refundPaidCheckout({ session, requestId, reason, paiementId = null }) {
  const paymentIntentId = stripeObjectId(session.payment_intent);
  if (!paymentIntentId) {
    throw new Error("Identifiant PaymentIntent Stripe manquant pour le remboursement.");
  }

  const stripe = getStripe();
  const existing = await listAllRefunds(stripe.refunds, paymentIntentId);

  const refund = selectRefundForRetry(existing, requestId);

  if (!refund && existing.length > 1) {
    await reconcileStripeRefunds({
      paymentIntentId,
      fallbackRefunds: existing,
      requestId,
      paiementId
    });
    throw new Error("Plusieurs remboursements Stripe existent. Réconciliation requise avant toute nouvelle tentative.");
  }

  if (refund && !["failed", "canceled"].includes(refund.status)) {
    const result = await reconcileStripeRefunds({
      paymentIntentId,
      fallbackRefunds: existing,
      requestId,
      paiementId
    });

    return {
      refundId: refund.id,
      refundStatus: result.refundStatus,
      paymentStatus: result.paymentStatus,
      refundAmountCentimes: result.refundAmountCentimes
    };
  }

  // Un remboursement échoué ou annulé peut être retenté.
  // La clé évolue avec le nombre de tentatives déjà présentes chez Stripe.
  const retryNumber = existing.length;
  const createdRefund = await stripe.refunds.create({
    payment_intent: paymentIntentId,
    reason: "requested_by_customer",
    metadata: {
      requestId,
      reason,
      type: "commande",
      paiementId: paiementId || ""
    }
  }, {
    idempotencyKey: `stock-refund-${paymentIntentId}-${requestId}-${retryNumber}`
  });

  const result = await reconcileStripeRefunds({
    paymentIntentId,
    fallbackRefunds: [...existing, createdRefund],
    requestId,
    paiementId
  });

  return {
    refundId: createdRefund.id,
    refundStatus: result.refundStatus,
    paymentStatus: result.paymentStatus,
    refundAmountCentimes: result.refundAmountCentimes
  };
}

async function handlePaymentFailure(paymentIntent) {
  const requestId = paymentIntent.metadata?.requestId;
  if (!requestId) return { handled: false };

  const validRequestId = validateRequestId(requestId);
  await db.collection("paymentAttempts").doc(validRequestId).set({
    lastPaymentFailureAt: Timestamp.now(),
    lastPaymentFailureCode: paymentIntent.last_payment_error?.code || null,
    lastPaymentFailureMessage: paymentIntent.last_payment_error?.message || null,
    paymentTransactionId: String(paymentIntent.id),
    stripePaymentIntentId: String(paymentIntent.id),
    updatedAt: Timestamp.now()
  }, { merge: true });

  return { handled: true, requestId: validRequestId, retryable: true };
}

async function handleCheckoutExpired(session) {
  const requestId = session.metadata?.requestId || session.client_reference_id;
  if (!requestId) return { handled: false };

  const validRequestId = validateRequestId(requestId);
  const stockResult = await releaseOrderStockReservation({
    requestId: validRequestId,
    reason: "checkout_expired",
    stripeCheckoutSessionId: session.id
  });

  const promotionResult = await handleExpiredCheckoutReservation({
    requestId: validRequestId,
    stripeCheckoutSessionId: session.id
  });

  return {
    handled: true,
    requestId: validRequestId,
    stockReleased: stockResult.released === true,
    stockReleaseReason: stockResult.reason || null,
    promotion: promotionResult || null
  };
}

async function handleCheckoutAsyncPaymentFailed(session) {
  const requestId = session.metadata?.requestId || session.client_reference_id;
  if (!requestId) return { handled: false };

  const validRequestId = validateRequestId(requestId);
  const failureResult = await markCheckoutAsyncPaymentFailed({
    requestId: validRequestId,
    stripeCheckoutSessionId: session.id
  });

  let promotionResult = null;
  if (failureResult.failed || failureResult.reason === "already_failed") {
    promotionResult = await handleExpiredCheckoutReservation({
      requestId: validRequestId,
      stripeCheckoutSessionId: session.id,
      terminalStatus: "failed"
    });
  }

  return {
    handled: true,
    requestId: validRequestId,
    failureRecorded: failureResult.failed === true,
    failureReason: failureResult.reason || null,
    stockReleased: failureResult.failed === true,
    promotion: promotionResult
  };
}

async function handleInvoicePaid(invoice) {
  const metadata = invoice.metadata || {};

  if (metadata.type === "commande" && metadata.commandeId) {
    const commandeId = String(metadata.commandeId);
    const commandeSnap = await db.collection("commandes").doc(commandeId).get();

    if (!commandeSnap.exists) {
      return {
        handled: false,
        ignored: true,
        reason: "ORDER_NOT_READY",
        commandeId
      };
    }

    const facture = await upsertCommandeInvoiceFromStripe({
      invoice,
      commandeId
    });

    if (facture) {
      await attachInvoiceToOrder({
        commandeId,
        invoiceStripeId: facture.invoiceId,
        invoicePdfUrl: facture.pdfUrl,
        invoiceHostedUrl: facture.hostedUrl,
        invoiceStatus: facture.status
      });

      if (facture.pdfUrl) {
        await sendCommandeInvoiceEmail({
          commandeId,
          invoice: facture
        });
      }
    }

    return {
      handled: true,
      type: "commande",
      factureId: facture?.id || null
    };
  }

  if (metadata.type !== "devis" || !metadata.devisId) {
    return {
      handled: false,
      ignored: true,
      reason: "NOT_QUOTE_INVOICE"
    };
  }

  const facture = await upsertInvoiceFromStripe({
    invoice,
    status: "payee"
  });

  const paiementId = metadata.paiementId || null;

  if (paiementId) {
    await db.collection("paiements").doc(paiementId).set({
      statut: "paye",
      stripeInvoiceId: invoice.id,
      invoiceStripeId: invoice.id,
      paidAt: Timestamp.now(),
      updatedAt: Timestamp.now()
    }, { merge: true });
  }

  await db.collection("devis").doc(String(metadata.devisId)).set({
    statut: "paye",
    paiementId,
    stripeInvoiceId: invoice.id,
    updatedAt: Timestamp.now()
  }, { merge: true });

  if (facture?.pdfUrl) {
    await sendInvoiceEmail({
      devisId: metadata.devisId,
      invoice: facture
    });
  }

  return {
    handled: true,
    type: "devis",
    factureId: facture?.id || null
  };
}


async function retryPendingStripeInvoiceEmails() {
  const snapshot = await db.collection("factures")
    .where("provider", "==", "stripe")
    .get();

  const pendingInvoices = snapshot.docs.filter((document) =>
    document.data()?.statut === "payee"
  );

  const result = { scanned: pendingInvoices.length, sent: 0, skipped: 0, failed: 0 };

  for (const document of pendingInvoices) {
    const data = document.data() || {};

    if (data.email?.status === "sent" || !data.stripeInvoiceId
        || !["commande", "devis"].includes(data.type)) {
      result.skipped++;
      continue;
    }

    try {
      const invoice = await getStripe().invoices.retrieve(String(data.stripeInvoiceId));

      if (!invoice || invoice.status !== "paid" || !invoice.invoice_pdf) {
        result.skipped++;
        continue;
      }

      if (data.type === "commande") {
        const commandeId = String(data.commandeId || invoice.metadata?.commandeId || "");
        if (!commandeId) {
          result.skipped++;
          continue;
        }

        const facture = await upsertCommandeInvoiceFromStripe({
          invoice,
          commandeId,
          paiementId: data.paiementId || null
        });

        if (!facture?.pdfUrl) {
          result.skipped++;
          continue;
        }

        await attachInvoiceToOrder({
          commandeId,
          invoiceStripeId: facture.invoiceId,
          invoicePdfUrl: facture.pdfUrl,
          invoiceHostedUrl: facture.hostedUrl,
          invoiceStatus: facture.status
        });

        const sent = await sendCommandeInvoiceEmail({ commandeId, invoice: facture });
        if (sent.sent && !sent.alreadySent) result.sent++;
        else result.skipped++;
      } else {
        const devisId = String(data.devisId || invoice.metadata?.devisId || "");
        if (!devisId) {
          result.skipped++;
          continue;
        }

        const facture = await upsertInvoiceFromStripe({ invoice, status: "payee" });
        if (!facture?.pdfUrl) {
          result.skipped++;
          continue;
        }

        const sent = await sendInvoiceEmail({ devisId, invoice: facture });
        if (sent.sent && !sent.alreadySent) result.sent++;
        else result.skipped++;
      }
    } catch (error) {
      result.failed++;
      console.error(`Échec de reprise de la facture ${document.id} :`, error);
    }
  }

  console.info("Reprise automatique des factures terminée :", result);
  return result;
}


async function retryPendingCheckoutSessions() {
  const snapshot = await db.collection("paymentAttempts")
    .where("status", "==", "awaiting_payment")
    .get();

  const result = { scanned: snapshot.docs.length, recovered: 0, expired: 0, skipped: 0, failed: 0 };
  const retryBefore = Date.now() - 2 * 60 * 1000;

  for (const document of snapshot.docs) {
    const requestId = document.id;
    const attempt = document.data() || {};

    if (attempt.stockReserved !== true) {
      result.skipped++;
      continue;
    }

    const updatedAt = attempt.updatedAt?.toMillis?.()
      ?? (attempt.updatedAt instanceof Date ? attempt.updatedAt.getTime() : 0);

    if (updatedAt && updatedAt > retryBefore) {
      result.skipped++;
      continue;
    }

    try {
      const reservationSnap = await db.collection("stockReservations").doc(requestId).get();

      if (!reservationSnap.exists) {
        result.skipped++;
        continue;
      }

      const reservation = reservationSnap.data() || {};

      if (reservation.status !== "reserved") {
        result.skipped++;
        continue;
      }

      const reservationExpiry = reservation.expiresAt?.toMillis?.()
        ?? (reservation.expiresAt instanceof Date ? reservation.expiresAt.getTime() : 0);

      const reservationSessionId = reservation.stripeCheckoutSessionId || null;
      const attemptSessionId = attempt.stripeCheckoutSessionId || null;

      if (
        reservationSessionId &&
        attemptSessionId &&
        reservationSessionId !== attemptSessionId
      ) {
        throw new Error("Identifiants de session Stripe contradictoires : réservation conservée.");
      }

      const recoverySessionId = reservationSessionId || attemptSessionId;
      let existingStripeSession = null;

      if (recoverySessionId) {
        const stripeSession = await getStripe().checkout.sessions.retrieve(recoverySessionId);
        existingStripeSession = stripeSession;
        if (stripeSession.status === "complete") {
          if (stripeSession.payment_status === "paid") {
            await handleCheckoutCompleted(stripeSession);
            result.recovered++;
          } else {
            console.info(
              `Checkout ${requestId} terminé, paiement asynchrone en attente : réservation conservée.`
            );
            result.skipped++;
          }
          continue;
        }
      }

      if (reservationSessionId && reservationExpiry && reservationExpiry <= Date.now()) {
        const expiration = await expirePromotionCheckoutSession({
          requestId,
          expiresAt: reservationExpiry,
          stripeCheckoutSessionId: reservationSessionId
        });

        if (expiration.expired) result.expired++;
        else result.skipped++;

        continue;
      }

      const promotionReservationSnap = await db.collection("promotionReservations").doc(requestId).get();
      const promotionReservation = promotionReservationSnap.exists
        ? promotionReservationSnap.data() || {}
        : null;
      const promotionNeedsRepair = Boolean(
        promotionReservation
        && promotionReservation.status === "reserved"
        && (
          promotionReservation.phase !== "checkout"
          || promotionReservation.stripeCheckoutSessionId !== attemptSessionId
          || !promotionReservation.expiresAt
        )
      );
      const attemptComplete = Boolean(attempt.checkoutUrl && attemptSessionId);
      const reservationComplete = Boolean(reservationSessionId && reservationExpiry);

      if (attemptComplete && reservationComplete && !promotionNeedsRepair) {
        result.skipped++;
        continue;
      }

      const recovery = await recoverCheckoutSession({
        requestId,
        existingStripeSession
      });

      if (recovery?.expired) {
        result.expired++;
      } else if (
        recovery?.alreadyPaid ||
        recovery?.alreadyCompleted ||
        recovery?.checkoutUrl
      ) {
        result.recovered++;
      } else {
        result.skipped++;
      }
    } catch (error) {
      result.failed++;
      console.error(`Échec de reprise Checkout ${requestId} :`, error);
    }
  }

  console.info("Reprise automatique des sessions Checkout terminée :", result);
  return result;
}

async function getCheckoutStatus(sessionId) {
  const id = requiredText(sessionId, "Session Stripe");
  const session = await getStripe().checkout.sessions.retrieve(id);
  const metadata = session.metadata || {};

  if (metadata.type === "devis") {
    const paiementId = String(metadata.paiementId || "").trim();
    let paymentSnap = null;
    if (paiementId) paymentSnap = await db.collection("paiements").doc(paiementId).get();
    if (!paymentSnap || !paymentSnap.exists) {
      const query = await db.collection("paiements").where("stripeCheckoutSessionId", "==", id).limit(1).get();
      paymentSnap = query.empty ? null : query.docs[0];
    }
    const payment = paymentSnap?.exists ? paymentSnap.data() || {} : {};
    const devisId = String(metadata.devisId || payment.devisId || "").trim();
    let devisData = null;
    if (devisId) {
      const devisSnap = await db.collection("devis").doc(devisId).get();
      devisData = devisSnap.exists ? devisSnap.data() || {} : null;
    }
    const confirmed = payment.statut === "paye" && devisData?.statut === "paye";
    return {
      status: confirmed ? "paid" : "pending",
      type: "devis",
      devisId: devisId || null,
      paiementId: paiementId || payment.id || null,
      invoiceId: payment.stripeInvoiceId || payment.invoiceStripeId || session.invoice || null
    };
  }

  const requestId = metadata.requestId || session.client_reference_id;
  if (!requestId) return { status: session.payment_status || "unpaid", numeroCommande: null };
  const attempt = await db.collection("paymentAttempts").doc(validateRequestId(requestId)).get();
  const data = attempt.exists ? attempt.data() : null;
  return { status: data?.status === "paid" ? "paid" : session.payment_status || "unpaid", numeroCommande: data?.numeroCommande || null, commandeId: data?.status === "paid" ? data?.commandeId || null : null };
}


async function reconcileStripeRefunds({
  paymentIntentId,
  fallbackRefund = null,
  fallbackRefunds = [],
  requestId = null,
  paiementId = null
}) {
  const cleanPaymentIntentId = stripeObjectId(paymentIntentId);
  if (!cleanPaymentIntentId) {
    throw new Error("Identifiant PaymentIntent Stripe invalide.");
  }

  let paymentSnapshot = await db.collection("paiements")
    .where("stripePaymentIntentId", "==", cleanPaymentIntentId)
    .limit(1).get();

  if (paymentSnapshot.empty && paiementId) {
    const direct = await db.collection("paiements").doc(String(paiementId)).get();
    if (direct.exists) {
      paymentSnapshot = { empty: false, docs: [direct] };
    }
  }

  if (paymentSnapshot.empty) {
    return { handled: false, reason: "PAYMENT_NOT_FOUND" };
  }

  const paymentDoc = paymentSnapshot.docs[0];
  const paymentRef = paymentDoc.ref;
  const payment = paymentDoc.data() || {};

  const listedRefunds = await listAllRefunds(
    getStripe().refunds,
    cleanPaymentIntentId
  );

  const byId = new Map();
  for (const item of [
    ...listedRefunds,
    ...(fallbackRefunds || []),
    ...(fallbackRefund ? [fallbackRefund] : [])
  ]) {
    if (item?.id) byId.set(String(item.id), item);
  }

  const refunds = [...byId.values()];
  if (!refunds.length) {
    throw new Error("Aucun remboursement Stripe vérifiable pour ce paiement.");
  }

  const summary = summarizeRefunds(refunds, Number(payment.montantCentimes || 0));
  const now = Timestamp.now();

  for (const refund of refunds) {
    const status = refund.status === "succeeded"
      ? "rembourse"
      : ["failed", "canceled"].includes(refund.status)
        ? "echec"
        : "en_attente";

    await db.collection("remboursements").doc(String(refund.id)).set({
      paiementId: paymentRef.id,
      provider: "stripe",
      stripeRefundId: String(refund.id),
      stripeChargeId: stripeObjectId(refund.charge),
      stripePaymentIntentId: cleanPaymentIntentId,
      commandeId: payment.commandeId || null,
      devisId: payment.devisId || null,
      type: payment.type || "commande",
      montantCentimes: Number(refund.amount || 0),
      devise: String(refund.currency || "eur").toUpperCase(),
      statut: status,
      updatedAt: now,
      refundedAt: status === "rembourse" ? now : FieldValue.delete()
    }, { merge: true });
  }

  const effectivePaymentStatus = summary.paymentStatus || "paye";

  const paymentUpdate = {
    statut: effectivePaymentStatus,
    refundAmountCentimes: summary.confirmed,
    refundStatus: summary.refundStatus,
    updatedAt: now
  };
  paymentUpdate.refundedAt = summary.confirmed > 0 ? now : FieldValue.delete();

  await paymentRef.set(paymentUpdate, { merge: true });

  if (payment.commandeId) {
    await db.collection("commandes").doc(String(payment.commandeId)).set({
      paiement: {
        refundAmountCentimes: summary.confirmed,
        refundStatus: summary.refundStatus,
        statut: effectivePaymentStatus,
        refundedAt: summary.confirmed > 0 ? now : FieldValue.delete()
      },
      updatedAt: now
    }, { merge: true });
  }

  if (payment.devisId) {
    await db.collection("devis").doc(String(payment.devisId)).set({
      statut: effectivePaymentStatus,
      updatedAt: now
    }, { merge: true });
  }

  let attemptRef = requestId
    ? db.collection("paymentAttempts").doc(String(requestId))
    : null;

  if (!attemptRef && payment.commandeId) {
    const attempts = await db.collection("paymentAttempts")
      .where("commandeId", "==", String(payment.commandeId))
      .limit(1).get();
    if (!attempts.empty) attemptRef = attempts.docs[0].ref;
  }

  if (attemptRef) {
    const attemptUpdate = {
      refundStatus: summary.refundStatus,
      refundAmountCentimes: summary.confirmed,
      updatedAt: now
    };
    if (summary.attemptStatus) attemptUpdate.status = summary.attemptStatus;
    await attemptRef.set(attemptUpdate, { merge: true });
  }

  return {
    handled: true,
    type: "remboursement",
    paymentStatus: summary.paymentStatus,
    attemptStatus: summary.attemptStatus,
    refundAmountCentimes: summary.confirmed,
    refundStatus: summary.refundStatus
  };
}

async function handleStripeWebhook(rawBody, signature) {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) throw new Error("STRIPE_WEBHOOK_SECRET est manquante.");
  if (typeof signature !== "string" || !signature.trim()) {
    const error = new Error("Signature Stripe manquante.");
    error.code = "STRIPE_WEBHOOK_INVALID_SIGNATURE";
    throw error;
  }
  let event;
  try {
    event = getStripe().webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (error) {
    if (error?.type === "StripeSignatureVerificationError"
        || error?.name === "StripeSignatureVerificationError") {
      error.code = "STRIPE_WEBHOOK_INVALID_SIGNATURE";
    }
    throw error;
  }
  const eventRef = db.collection("stripeWebhookEvents").doc(event.id);
  const processingToken = crypto.randomUUID();
  const claim = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(eventRef);
    const data = snapshot.exists ? snapshot.data() || {} : {};

    if (data.status === "processed") return "duplicate";

    const leaseUntil = data.processingLeaseUntil?.toMillis?.()
      ?? (data.processingLeaseUntil instanceof Date ? data.processingLeaseUntil.getTime() : 0);

    if (data.status === "processing" && leaseUntil > Date.now()) {
      return "busy";
    }

    const now = Timestamp.now();
    transaction.set(eventRef, {
      type: event.type,
      status: "processing",
      processingToken,
      processingLeaseUntil: new Date(Date.now() + 10 * 60 * 1000),
      receivedAt: data.receivedAt || now,
      updatedAt: now
    }, { merge: true });

    return "claimed";
  });

  if (claim === "duplicate") {
    return { received: true, eventId: event.id, handled: true, duplicate: true };
  }
  if (claim === "busy") {
    const error = new Error("Événement Stripe déjà en cours de traitement ; réessai nécessaire.");
    error.code = "STRIPE_WEBHOOK_BUSY";
    throw error;
  }

  try {
    let result;
    if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") result = await handleCheckoutCompleted(event.data.object);
    else if (event.type === "checkout.session.expired") result = await handleCheckoutExpired(event.data.object);
    else if (event.type === "checkout.session.async_payment_failed") result = await handleCheckoutAsyncPaymentFailed(event.data.object);
    else if (event.type === "payment_intent.payment_failed") result = await handlePaymentFailure(event.data.object);
    else if (event.type === "invoice.paid") result = await handleInvoicePaid(event.data.object);
    else if (event.type === "charge.refunded") {
      const charge = event.data.object;
      let refunds = Array.isArray(charge.refunds?.data) ? charge.refunds.data : [];

      if (!refunds.length) {
        const expanded = await getStripe().charges.retrieve(String(charge.id), {
          expand: ["refunds.data"]
        });
        refunds = Array.isArray(expanded.refunds?.data) ? expanded.refunds.data : [];
      }

      if (!refunds.length) {
        throw new Error("Événement charge.refunded reçu sans détail de remboursement Stripe.");
      }

      result = await reconcileStripeRefunds({
        paymentIntentId: charge.payment_intent,
        fallbackRefunds: refunds
      });
    } else if (event.type === "refund.updated") {
      const refund = event.data.object;
      result = await reconcileStripeRefunds({
        paymentIntentId: refund.payment_intent,
        fallbackRefunds: [refund]
      });
    } else result = { handled: false, eventType: event.type };
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(eventRef);
      if (!snapshot.exists || snapshot.data()?.processingToken !== processingToken) {
        throw new Error("Le verrou de traitement du webhook Stripe a changé.");
      }
      transaction.update(eventRef, {
        status: "processed",
        processedAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
        result: result || null,
        processingToken: null,
        processingLeaseUntil: null
      });
    });
    return { received: true, eventId: event.id, ...(result || {}) };
  } catch (error) {
    try {
      await db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(eventRef);
        if (snapshot.exists && snapshot.data()?.processingToken === processingToken) {
          transaction.update(eventRef, {
            status: "failed",
            failedAt: Timestamp.now(),
            updatedAt: Timestamp.now(),
            error: String(error?.message || error),
            processingToken: null,
            processingLeaseUntil: null
          });
        }
      });
    } catch (markError) {
      console.error("Impossible de mettre à jour l'état du webhook Stripe :", markError);
    }
    throw error;
  }
}

module.exports = { createInvoiceCheckoutSession, createCheckoutSession, enqueueCheckoutRecovery, recoverCheckoutSession, expirePromotionCheckoutSession, createQuoteCheckoutSession, getCheckoutStatus, handleStripeWebhook, sendNewOrderNotificationEmail, retryPendingStripeInvoiceEmails, retryPendingCheckoutSessions };
