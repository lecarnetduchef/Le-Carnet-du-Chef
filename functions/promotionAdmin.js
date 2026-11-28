"use strict";

const crypto = require("crypto");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const {
  validateCampaignDefinition,
  normalizePromotionCode,
} = require("./promotions");

const { validateRequestId } = require("./idempotency");

const db = getFirestore();

function adminError(message, code = "INVALID_PROMOTION") {
  const error = new Error(message);
  error.code = code;
  return error;
}

function generateCode(prefix = "CDC") {
  const suffix = crypto.randomBytes(5).toString("hex").toUpperCase();
  return `${prefix}-${suffix}`;
}

async function createPromotionCampaign(input = {}) {
  const name = String(input.nom || "").trim();
  if (!name || name.length > 100) {
    throw adminError("Le nom de la campagne est obligatoire.");
  }

  const count = Number(input.nombreCodes);
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    throw adminError("Le nombre de codes doit être compris entre 1 et 100.");
  }

  const definition = {
    type: input.type,
    plafondCentimes: input.plafondCentimes,
    montantCentimes: input.montantCentimes,
    pourcentage: input.pourcentage,
  };
  validateCampaignDefinition(definition);

  const prefix = String(input.prefixe || "CDC").trim().toUpperCase();
  if (!/^[A-Z0-9]{2,8}$/.test(prefix)) {
    throw adminError("Le préfixe doit contenir de 2 à 8 caractères alphanumériques.");
  }

  const campaignRef = db.collection("promotionCampaigns").doc();
  const batch = db.batch();
  const now = Timestamp.now();
  const codes = [];

  if (!Number.isSafeInteger(input.utilisationMaxParCode)
      || input.utilisationMaxParCode < 1) {
    throw adminError("Le nombre d'utilisations par code doit être un entier supérieur ou égal à 1.");
  }

  const utilisationMaxCampagne = input.utilisationMaxCampagne === undefined
    ? 50
    : input.utilisationMaxCampagne;

  if (!Number.isSafeInteger(utilisationMaxCampagne)
      || utilisationMaxCampagne < 1
      || utilisationMaxCampagne > 100000) {
    throw adminError("Le plafond global doit être un entier compris entre 1 et 100 000.");
  }

  const commandeMinimumCentimes = input.commandeMinimumCentimes === undefined
    ? 0
    : input.commandeMinimumCentimes;

  if (!Number.isSafeInteger(commandeMinimumCentimes)
      || commandeMinimumCentimes < 0) {
    throw adminError("Le minimum de commande doit être un entier positif ou nul.");
  }

  const campaignData = {
    nom: name,
    type: definition.type,
    plafondCentimes: definition.plafondCentimes ?? null,
    montantCentimes: definition.montantCentimes ?? null,
    pourcentage: definition.pourcentage ?? null,
    nombreCodes: count,
    nombreUtilisations: 0,
    reservations: 0,
    utilisationMax: utilisationMaxCampagne,
    active: true,
    createdAt: now,
    updatedAt: now,
    dateDebut: null,
    dateFin: null,
    utilisationMaxParCode: input.utilisationMaxParCode,
    commandeMinimumCentimes,
  };

  function parseCampaignDate(value, label) {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string"
        || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) {
      throw adminError(`Date ${label} invalide.`);
    }

    const [year, month, day, hour, minute] = value.split(/[T:-]/).map(Number);
    const naive = Date.UTC(year, month - 1, day, hour, minute);
    const check = new Date(naive);

    if (check.getUTCFullYear() !== year
        || check.getUTCMonth() + 1 !== month
        || check.getUTCDate() !== day
        || hour > 23 || minute > 59) {
      throw adminError(`Date ${label} invalide.`);
    }

    const formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Paris",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });

    const matches = [0, 60, 120, 180]
      .map(offset => new Date(naive - offset * 60000))
      .filter(date => {
        const parts = Object.fromEntries(
          formatter.formatToParts(date)
            .filter(part => part.type !== "literal")
            .map(part => [part.type, Number(part.value)])
        );

        return parts.year === year
          && parts.month === month
          && parts.day === day
          && parts.hour === hour
          && parts.minute === minute;
      })
      .sort((a, b) => a.getTime() - b.getTime());

    if (!matches.length) {
      throw adminError(`Date ${label} invalide.`);
    }

    return Timestamp.fromDate(matches[0]);
  }

  campaignData.dateDebut = parseCampaignDate(input.dateDebut, "de début");
  campaignData.dateFin = parseCampaignDate(input.dateFin, "de fin");

  if (campaignData.dateDebut && campaignData.dateFin
      && campaignData.dateFin.toMillis() <= campaignData.dateDebut.toMillis()) {
    throw adminError("La date de fin doit être postérieure à la date de début.");
  }

  batch.create(campaignRef, campaignData);

  for (let i = 0; i < count; i += 1) {
    const code = normalizePromotionCode(generateCode(prefix));
    const codeRef = db.collection("promotionCodes").doc(code);

    batch.create(codeRef, {
      code,
      campaignId: campaignRef.id,
      type: definition.type,
      active: true,
      utilisations: 0,
      reservations: 0,
      utilisationMax: campaignData.utilisationMaxParCode,
      createdAt: now,
    });
    codes.push(code);
  }

  await batch.commit();

  return {
    campaignId: campaignRef.id,
    nombreCodes: codes.length,
    codes,
  };
}


async function previewPromotionCode(rawCode, sousTotalCentimes) {
  const code = normalizePromotionCode(rawCode);

  if (!Number.isSafeInteger(sousTotalCentimes) || sousTotalCentimes < 0) {
    throw adminError("Sous-total de commande invalide.", "INVALID_PROMO_SUBTOTAL");
  }

  const codeSnap = await db.collection("promotionCodes").doc(code).get();
  if (!codeSnap.exists) {
    throw adminError("Code promotionnel inconnu.", "PROMO_NOT_FOUND");
  }

  const codeData = codeSnap.data();
  if (typeof codeData.campaignId !== "string" || !codeData.campaignId) {
    throw adminError("Campagne promotionnelle invalide.", "PROMO_NOT_FOUND");
  }

  const campaignSnap = await db.collection("promotionCampaigns").doc(codeData.campaignId).get();
  if (!campaignSnap.exists) {
    throw adminError("Campagne promotionnelle introuvable.", "PROMO_NOT_FOUND");
  }

  const campaign = campaignSnap.data();
  const now = Date.now();

  if (codeData.active !== true || campaign.active !== true) {
    throw adminError("Ce code promotionnel est désactivé.", "PROMO_INACTIVE");
  }
  if (campaign.dateDebut && campaign.dateDebut.toMillis() > now) {
    throw adminError("Ce code n'est pas encore valable.", "PROMO_NOT_STARTED");
  }
  if (campaign.dateFin && campaign.dateFin.toMillis() <= now) {
    throw adminError("Ce code a expiré.", "PROMO_EXPIRED");
  }
  if (sousTotalCentimes < (campaign.commandeMinimumCentimes || 0)) {
    throw adminError("Le montant minimum de commande n'est pas atteint.", "PROMO_MINIMUM_NOT_REACHED");
  }

  const utilisations = Number(codeData.utilisations || 0);
  const reservations = Number(codeData.reservations || 0);
  const max = Number(codeData.utilisationMax || 1);
  const nombreUtilisations = Number(campaign.nombreUtilisations || 0);
  const reservationsCampagne = Number(campaign.reservations || 0);
  const utilisationMax = campaign.utilisationMax === undefined
    ? 50
    : Number(campaign.utilisationMax);

  if (!Number.isSafeInteger(utilisations) || !Number.isSafeInteger(reservations)
      || !Number.isSafeInteger(max) || utilisations < 0
      || reservations < 0 || max < 1 || utilisations + reservations >= max
      || !Number.isSafeInteger(nombreUtilisations)
      || !Number.isSafeInteger(reservationsCampagne)
      || !Number.isSafeInteger(utilisationMax) || nombreUtilisations < 0
      || reservationsCampagne < 0 || utilisationMax < 1
      || nombreUtilisations + reservationsCampagne >= utilisationMax) {
    throw adminError("La limite d'utilisation de ce code ou de cette campagne est atteinte.", "PROMO_LIMIT_REACHED");
  }

  const { calculatePromotionDiscount } = require("./promotions");
  return {
    code,
    campaignId: codeData.campaignId,
    type: campaign.type,
    ...calculatePromotionDiscount(campaign, sousTotalCentimes),
  };
}

async function validatePromotionCode(rawCode, sousTotalCentimes, requestId) {
  const code = normalizePromotionCode(rawCode);
  const validRequestId = validateRequestId(requestId);

  if (!Number.isSafeInteger(sousTotalCentimes) || sousTotalCentimes < 0) {
    throw adminError("Sous-total de commande invalide.", "INVALID_PROMO_SUBTOTAL");
  }

  const codeRef = db.collection("promotionCodes").doc(code);
  const reservationRef = db.collection("promotionReservations").doc(validRequestId);

  return db.runTransaction(async (transaction) => {
    const codeSnap = await transaction.get(codeRef);

    if (!codeSnap.exists) {
      throw adminError("Code promotionnel inconnu.", "PROMO_NOT_FOUND");
    }

    const codeData = codeSnap.data();

    if (typeof codeData.campaignId !== "string" || !codeData.campaignId) {
      throw adminError("Campagne promotionnelle invalide.", "PROMO_NOT_FOUND");
    }

    const campaignRef = db.collection("promotionCampaigns").doc(codeData.campaignId);
    const campaignSnap = await transaction.get(campaignRef);
    const reservationSnap = await transaction.get(reservationRef);

    if (!campaignSnap.exists) {
      throw adminError("Campagne promotionnelle introuvable.", "PROMO_NOT_FOUND");
    }

    const campaign = campaignSnap.data();
    const now = Date.now();

    // La date de fin invalide toujours le code, même pour une réservation existante.
    if (campaign.dateFin && campaign.dateFin.toMillis() <= now) {
      throw adminError("Ce code a expiré.", "PROMO_EXPIRED");
    }

    let expiresAtMillis = null;

    if (sousTotalCentimes < (campaign.commandeMinimumCentimes || 0)) {
      throw adminError("Le montant minimum de commande n'est pas atteint.", "PROMO_MINIMUM_NOT_REACHED");
    }

    if (reservationSnap.exists) {
      const existing = reservationSnap.data();

      if (existing.code !== code || existing.campaignId !== codeData.campaignId
          || (existing.requestId && existing.requestId !== validRequestId)) {
        throw adminError("Cette tentative possède déjà une autre réservation promotionnelle.", "PROMO_RESERVATION_CONFLICT");
      }

      if (existing.status !== "reserved") {
        throw adminError("La réservation de ce code n'est plus active.", "PROMO_RESERVATION_NOT_ACTIVE");
      }

      if (existing.expiresAt && typeof existing.expiresAt.toMillis === "function") {
        expiresAtMillis = existing.expiresAt.toMillis();
        if (expiresAtMillis <= now) {
          throw adminError("Le délai de réservation de ce code est expiré. Vérifiez à nouveau le code.", "PROMO_RESERVATION_EXPIRED");
        }
      }
    } else {
      if (codeData.active !== true || campaign.active !== true) {
        throw adminError("Ce code promotionnel est désactivé.", "PROMO_INACTIVE");
      }

      if (campaign.dateDebut && campaign.dateDebut.toMillis() > now) {
        throw adminError("Ce code n'est pas encore valable.", "PROMO_NOT_STARTED");
      }

      if (campaign.dateFin && campaign.dateFin.toMillis() <= now) {
        throw adminError("Ce code a expiré.", "PROMO_EXPIRED");
      }

      const utilisations = Number(codeData.utilisations || 0);
      const reservations = Number(codeData.reservations || 0);
      const max = Number(codeData.utilisationMax || 1);

      const nombreUtilisations = Number(campaign.nombreUtilisations || 0);
      const reservationsCampagne = Number(campaign.reservations || 0);
      const utilisationMax = campaign.utilisationMax === undefined
        ? 50
        : Number(campaign.utilisationMax);

      if (!Number.isSafeInteger(nombreUtilisations)
          || !Number.isSafeInteger(reservationsCampagne)
          || !Number.isSafeInteger(utilisationMax)
          || nombreUtilisations < 0
          || reservationsCampagne < 0
          || utilisationMax < 1) {
        throw adminError("Compteurs de campagne promotionnelle incohérents.", "PROMO_COUNTERS_INVALID");
      }

      if (nombreUtilisations + reservationsCampagne >= utilisationMax) {
        throw adminError("Cette campagne a atteint sa limite globale d'utilisation.", "PROMO_LIMIT_REACHED");
      }


      if (!Number.isSafeInteger(utilisations) || !Number.isSafeInteger(reservations)
          || !Number.isSafeInteger(max) || utilisations < 0
          || reservations < 0 || max < 1 || utilisations + reservations >= max) {
        throw adminError("Ce code a atteint sa limite d'utilisation.", "PROMO_LIMIT_REACHED");
      }

      const nowTimestamp = Timestamp.now();
      const expiresAt = Timestamp.fromMillis(now + 5 * 60 * 1000);
      expiresAtMillis = expiresAt.toMillis();

      transaction.create(reservationRef, {
        requestId: validRequestId,
        code,
        campaignId: codeData.campaignId,
        status: "reserved",
        phase: "preview",
        createdAt: nowTimestamp,
        expiresAt,
        updatedAt: nowTimestamp,
      });

      transaction.update(codeRef, {
        reservations: reservations + 1,
        updatedAt: nowTimestamp,
      });

      transaction.update(campaignRef, {
        reservations: reservationsCampagne + 1,
        updatedAt: nowTimestamp,
      });
    }

    const { calculatePromotionDiscount } = require("./promotions");
    const discount = calculatePromotionDiscount(campaign, sousTotalCentimes);

    return {
      code,
      campaignId: codeData.campaignId,
      type: campaign.type,
      reductionCentimes: discount.reductionCentimes,
      requestId: validRequestId,
      expiresAt: expiresAtMillis,
    };
  });
}

async function releasePreviewReservationAfterEnqueueFailure({ requestId, code, expiresAt }) {
  const validRequestId = validateRequestId(requestId);
  const reservationRef = db.collection("promotionReservations").doc(validRequestId);

  return db.runTransaction(async (transaction) => {
    const reservationSnap = await transaction.get(reservationRef);
    if (!reservationSnap.exists) return { released: false, reason: "reservation_not_found" };

    const reservation = reservationSnap.data();
    const currentExpiry = reservation.expiresAt?.toMillis?.();

    if (
      reservation.requestId !== validRequestId ||
      reservation.code !== code ||
      reservation.status !== "reserved" ||
      reservation.phase !== "preview" ||
      currentExpiry !== Number(expiresAt)
    ) {
      return { released: false, reason: "reservation_changed" };
    }

    const attemptRef = db.collection("paymentAttempts").doc(validRequestId);
    const attemptSnap = await transaction.get(attemptRef);
    if (attemptSnap.exists) {
      return { released: false, reason: "payment_attempt_exists" };
    }

    const codeRef = db.collection("promotionCodes").doc(reservation.code);
    const campaignRef = db.collection("promotionCampaigns").doc(reservation.campaignId);
    const codeSnap = await transaction.get(codeRef);
    const campaignSnap = await transaction.get(campaignRef);

    if (!codeSnap.exists || !campaignSnap.exists) {
      throw adminError("Code ou campagne introuvable lors de l'annulation.", "PROMO_NOT_FOUND");
    }

    const codeReservations = Number(codeSnap.data().reservations || 0);
    const campaignReservations = Number(campaignSnap.data().reservations || 0);

    if (!Number.isSafeInteger(codeReservations) || codeReservations < 1 ||
        !Number.isSafeInteger(campaignReservations) || campaignReservations < 1) {
      throw adminError("Compteurs de réservations incohérents.", "PROMO_COUNTERS_INVALID");
    }

    const now = Timestamp.now();
    transaction.update(codeRef, { reservations: codeReservations - 1, updatedAt: now });
    transaction.update(campaignRef, { reservations: campaignReservations - 1, updatedAt: now });
    transaction.update(reservationRef, {
      status: "released",
      releasedAt: now,
      releaseReason: "preview_task_enqueue_failed",
      updatedAt: now
    });

    return { released: true, requestId: validRequestId };
  });
}

async function handleExpiredCheckoutReservation({ requestId, stripeCheckoutSessionId }) {
  const validRequestId = validateRequestId(requestId);

  if (typeof stripeCheckoutSessionId !== "string" || !stripeCheckoutSessionId.trim()) {
    throw adminError("Identifiant de session Stripe invalide.", "STRIPE_SESSION_INVALID");
  }

  const attemptRef = db.collection("paymentAttempts").doc(validRequestId);
  const reservationRef = db.collection("promotionReservations").doc(validRequestId);

  return db.runTransaction(async (transaction) => {
    const attemptSnap = await transaction.get(attemptRef);
    if (!attemptSnap.exists) return { handled: false, reason: "attempt_not_found" };

    const attempt = attemptSnap.data();

    if (["paid", "free", "refunded", "expired"].includes(attempt.status)) {
      return { handled: false, reason: "terminal_status" };
    }

    if (!["awaiting_payment", "failed"].includes(attempt.status)) {
      return { handled: false, reason: "status_not_eligible" };
    }

    if (attempt.stripeCheckoutSessionId !== stripeCheckoutSessionId) {
      return { handled: false, reason: "session_mismatch" };
    }

    const reservationSnap = await transaction.get(reservationRef);
    let released = false;

    if (reservationSnap.exists) {
      const reservation = reservationSnap.data();

      if (reservation.status === "reserved") {
        const codeRef = db.collection("promotionCodes").doc(reservation.code);
        const codeSnap = await transaction.get(codeRef);

        if (!codeSnap.exists) {
          throw adminError("Code promotionnel introuvable lors de l'expiration.", "PROMO_NOT_FOUND");
        }

        if (typeof reservation.campaignId !== "string" || !reservation.campaignId.trim()) {
          throw adminError("Campagne promotionnelle invalide lors de l'expiration.", "PROMO_NOT_FOUND");
        }
        const campaignRef = db.collection("promotionCampaigns").doc(reservation.campaignId);
        const campaignSnap = await transaction.get(campaignRef);
        if (!campaignSnap.exists) {
          throw adminError("Campagne promotionnelle introuvable lors de l'expiration.", "PROMO_NOT_FOUND");
        }
        const reservationsCampagne = Number(campaignSnap.data().reservations || 0);
        if (!Number.isSafeInteger(reservationsCampagne) || reservationsCampagne < 1) {
          throw adminError("Compteur de réservations de campagne incohérent.", "PROMO_COUNTERS_INVALID");
        }
        const reservations = Number(codeSnap.data().reservations || 0);
        if (!Number.isSafeInteger(reservations) || reservations < 1) {
          throw adminError("Compteur de réservations promotionnelles incohérent.", "PROMO_COUNTERS_INVALID");
        }

        const now = Timestamp.now();
        transaction.update(campaignRef, {
          reservations: reservationsCampagne - 1,
          updatedAt: now,
        });

        transaction.update(codeRef, {
          reservations: reservations - 1,
          updatedAt: now,
        });
        transaction.update(reservationRef, {
          status: "released",
          releasedAt: now,
          updatedAt: now,
        });
        released = true;
      } else if (reservation.status === "consumed") {
        return { handled: false, reason: "reservation_consumed" };
      }
    }

    const now = Timestamp.now();
    transaction.update(attemptRef, {
      status: "expired",
      expiredAt: now,
      stripeCheckoutSessionId,
      updatedAt: now,
    });

    return { handled: true, requestId: validRequestId, released };
  });
}

async function releaseExpiredPromotionReservation({ requestId, expiresAt }) {
  const validRequestId = validateRequestId(requestId);
  const reservationRef = db.collection("promotionReservations").doc(validRequestId);
  const attemptRef = db.collection("paymentAttempts").doc(validRequestId);

  return db.runTransaction(async (transaction) => {
    const reservationSnap = await transaction.get(reservationRef);
    if (!reservationSnap.exists) return { released: false, reason: "reservation_not_found" };

    const reservation = reservationSnap.data();
    if (reservation.status !== "reserved" || reservation.phase !== "preview") {
      return { released: false, reason: "reservation_not_in_preview" };
    }

    const currentExpiry = reservation.expiresAt?.toMillis?.();
    if (!currentExpiry || currentExpiry !== Number(expiresAt) || currentExpiry > Date.now()) {
      return { released: false, reason: "not_expired_or_expiry_changed" };
    }

    // Une commande déjà engagée ne doit jamais perdre sa réservation de prévisualisation.
    const attemptSnap = await transaction.get(attemptRef);
    if (attemptSnap.exists) {
      return { released: false, reason: "payment_attempt_exists" };
    }

    const codeRef = db.collection("promotionCodes").doc(reservation.code);
    const campaignRef = db.collection("promotionCampaigns").doc(reservation.campaignId);
    const codeSnap = await transaction.get(codeRef);
    const campaignSnap = await transaction.get(campaignRef);

    if (!codeSnap.exists || !campaignSnap.exists) {
      throw adminError("Code ou campagne introuvable lors de l'expiration.", "PROMO_NOT_FOUND");
    }

    const codeReservations = Number(codeSnap.data().reservations || 0);
    const campaignReservations = Number(campaignSnap.data().reservations || 0);
    if (!Number.isSafeInteger(codeReservations) || codeReservations < 1 ||
        !Number.isSafeInteger(campaignReservations) || campaignReservations < 1) {
      throw adminError("Compteurs de réservations incohérents.", "PROMO_COUNTERS_INVALID");
    }

    const now = Timestamp.now();
    transaction.update(codeRef, {
      reservations: codeReservations - 1,
      updatedAt: now,
    });
    transaction.update(campaignRef, {
      reservations: campaignReservations - 1,
      updatedAt: now,
    });
    transaction.update(reservationRef, {
      status: "released",
      releasedAt: now,
      updatedAt: now,
    });

    return { released: true, requestId: validRequestId };
  });
}

async function releasePromotionReservation(requestId) {
  const validRequestId = validateRequestId(requestId);
  const reservationRef = db.collection("promotionReservations").doc(validRequestId);
  const attemptRef = db.collection("paymentAttempts").doc(validRequestId);

  return db.runTransaction(async (transaction) => {
    const reservationSnap = await transaction.get(reservationRef);
    if (!reservationSnap.exists) return { released: false };

    const reservation = reservationSnap.data();
    if (reservation.status !== "reserved") return { released: false };

    const attemptSnap = await transaction.get(attemptRef);
    if (!attemptSnap.exists) return { released: false };

    const attempt = attemptSnap.data();
    if (attempt.status !== "creating" || attempt.commandeId || attempt.orderData) {
      return { released: false };
    }

    const codeRef = db.collection("promotionCodes").doc(reservation.code);
    const codeSnap = await transaction.get(codeRef);
    if (!codeSnap.exists) {
      throw adminError("Code promotionnel introuvable lors de la libération.", "PROMO_NOT_FOUND");
    }

    if (typeof reservation.campaignId !== "string" || !reservation.campaignId.trim()) {
      throw adminError("Campagne promotionnelle invalide lors de la libération.", "PROMO_NOT_FOUND");
    }
    const campaignRef = db.collection("promotionCampaigns").doc(reservation.campaignId);
    const campaignSnap = await transaction.get(campaignRef);
    if (!campaignSnap.exists) {
      throw adminError("Campagne promotionnelle introuvable lors de la libération.", "PROMO_NOT_FOUND");
    }
    const reservationsCampagne = Number(campaignSnap.data().reservations || 0);
    if (!Number.isSafeInteger(reservationsCampagne) || reservationsCampagne < 1) {
      throw adminError("Compteur de réservations de campagne incohérent.", "PROMO_COUNTERS_INVALID");
    }
    const reservations = Number(codeSnap.data().reservations || 0);
    if (!Number.isSafeInteger(reservations) || reservations < 1) {
      throw adminError("Compteur de réservations promotionnelles incohérent.", "PROMO_COUNTERS_INVALID");
    }

    const now = Timestamp.now();
    transaction.update(campaignRef, {
      reservations: reservationsCampagne - 1,
      updatedAt: now,
    });
    transaction.update(codeRef, {
      reservations: reservations - 1,
      updatedAt: now,
    });
    transaction.update(reservationRef, {
      status: "released",
      releasedAt: now,
      updatedAt: now,
    });

    return { released: true };
  });
}

async function listPromotionCampaigns() {
  const snapshot = await db.collection("promotionCampaigns")
    .orderBy("createdAt", "desc")
    .limit(200)
    .get();

  return snapshot.docs.map((doc) => ({
    id: doc.id,
    ...doc.data(),
  }));
}

async function setPromotionCampaignStatus(campaignId, active) {
  if (typeof campaignId !== "string" || !campaignId.trim()
      || typeof active !== "boolean") {
    throw adminError("Paramètres de campagne invalides.");
  }

  const ref = db.collection("promotionCampaigns").doc(campaignId);
  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) {
      throw adminError("Campagne introuvable.", "PROMOTION_NOT_FOUND");
    }
    transaction.update(ref, { active, updatedAt: Timestamp.now() });
  });

  return { ok: true };
}


async function listPromotionCodes(campaignId) {
  if (typeof campaignId !== "string" || !campaignId.trim()) {
    throw adminError("Identifiant de campagne invalide.", "INVALID_CAMPAIGN_ID");
  }

  const id = campaignId.trim();
  const campaignSnapshot = await db.collection("promotionCampaigns").doc(id).get();

  if (!campaignSnapshot.exists) {
    throw adminError("Campagne promotionnelle introuvable.", "PROMOTION_NOT_FOUND");
  }

  const snapshot = await db.collection("promotionCodes")
    .where("campaignId", "==", id)
    .get();

  return {
    campaignId: id,
    codes: snapshot.docs.map((doc) => {
      const data = doc.data();
      return {
        code: data.code || doc.id,
        active: data.active === true,
        utilisations: Number.isSafeInteger(data.utilisations) ? data.utilisations : 0,
        reservations: Number.isSafeInteger(data.reservations) ? data.reservations : 0,
        utilisationMax: Number.isSafeInteger(data.utilisationMax) ? data.utilisationMax : 1,
      };
    }),
  };
}

async function deletePromotionCampaign(campaignId) {
  if (typeof campaignId !== "string" || !campaignId.trim()) {
    throw adminError("Identifiant de campagne invalide.", "INVALID_CAMPAIGN_ID");
  }

  const id = campaignId.trim();
  const campaignRef = db.collection("promotionCampaigns").doc(id);
  const codesQuery = db.collection("promotionCodes").where("campaignId", "==", id);
  const reservationsQuery = db.collection("promotionReservations")
    .where("campaignId", "==", id);

  return db.runTransaction(async (transaction) => {
    const [campaignSnapshot, codesSnapshot, reservationsSnapshot] = await Promise.all([
      transaction.get(campaignRef),
      transaction.get(codesQuery),
      transaction.get(reservationsQuery),
    ]);

    if (!campaignSnapshot.exists) {
      throw adminError("Campagne promotionnelle introuvable.", "PROMOTION_NOT_FOUND");
    }

    const campaign = campaignSnapshot.data();

    if (campaign.active !== false) {
      throw adminError("Désactivez la campagne avant de la supprimer.", "PROMOTION_MUST_BE_INACTIVE");
    }

    const readCounter = (data, field) => {
      const value = data[field] === undefined ? 0 : data[field];
      if (!Number.isSafeInteger(value) || value < 0) {
        throw adminError("Compteurs promotionnels incohérents.", "PROMOTION_COUNTERS_INVALID");
      }
      return value;
    };

    if (
      readCounter(campaign, "nombreUtilisations") !== 0 ||
      readCounter(campaign, "reservations") !== 0
    ) {
      throw adminError(
        "Cette campagne possède déjà une utilisation ou une réservation.",
        "PROMOTION_CAMPAIGN_IN_USE"
      );
    }

    const expectedCodes = readCounter(campaign, "nombreCodes");
    if (codesSnapshot.size !== expectedCodes || expectedCodes < 1) {
      throw adminError(
        "Les codes associés à cette campagne sont incomplets ou incohérents.",
        "PROMOTION_CODES_INCONSISTENT"
      );
    }

    for (const codeDoc of codesSnapshot.docs) {
      const code = codeDoc.data();

      if (
        code.campaignId !== id ||
        readCounter(code, "utilisations") !== 0 ||
        readCounter(code, "reservations") !== 0
      ) {
        throw adminError(
          "Au moins un code a été utilisé ou réservé. Suppression refusée.",
          "PROMOTION_CODE_IN_USE"
        );
      }
    }

    for (const reservationDoc of reservationsSnapshot.docs) {
      const reservation = reservationDoc.data();

      if (reservation.status !== "released") {
        throw adminError(
          "Une réservation promotionnelle est active ou a déjà été consommée. Suppression refusée.",
          "PROMOTION_RESERVATION_HISTORY"
        );
      }
    }

    for (const codeDoc of codesSnapshot.docs) {
      transaction.delete(codeDoc.ref);
    }
    transaction.delete(campaignRef);

    return {
      campaignId: id,
      deletedCodes: codesSnapshot.size,
      deleted: true,
    };
  });
}

module.exports = {
  createPromotionCampaign,
  validatePromotionCode,
  listPromotionCampaigns,
  listPromotionCodes,
  setPromotionCampaignStatus,
  deletePromotionCampaign,
  previewPromotionCode,
  releasePromotionReservation,
  releaseExpiredPromotionReservation,
  releasePreviewReservationAfterEnqueueFailure,
  handleExpiredCheckoutReservation,
};
