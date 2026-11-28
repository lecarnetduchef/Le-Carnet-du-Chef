import { getCart } from "./panier.js";

const PREVIEW_URL = ["https:", "", "europe-west9-carnet-du-chef.cloudfunctions.net", "previewPromotionCode"].join(String.fromCharCode(47));
const STORAGE_KEY = "cdc-code-promo-v1";
const PREVIEW_STORAGE_KEY = "cdc-promo-preview-v1";
const input = document.querySelector("#cart-promotion-code");
const button = document.querySelector("#cart-promotion-verify");
const feedback = document.querySelector("#cart-promotion-feedback");
const result = document.querySelector("#cart-promotion-result");
const discountOutput = document.querySelector("#cart-promotion-discount");
const totalOutput = document.querySelector("#cart-promotion-total");
const countdownOutput = document.querySelector("#cart-promotion-countdown");
let countdownTimer = null;
const euro = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });

function cartLinesForServer(cart) {
  return cart.lines.map((line) => {
    const type = String(line.type || "formule").toLowerCase();
    if (["petit-dejeuner", "brunch", "box", "fromages"].includes(type)) {
      return {
        type,
        formuleId: String(line.formuleId || ""),
        formatId: String(line.formatId || ""),
        quantite: Number(line.quantite),
        composants: (line.composants || []).map((component) => ({
          produitId: String(component.produitId || ""),
          produitNom: String(component.produitNom || component.elementNom || ""),
          quantiteParFormat: Number(component.quantiteParFormat)
        }))
      };
    }
    return {
      type: String(line.type || "formule"),
      formuleId: String(line.formuleId || ""),
      produitId: String(line.produitId || ""),
      categorie: String(line.categorie || ""),
      quantite: Number(line.quantite),
      composants: (line.composants || []).map((component) => ({
        produitId: String(component.produitId || ""),
        categorie: String(component.categorie || "")
      }))
    };
  });
}


function generateRequestId() {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID().replace(/-/g, "");
  const bytes = new Uint8Array(32);
  window.crypto?.getRandomValues?.(bytes);
  if (bytes.some((byte) => byte !== 0)) {
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
}

function stopCountdown() {
  if (countdownTimer) window.clearInterval(countdownTimer);
  countdownTimer = null;
}

function expireLocalPreview(message) {
  stopCountdown();
  localStorage.removeItem(STORAGE_KEY);
  localStorage.removeItem(PREVIEW_STORAGE_KEY);
  result.hidden = true;
  feedback.textContent = message;
  feedback.className = "notice warning";
}

function renderStoredPreview(preview, message = "Code promotionnel valide.") {
  stopCountdown();
  if (!preview || !Number.isFinite(Number(preview.expiresAt)) || !preview.requestId) {
    expireLocalPreview("La réservation du code promotionnel est invalide. Vérifiez à nouveau votre code.");
    return;
  }

  const updateCountdown = () => {
    const remaining = Number(preview.expiresAt) - Date.now();
    if (remaining <= 0) {
      expireLocalPreview("Votre réservation promotionnelle a expiré. Vérifiez à nouveau votre code pour en réserver un nouveau.");
      return;
    }
    const seconds = Math.ceil(remaining / 1000);
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    countdownOutput.textContent = `Votre code est réservé pendant encore ${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}.`;
  };

  discountOutput.textContent = euro.format(Number(preview.reductionCentimes || 0) / 100);
  totalOutput.textContent = euro.format(Number(preview.sousTotalApresRemiseCentimes || 0) / 100);
  feedback.textContent = message;
  feedback.className = "notice success";
  result.hidden = false;
  updateCountdown();
  if (Number(preview.expiresAt) > Date.now()) {
    countdownTimer = window.setInterval(updateCountdown, 1000);
  }
}

function resetPreview(message = "") {
  stopCountdown();
  localStorage.removeItem(STORAGE_KEY);
  localStorage.removeItem(PREVIEW_STORAGE_KEY);
  result.hidden = true;
  if (countdownOutput) countdownOutput.textContent = "";
  feedback.textContent = message;
  feedback.className = "cart-note";
}

button?.addEventListener("click", async () => {
  const code = String(input?.value || "").trim().toUpperCase();
  if (!code) {
    resetPreview("Saisissez un code promotionnel.");
    return;
  }

  const cart = getCart();
  if (!cart.lines.length) {
    resetPreview("Votre panier est vide.");
    return;
  }

  resetPreview("Vérification en cours…");
  button.disabled = true;
  const requestId = generateRequestId();

  try {
    const response = await fetch(PREVIEW_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        codePromotionnel: code,
        requestId,
        lignes: cartLinesForServer(cart)
      })
    });
    const data = await response.json();

    if (!response.ok || data.ok !== true) {
      throw new Error(data.message || "Ce code promotionnel n'est pas valide.");
    }

    localStorage.setItem(STORAGE_KEY, data.code);
    localStorage.setItem(PREVIEW_STORAGE_KEY, JSON.stringify({
      code: data.code,
      reductionCentimes: data.reductionCentimes,
      sousTotalApresRemiseCentimes: data.sousTotalApresRemiseCentimes,
      requestId: data.requestId || requestId,
      expiresAt: Number(data.expiresAt),
      panier: cartLinesForServer(cart)
    }));
    const savedPreview = JSON.parse(localStorage.getItem(PREVIEW_STORAGE_KEY) || "null");
    renderStoredPreview(savedPreview);
    input.value = data.code;
  } catch (error) {
    resetPreview(error.message || "Impossible de vérifier ce code pour le moment.");
  } finally {
    button.disabled = false;
  }
});

const savedCode = localStorage.getItem(STORAGE_KEY);
const savedPreview = JSON.parse(localStorage.getItem(PREVIEW_STORAGE_KEY) || "null");
if (savedCode && savedPreview) {
  const currentCart = cartLinesForServer(getCart());
  if (JSON.stringify(currentCart) !== JSON.stringify(savedPreview.panier)) {
    expireLocalPreview("Votre panier a changé : vérifiez à nouveau votre code promotionnel.");
  } else if (Number(savedPreview.expiresAt) <= Date.now()) {
    expireLocalPreview("Votre réservation promotionnelle a expiré. Vérifiez à nouveau votre code.");
  } else {
    if (input) input.value = savedCode;
    renderStoredPreview(savedPreview, "Votre réservation promotionnelle est toujours active.");
  }
}
