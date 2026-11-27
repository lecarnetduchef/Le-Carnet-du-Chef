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

function resetPreview(message = "") {
  localStorage.removeItem(STORAGE_KEY);
  localStorage.removeItem(PREVIEW_STORAGE_KEY);
  result.hidden = true;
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

  try {
    const response = await fetch(PREVIEW_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        codePromotionnel: code,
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
      panier: cartLinesForServer(cart)
    }));
    discountOutput.textContent = euro.format(data.reductionCentimes / 100);
    totalOutput.textContent = euro.format(data.sousTotalApresRemiseCentimes / 100);
    feedback.textContent = "Code promotionnel valide.";
    feedback.className = "notice success";
    result.hidden = false;
    input.value = data.code;
  } catch (error) {
    resetPreview(error.message || "Impossible de vérifier ce code pour le moment.");
  } finally {
    button.disabled = false;
  }
});
