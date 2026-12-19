import { auth, db, FIREBASE_READY } from "../js/firebase-init.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-auth.js";
import {
  collection, doc, getDoc, getDocs, setDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";

const ids = ["homepage-featured-1", "homepage-featured-2", "homepage-featured-3"];
const status = document.getElementById("homepage-featured-status");
const saveButton = document.getElementById("homepage-featured-save");
const settingsRef = doc(db, "siteContent", "homepageFeaturedProducts");
let products = [];

function showStatus(message, error = false) {
  status.textContent = message;
  status.classList.toggle("admin-alert-error", error);
  status.hidden = !message;
}

function eligible(product) {
  return product.actif !== false
    && product.typeProduit !== "ingredientPersonnalisable"
    && Number(product.stockDisponible) > 0;
}

function fillSelects(selectedIds = []) {
  for (const id of ids) {
    const select = document.getElementById(id);
    select.replaceChildren(new Option("Aucun produit", ""));
    for (const product of products) {
      select.add(new Option(`${product.nom || "Produit"} — ${Number(product.prix || 0).toLocaleString("fr-FR", { style: "currency", currency: "EUR" })}`, product.id));
    }
  }
  ids.forEach((id, index) => {
    document.getElementById(id).value = selectedIds[index] || "";
  });
}

async function initialise() {
  if (!FIREBASE_READY || !auth.currentUser) return;
  saveButton.disabled = true;
  showStatus("Chargement des produits…");
  try {
    const [productSnapshot, settingsSnapshot] = await Promise.all([
      getDocs(collection(db, "produits")),
      getDoc(settingsRef)
    ]);
    products = productSnapshot.docs
      .map(item => ({ id: item.id, ...item.data() }))
      .filter(eligible)
      .sort((a, b) => Number(a.ordre || 0) - Number(b.ordre || 0));

    const savedIds = settingsSnapshot.exists()
      && Array.isArray(settingsSnapshot.data().productIds)
      ? settingsSnapshot.data().productIds
      : [];

    fillSelects(savedIds.filter(id => products.some(product => product.id === id)));
    showStatus(products.length
      ? "Sélection chargée. Les produits sans stock ou inactifs ne sont pas proposés."
      : "Aucun produit actif avec un stock disponible.");
  } catch (error) {
    console.error("Mise en avant de l’accueil :", error);
    showStatus("Impossible de charger la sélection. Vérifiez les droits Firestore et réessayez.", true);
  } finally {
    saveButton.disabled = false;
  }
}

saveButton.addEventListener("click", async () => {
  const selectedIds = ids
    .map(id => document.getElementById(id).value)
    .filter(Boolean);

  if (new Set(selectedIds).size !== selectedIds.length) {
    showStatus("Choisissez un produit différent pour chaque position.", true);
    return;
  }
  if (selectedIds.some(id => !products.some(product => product.id === id && eligible(product)))) {
    showStatus("Un produit choisi n’est plus disponible. Rechargez la sélection.", true);
    return;
  }

  saveButton.disabled = true;
  showStatus("Enregistrement…");
  try {
    await setDoc(settingsRef, {
      productIds: selectedIds,
      updatedAt: serverTimestamp()
    });
    showStatus("Sélection enregistrée.");
  } catch (error) {
    console.error("Enregistrement de la mise en avant :", error);
    showStatus("Enregistrement impossible. Vérifiez les règles Firestore.", true);
  } finally {
    saveButton.disabled = false;
  }
});

onAuthStateChanged(auth, user => {
  if (user) initialise();
});
