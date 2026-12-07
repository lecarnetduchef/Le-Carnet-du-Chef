const {
  validateRequestId,
  buildRequestFingerprint,
  getOrCreatePaymentAttempt,
  getPaymentAttempt,
  IdempotencyError,
} = require("./idempotency");
const { getFormules, getProduits, getDessertsConfigurables, getCommandesConfig } = require("./catalog");
const { validateCartIntent, validateScheduleIntent, ValidationError } = require("./validation");
const { calculateValidatedOrder, PricingError } = require("./pricing");
const { getDeliveryDistance } = require("./delivery");
const { createPendingPaymentAttempt, reserveOrderStock, finalizeFreeOrder, OrderCreationError } = require("./order");
const { createCheckoutSession, enqueueCheckoutRecovery, sendNewOrderNotificationEmail } = require("./stripe");
const { validatePromotionCode, releasePromotionReservation } = require("./promotionAdmin");
const { getFirestore } = require("firebase-admin/firestore");
const db = getFirestore();

class CreatePaymentError extends Error {
  constructor(message, code = "CREATE_PAYMENT_FAILED") {
    super(message);
    this.name = "CreatePaymentError";
    this.code = code;
  }
}

function bodyFromRequest(request) {
  if (request && typeof request === "object" && request.body && typeof request.body === "object") return request.body;
  return request && typeof request === "object" ? request : {};
}

function safeBusinessError(error, stage) {
  if (error instanceof ValidationError || error instanceof IdempotencyError || error instanceof PricingError || error instanceof OrderCreationError) {
    return new CreatePaymentError("La demande ne peut pas être traitée.", error.code);
  }
  if (stage === "delivery") return new CreatePaymentError("Les informations de livraison ne peuvent pas être validées.", "DELIVERY_ERROR");
  if (stage === "stripe") {
    console.error("Erreur Stripe pendant la création du paiement :", error);
    return new CreatePaymentError("Le paiement ne peut pas être préparé pour le moment.", "PAYMENT_PROVIDER_ERROR");
  }
  return new CreatePaymentError("Une erreur interne est survenue.", "INTERNAL_ERROR");
}

async function createPayment(request) {
  let stage = "request";
  let requestId = null;
  let promotionReservationRequested = false;
  try {
    const input = bodyFromRequest(request);
    stage = "requestId";
    requestId = validateRequestId(input.requestId);
    stage = "idempotency";
    const requestFingerprint = buildRequestFingerprint(input);
    const attempt = await getOrCreatePaymentAttempt(requestId, requestFingerprint);

    if (attempt.status === "free" && attempt.commandeId) {
      stage = "freeOrderRetry";
      const orderSnapshot = await db.collection("commandes").doc(String(attempt.commandeId)).get();

      if (!orderSnapshot.exists) {
        throw new CreatePaymentError("La commande offerte est introuvable.", "FREE_ORDER_NOT_FOUND");
      }

      const existingOrder = orderSnapshot.data();

      if (
        existingOrder.requestId !== requestId ||
        existingOrder.statut !== "nouvelle" ||
        existingOrder.paiement?.statut !== "offert" ||
        existingOrder.montants?.totalCentimes !== 0
      ) {
        throw new CreatePaymentError("La commande offerte ne peut pas être vérifiée.", "FREE_ORDER_INVALID");
      }

      await sendNewOrderNotificationEmail({
        commandeId: String(attempt.commandeId),
        numeroCommande: String(attempt.numeroCommande || existingOrder.numeroCommande || ""),
      });
      return {
        ok: true,
        requestId,
        commandeId: String(attempt.commandeId),
        numeroCommande: String(attempt.numeroCommande || existingOrder.numeroCommande || ""),
        totalCentimes: 0,
        devise: existingOrder.montants.devise,
        checkoutUrl: null,
        stripeCheckoutSessionId: null,
        paiementOffert: true,
        idempotent: true,
      };
    }

    stage = "cart";
    const validatedCart = await validateCartIntent({ lignes: input.lignes }, { getFormules, getProduits, getDessertsConfigurables });
    stage = "schedule";
    const config = await getCommandesConfig();
    const offerTypes = [...new Set(
      validatedCart.lignes
        .map(line => line.type)
        .filter(Boolean)
    )];

    const scheduleLines = validatedCart.lignes.map(line => ({
      type: String(line.type || "formule").toLowerCase(),
      nom: String(line.formuleNom || line.produitNom || "Offre")
    }));

    const schedule = validateScheduleIntent(
      {
        modeReception: input.modeReception,
        creneau: input.creneau,
        date: input.date,
        offerTypes,
        lignes: scheduleLines
      },
      config
    );

    let distanceKm = null;
    if (schedule.modeReception === "livraison") {
      stage = "delivery";
      const delivery = await getDeliveryDistance({ adresse: input.adresse, codePostal: input.codePostal, ville: input.ville });
      distanceKm = delivery.distanceKm;
    }
    stage = "promotion";
    let promotion = null;
    const codePromotionnel = String(input.codePromotionnel || "").trim();

    if (codePromotionnel) {
      const sousTotal = calculateValidatedOrder(validatedCart, {
        modeReception: schedule.modeReception,
        distanceKm
      }).sousTotalCentimes;

      promotionReservationRequested = true;
      promotion = await validatePromotionCode(codePromotionnel, sousTotal, requestId);
    }

    stage = "pricing";
    const pricing = calculateValidatedOrder(validatedCart, {
      modeReception: schedule.modeReception,
      distanceKm,
      promotion
    });
    stage = "paymentAttempt";
    const paymentAttempt = await createPendingPaymentAttempt({
      requestId,
      pricing,
      client: input.client,
      modeReception: schedule.modeReception,
      dateCommande: schedule.date,
      creneau: schedule.creneau,
      adresse: input.adresse,
      codePostal: input.codePostal,
      ville: input.ville,
      precisions: input.precisions,
      allergies: input.allergies,
    });

    if (paymentAttempt.montants.totalCentimes === 0) {
      stage = "freeOrder";
      const finalized = await finalizeFreeOrder({ requestId });
      await sendNewOrderNotificationEmail({
        commandeId: finalized.commandeId,
        numeroCommande: finalized.numeroCommande
      });

      return {
        ok: true,
        requestId,
        commandeId: String(finalized.commandeId),
        numeroCommande: String(finalized.numeroCommande),
        totalCentimes: 0,
        devise: paymentAttempt.montants.devise,
        checkoutUrl: null,
        stripeCheckoutSessionId: null,
        paiementOffert: true,
        idempotent: attempt.existing === true || paymentAttempt.idempotent === true || finalized.idempotent === true,
      };
    }

    stage = "stockReservation";
    await reserveOrderStock({ requestId });
    try {
      await enqueueCheckoutRecovery({ requestId });
    } catch (recoveryError) {
      console.error("Programmation de la reprise Checkout impossible ; tentative immédiate :", {
        requestId,
        message: recoveryError?.message,
        code: recoveryError?.code
      });
    }

    stage = "stripe";
    const checkout = await createCheckoutSession({ requestId, paymentAttempt });
    return {
      ok: true,
      requestId,
      commandeId: String(paymentAttempt.commandeId),
      numeroCommande: String(paymentAttempt.numeroCommande),
      totalCentimes: paymentAttempt.montants.totalCentimes,
      devise: paymentAttempt.montants.devise,
      checkoutUrl: checkout.checkoutUrl,
      stripeCheckoutSessionId: checkout.stripeCheckoutSessionId,
      idempotent: attempt.existing === true || paymentAttempt.idempotent === true || checkout.alreadyCreated === true,
    };
  } catch (error) {
    if (
      promotionReservationRequested &&
      requestId &&
      ["promotion", "pricing", "paymentAttempt", "stockReservation"].includes(stage)
    ) {
      try {
        await releasePromotionReservation(requestId);
      } catch (releaseError) {
        console.error("Erreur lors de la libération de la réservation promotionnelle :", {
          requestId,
          message: releaseError?.message,
          code: releaseError?.code,
        });
      }
    }

    if (error instanceof CreatePaymentError) throw error;
    console.error("Erreur createPayment :", {
      stage,
      name: error?.name,
      message: error?.message,
      code: error?.code,
      stack: error?.stack,
    });
    throw safeBusinessError(error, stage);
  }
}

module.exports = { CreatePaymentError, createPayment };
