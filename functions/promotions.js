"use strict";

const PROMOTION_TYPES = Object.freeze({
  FREE_CAPPED: "free_capped",
  FREE_UNCAPPED: "free_uncapped",
  FIXED: "fixed",
  PERCENTAGE: "percentage",
});

class PromotionError extends Error {
  constructor(message, code = "INVALID_PROMOTION") {
    super(message);
    this.name = "PromotionError";
    this.code = code;
  }
}

function fail(message, code) {
  throw new PromotionError(message, code);
}

function normalizePromotionCode(value) {
  if (typeof value !== "string") {
    fail("Code promotionnel invalide.", "INVALID_PROMO_CODE");
  }

  const code = value.trim().toUpperCase();

  if (!/^[A-Z0-9][A-Z0-9_-]{2,39}$/.test(code)) {
    fail("Le code promotionnel doit contenir entre 3 et 40 caractères alphanumériques.", "INVALID_PROMO_CODE");
  }

  return code;
}

function validateCampaignDefinition(campaign) {
  if (!campaign || typeof campaign !== "object") {
    fail("Campagne promotionnelle invalide.");
  }

  const type = campaign.type;

  if (!Object.values(PROMOTION_TYPES).includes(type)) {
    fail("Type de récompense inconnu.", "INVALID_PROMO_TYPE");
  }

  if (type === PROMOTION_TYPES.FREE_CAPPED) {
    if (!Number.isSafeInteger(campaign.plafondCentimes) || campaign.plafondCentimes <= 0) {
      fail("Le plafond de la commande offerte doit être un montant positif.", "INVALID_PROMO_AMOUNT");
    }
  }

  if (type === PROMOTION_TYPES.FIXED) {
    if (!Number.isSafeInteger(campaign.montantCentimes) || campaign.montantCentimes <= 0) {
      fail("Le montant de la remise doit être positif.", "INVALID_PROMO_AMOUNT");
    }
  }

  if (type === PROMOTION_TYPES.PERCENTAGE) {
    if (!Number.isInteger(campaign.pourcentage) || campaign.pourcentage < 1 || campaign.pourcentage > 100) {
      fail("Le pourcentage doit être compris entre 1 et 100.", "INVALID_PROMO_PERCENTAGE");
    }

    if (campaign.plafondCentimes !== undefined && campaign.plafondCentimes !== null
        && (!Number.isSafeInteger(campaign.plafondCentimes) || campaign.plafondCentimes <= 0)) {
      fail("Le plafond de remise doit être un montant positif en centimes.", "INVALID_PROMO_AMOUNT");
    }
  }

  return campaign;
}

function calculatePromotionDiscount(campaign, sousTotalCentimes) {
  validateCampaignDefinition(campaign);

  if (!Number.isSafeInteger(sousTotalCentimes) || sousTotalCentimes < 0) {
    fail("Sous-total de commande invalide.", "INVALID_PROMO_SUBTOTAL");
  }

  let reductionCentimes = 0;

  switch (campaign.type) {
    case PROMOTION_TYPES.FREE_CAPPED:
      reductionCentimes = Math.min(sousTotalCentimes, campaign.plafondCentimes);
      break;

    case PROMOTION_TYPES.FREE_UNCAPPED:
      reductionCentimes = sousTotalCentimes;
      break;

    case PROMOTION_TYPES.FIXED:
      reductionCentimes = Math.min(sousTotalCentimes, campaign.montantCentimes);
      break;

    case PROMOTION_TYPES.PERCENTAGE:
      reductionCentimes = Math.min(
        sousTotalCentimes,
        Math.round(sousTotalCentimes * campaign.pourcentage / 100)
      );

      if (Number.isSafeInteger(campaign.plafondCentimes) && campaign.plafondCentimes >= 0) {
        reductionCentimes = Math.min(reductionCentimes, campaign.plafondCentimes);
      }
      break;

    default:
      fail("Type de récompense inconnu.", "INVALID_PROMO_TYPE");
  }

  return {
    sousTotalAvantRemiseCentimes: sousTotalCentimes,
    reductionCentimes,
    sousTotalApresRemiseCentimes: sousTotalCentimes - reductionCentimes,
  };
}

module.exports = {
  PROMOTION_TYPES,
  PromotionError,
  normalizePromotionCode,
  validateCampaignDefinition,
  calculatePromotionDiscount,
};
