import { auth, db, FIREBASE_READY } from "../js/firebase-init.js";
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  writeBatch
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";

const basesCollection = collection(db, "dessertsConfigurables");
const productsCollection = collection(db, "produits");

const elements = {
  basesList: document.querySelector("#bases-list"),
  baseForm: document.querySelector("#base-form"),
  baseId: document.querySelector("#base-id"),
  baseName: document.querySelector("#base-name"),
  basePrice: document.querySelector("#base-price"),
  baseDescription: document.querySelector("#base-description"),
  basePhoto: document.querySelector("#base-photo"),
  baseOrder: document.querySelector("#base-order"),
  baseActive: document.querySelector("#base-active"),
  baseSave: document.querySelector("#base-save-btn"),
  baseCancel: document.querySelector("#base-cancel-btn"),
  basesStatus: document.querySelector("#bases-status"),

  categoryBase: document.querySelector("#category-base-select"),
  categoriesList: document.querySelector("#categories-list"),
  categoryForm: document.querySelector("#category-form"),
  categoryId: document.querySelector("#category-id"),
  categoryName: document.querySelector("#category-name"),
  categoryOrder: document.querySelector("#category-order"),
  categoryRequired: document.querySelector("#category-required"),
  categorySave: document.querySelector("#category-save-btn"),
  categoryCancel: document.querySelector("#category-cancel-btn"),
  categoriesStatus: document.querySelector("#categories-status"),

  ingredientsList: document.querySelector("#ingredients-list"),
  ingredientForm: document.querySelector("#ingredient-form"),
  ingredientId: document.querySelector("#ingredient-id"),
  ingredientName: document.querySelector("#ingredient-name"),
  ingredientPrice: document.querySelector("#ingredient-price"),
  ingredientOrder: document.querySelector("#ingredient-order"),
  ingredientInitial: document.querySelector("#ingredient-stock-initial"),
  ingredientAlert: document.querySelector("#ingredient-stock-alert"),
  ingredientAvailable: document.querySelector("#ingredient-stock-available"),
  ingredientCategory: document.querySelector("#ingredient-category-select"),
  ingredientBases: document.querySelector("#ingredient-bases-options"),
  ingredientActive: document.querySelector("#ingredient-active"),
  ingredientSave: document.querySelector("#ingredient-save-btn"),
  ingredientCancel: document.querySelector("#ingredient-cancel-btn"),
  ingredientsStatus: document.querySelector("#ingredients-status")
};

let currentUser = null;
let currentBases = [];
let currentIngredients = [];
let selectedIngredientId = "";

function setStatus(element, message = "", isError = false) {
  if (!element) return;
  element.textContent = message;
  element.className = `admin-alert ${isError ? "admin-alert-error" : "admin-alert-success"}`;
  element.style.display = message ? "block" : "none";
}

function toPrice(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error("Le prix doit être un nombre supérieur ou égal à 0.");
  }
  return Math.round(number * 100) / 100;
}

function toNonNegativeInteger(value, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) {
    throw new Error(`${label} doit être un entier supérieur ou égal à 0.`);
  }
  return number;
}

function escapeHtml(value) {
  const element = document.createElement("div");
  element.textContent = value ?? "";
  return element.innerHTML;
}

function formatPrice(value) {
  return `${Number(value || 0).toFixed(2).replace(".", ",")} €`;
}

function setFormMode(saveButton, cancelButton, editing, label) {
  saveButton.textContent = editing ? "Enregistrer les modifications" : `Créer ${label}`;
  cancelButton.hidden = !editing;
}

function resetBaseForm() {
  elements.baseForm.reset();
  elements.baseId.value = "";
  elements.baseActive.checked = true;
  elements.baseOrder.value = "0";
  setFormMode(elements.baseSave, elements.baseCancel, false, "la base");
}

function resetCategoryForm() {
  elements.categoryForm.reset();
  elements.categoryId.value = "";
  elements.categoryRequired.checked = false;
  elements.categoryOrder.value = "0";
  setFormMode(elements.categorySave, elements.categoryCancel, false, "la catégorie");
}

function resetIngredientForm() {
  elements.ingredientForm.reset();
  elements.ingredientId.value = "";
  elements.ingredientActive.checked = true;
  elements.ingredientOrder.value = "0";
  elements.ingredientInitial.value = "0";
  elements.ingredientAlert.value = "0";
  elements.ingredientAvailable.value = "0";
  elements.ingredientAvailable.disabled = false;
  elements.ingredientInitial.disabled = false;
  selectedIngredientId = "";
  setFormMode(elements.ingredientSave, elements.ingredientCancel, false, "l'ingrédient");
}

async function loadBases() {
  const snapshot = await getDocs(query(basesCollection, orderBy("ordre", "asc")));

  currentBases = snapshot.docs.map((item) => ({
    id: item.id,
    ...item.data()
  }));

  renderBases();
  renderBaseSelectors();
  renderCategories();
}

async function loadIngredients() {
  const snapshot = await getDocs(query(productsCollection, orderBy("ordre", "asc")));

  currentIngredients = snapshot.docs
    .map((item) => ({ id: item.id, ...item.data() }))
    .filter((item) => item.typeProduit === "ingredientPersonnalisable");

  renderIngredients();
}

function renderBases() {
  if (!elements.basesList) return;

  if (!currentBases.length) {
    elements.basesList.innerHTML = "<p>Aucune base personnalisable enregistrée.</p>";
    return;
  }

  elements.basesList.innerHTML = currentBases.map((base) => {
    const categories = Array.isArray(base.categoriesIngredients)
      ? base.categoriesIngredients
      : [];

    return `
      <article class="admin-card">
        <div class="admin-card-content">
          <h3>${escapeHtml(base.nom)}</h3>
          <p>Prix de base : ${formatPrice(base.prixBase)}</p>
          <p>${escapeHtml(base.description || "")}</p>
          <p>Catégories : ${categories.length}</p>
          <p>Statut : ${base.actif ? "Active" : "Inactive"}</p>
        </div>
        <div class="admin-form-actions">
          <button type="button" class="btn btn-secondary"
            data-action="edit-base" data-id="${escapeHtml(base.id)}">
            Modifier
          </button>
          <button type="button" class="btn btn-secondary"
            data-action="toggle-base" data-id="${escapeHtml(base.id)}">
            ${base.actif ? "Désactiver" : "Activer"}
          </button>
          <button type="button" class="btn btn-secondary" data-action="delete-base" data-id="${escapeHtml(base.id)}">Supprimer</button>
        </div>
      </article>
    `;
  }).join("");
}

function renderBaseSelectors() {
  const previousValue = elements.categoryBase.value;

  const options = currentBases.map((base) => `
    <option value="${escapeHtml(base.id)}">${escapeHtml(base.nom)}</option>
  `).join("");

  elements.categoryBase.innerHTML =
    '<option value="">Choisir une base</option>' + options;

  if (currentBases.some((base) => base.id === previousValue)) {
    elements.categoryBase.value = previousValue;
  }

  renderIngredientBaseOptions();
  renderIngredientCategoryOptions();
}

function renderCategories() {
  if (!elements.categoriesList) return;

  const baseId = elements.categoryBase.value;
  const base = currentBases.find((item) => item.id === baseId);
  const categories = base?.categoriesIngredients || [];

  if (!base) {
    elements.categoriesList.innerHTML = "<p>Sélectionne une base pour gérer ses catégories.</p>";
    return;
  }

  if (!categories.length) {
    elements.categoriesList.innerHTML = "<p>Aucune catégorie enregistrée pour cette base.</p>";
    return;
  }

  elements.categoriesList.innerHTML = categories
    .slice()
    .sort((a, b) => Number(a.ordre || 0) - Number(b.ordre || 0))
    .map((category) => `
      <article class="admin-card">
        <div class="admin-card-content">
          <h3>${escapeHtml(category.nom)}</h3>
          <p>Ordre : ${Number(category.ordre || 0)}</p>
          <p>${category.obligatoire ? "Obligatoire" : "Facultative"}</p>
        </div>
        <div class="admin-form-actions">
          <button type="button" class="btn btn-secondary"
            data-action="edit-category" data-id="${escapeHtml(category.id)}">
            Modifier
          </button>
          <button type="button" class="btn btn-secondary"
            data-action="delete-category" data-id="${escapeHtml(category.id)}">
            Retirer
          </button>
        </div>
      </article>
    `).join("");
}

function renderIngredientBaseOptions(selectedIds = []) {
  if (!elements.ingredientBases) return;

  elements.ingredientBases.innerHTML = currentBases.map((base) => `
    <label class="admin-checkbox">
      <input type="checkbox" name="ingredient-base"
        value="${escapeHtml(base.id)}"
        ${selectedIds.includes(base.id) ? "checked" : ""}>
      <span>${escapeHtml(base.nom)}</span>
    </label>
  `).join("");
}

function getSelectedIngredientBaseIds() {
  if (!elements.ingredientBases) return [];

  return Array.from(
    elements.ingredientBases.querySelectorAll(
      'input[name="ingredient-base"]:checked'
    )
  ).map((input) => input.value);
}

function renderIngredientCategoryOptions(selectedId = "") {
  if (!elements.ingredientCategory) return;

  const selectedBases = getSelectedIngredientBaseIds();
  const categoriesById = new Map();

  if (selectedBases.length) {
    const bases = selectedBases
      .map((id) => currentBases.find((base) => base.id === id))
      .filter(Boolean);

    const firstBaseCategories = bases[0]?.categoriesIngredients || [];

    firstBaseCategories.forEach((category) => {
      const compatibleWithAll = bases.every((base) =>
        (base.categoriesIngredients || []).some(
          (item) => item.id === category.id
        )
      );

      if (compatibleWithAll) {
        categoriesById.set(category.id, category.nom);
      }
    });
  }

  elements.ingredientCategory.innerHTML =
    '<option value="">Choisir une catégorie</option>' +
    Array.from(categoriesById.entries())
      .map(([id, name]) => `
        <option value="${escapeHtml(id)}">${escapeHtml(name)}</option>
      `).join("");

  if (categoriesById.has(selectedId)) {
    elements.ingredientCategory.value = selectedId;
  }
}

function getCompatibleIngredientBases(categoryId) {
  return getSelectedIngredientBaseIds().filter((baseId) => {
    const base = currentBases.find((item) => item.id === baseId);

    return (base?.categoriesIngredients || []).some(
      (category) => category.id === categoryId
    );
  });
}

function renderIngredients() {
  if (!elements.ingredientsList) return;

  if (!currentIngredients.length) {
    elements.ingredientsList.innerHTML =
      "<p>Aucun ingrédient personnalisable enregistré.</p>";
    return;
  }

  elements.ingredientsList.innerHTML = currentIngredients.map((ingredient) => {
    const baseNames = (ingredient.baseIds || [])
      .map((baseId) => currentBases.find((base) => base.id === baseId)?.nom)
      .filter(Boolean);

    return `
      <article class="admin-card">
        <div class="admin-card-content">
          <h3>${escapeHtml(ingredient.nom)}</h3>
          <p>Prix : ${formatPrice(ingredient.prix)}</p>
          <p>Stock disponible : ${Number(ingredient.stockDisponible || 0)}</p>
          <p>Stock réservé : ${Number(ingredient.stockReserve || 0)}</p>
          <p>Stock vendu : ${Number(ingredient.stockVendu || 0)}</p>
          <p>Bases : ${escapeHtml(baseNames.join(", "))}</p>
          <p>Statut : ${ingredient.actif ? "Actif" : "Inactif"}</p>
        </div>
        <div class="admin-form-actions">
          <button type="button" class="btn btn-secondary"
            data-action="edit-ingredient" data-id="${escapeHtml(ingredient.id)}">
            Modifier
          </button>
          <button type="button" class="btn btn-secondary"
            data-action="toggle-ingredient" data-id="${escapeHtml(ingredient.id)}">
            ${ingredient.actif ? "Désactiver" : "Activer"}
          </button>
        </div>
      </article>
    `;
  }).join("");
}

async function saveBase(event) {
  event.preventDefault();

  try {
    const nom = elements.baseName.value.trim();
    if (!nom) throw new Error("Le nom de la base est obligatoire.");

    const prixBase = toPrice(elements.basePrice.value);
    const ordre = toNonNegativeInteger(elements.baseOrder.value, "L'ordre");
    const id = elements.baseId.value.trim();

    const data = {
      nom,
      prixBase,
      description: elements.baseDescription.value.trim(),
      photo: elements.basePhoto.value.trim(),
      actif: elements.baseActive.checked,
      ordre,
      updatedAt: serverTimestamp()
    };

    if (id) {
      const baseRef = doc(db, "dessertsConfigurables", id);
      const existing = await getDoc(baseRef);

      if (!existing.exists()) {
        throw new Error("Cette base n'existe plus.");
      }

      await updateDoc(baseRef, data);
    } else {
      const sourceSnapshot = await getDocs(
        query(basesCollection, orderBy("ordre", "asc"))
      );
      const sourceDoc = sourceSnapshot.docs[0];
      if (!sourceDoc) {
        throw new Error("Aucune base existante à reprendre.");
      }

      const sourceData = sourceDoc.data();
      const categoriesIngredients = Array.isArray(sourceData.categoriesIngredients)
        ? sourceData.categoriesIngredients
        : [];

      const productsSnapshot = await getDocs(productsCollection);
      const linkedIngredients = productsSnapshot.docs.filter((productDoc) => {
        const product = productDoc.data();
        return product.typeProduit === "ingredientPersonnalisable"
          && Array.isArray(product.baseIds)
          && product.baseIds.includes(sourceDoc.id);
      });

      if (linkedIngredients.length > 499) {
        throw new Error("Trop d'ingrédients pour une création sécurisée. Aucune modification effectuée.");
      }

      const newBaseRef = doc(basesCollection);
      const batch = writeBatch(db);

      batch.set(newBaseRef, {
        ...data,
        categoriesIngredients,
        createdAt: serverTimestamp()
      });

      linkedIngredients.forEach((productDoc) => {
        const product = productDoc.data();
        batch.update(productDoc.ref, {
          baseIds: [...product.baseIds, newBaseRef.id],
          updatedAt: serverTimestamp()
        });
      });

      await batch.commit();
    }

    resetBaseForm();
    await loadBases();
    await loadIngredients();
    setStatus(elements.basesStatus, "Base enregistrée. Catégories et ingrédients partagés avec la base existante.");
  } catch (error) {
    console.error("Erreur enregistrement base :", error);
    setStatus(elements.basesStatus, error.message || "Impossible d'enregistrer la base.", true);
  }
}

function editBase(id) {
  const base = currentBases.find((item) => item.id === id);
  if (!base) return;

  elements.baseId.value = base.id;
  elements.baseName.value = base.nom || "";
  elements.basePrice.value = Number(base.prixBase || 0);
  elements.baseDescription.value = base.description || "";
  elements.basePhoto.value = base.photo || "";
  elements.baseOrder.value = Number(base.ordre || 0);
  elements.baseActive.checked = base.actif !== false;

  setFormMode(elements.baseSave, elements.baseCancel, true, "la base");
  elements.baseName.focus();
}

async function toggleBase(id) {
  const base = currentBases.find((item) => item.id === id);
  if (!base) return;

  try {
    const baseRef = doc(db, "dessertsConfigurables", id);
    const latestSnapshot = await getDoc(baseRef);

    if (!latestSnapshot.exists()) {
      throw new Error("Cette base n'existe plus.");
    }

    await updateDoc(baseRef, {
      actif: latestSnapshot.data().actif === false,
      updatedAt: serverTimestamp()
    });

    await loadBases();
    setStatus(elements.basesStatus, "Statut de la base mis à jour.");
  } catch (error) {
    console.error("Erreur statut base :", error);
    setStatus(elements.basesStatus, "Impossible de modifier le statut.", true);
  }
}

async function deleteBase(id) {
  const base = currentBases.find((item) => item.id === id);
  if (!base) return;
  if (!confirm(`Supprimer la base « ${base.nom} » ? Les ingrédients et leurs stocks seront conservés.`)) return;

  try {
    const baseRef = doc(db, "dessertsConfigurables", id);
    const latestBase = await getDoc(baseRef);
    if (!latestBase.exists()) throw new Error("Cette base n'existe plus.");

    const productsSnapshot = await getDocs(productsCollection);
    const affectedProducts = productsSnapshot.docs.filter((productDoc) => {
      const product = productDoc.data();
      return product.typeProduit === "ingredientPersonnalisable"
        && Array.isArray(product.baseIds)
        && product.baseIds.includes(id);
    });

    if (affectedProducts.length > 499) {
      throw new Error("Trop d'ingrédients concernés pour une suppression sécurisée.");
    }

    const batch = writeBatch(db);
    affectedProducts.forEach((productDoc) => {
      const product = productDoc.data();
      batch.update(productDoc.ref, {
        baseIds: product.baseIds.filter((baseId) => baseId !== id),
        updatedAt: serverTimestamp()
      });
    });
    batch.delete(baseRef);
    await batch.commit();

    if (elements.baseId.value === id) resetBaseForm();
    await loadBases();
    await loadIngredients();
    setStatus(elements.basesStatus,
      `Base supprimée. ${affectedProducts.length} ingrédient(s) conservé(s), stocks inchangés.`);
  } catch (error) {
    console.error("Erreur suppression base :", error);
    setStatus(elements.basesStatus, error.message || "Impossible de supprimer cette base.", true);
  }
}

async function saveCategory(event) {
  event.preventDefault();

  try {
    const baseId = elements.categoryBase.value;
    if (!baseId) throw new Error("Sélectionne une base.");

    const nom = elements.categoryName.value.trim();
    if (!nom) throw new Error("Le nom de la catégorie est obligatoire.");

    const ordre = toNonNegativeInteger(elements.categoryOrder.value, "L'ordre");
    const editingId = elements.categoryId.value.trim();

    const basesSnapshot = await getDocs(basesCollection);
    const latestBases = basesSnapshot.docs.map((snapshot) => ({
      id: snapshot.id,
      ...snapshot.data()
    }));

    const base = latestBases.find((item) => item.id === baseId);
    if (!base) throw new Error("Cette base n'existe plus.");

    const categories = Array.isArray(base.categoriesIngredients)
      ? base.categoriesIngredients
      : [];

    const id = editingId || nom
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");

    if (!id) throw new Error("Impossible de créer un identifiant de catégorie.");

    if (editingId && !categories.some((item) => item.id === editingId)) {
      throw new Error("Cette catégorie n'existe plus dans cette base.");
    }

    if (categories.some((item) => item.id === id && item.id !== editingId)) {
      throw new Error("Cette catégorie existe déjà pour cette base.");
    }

    const category = {
      id,
      nom,
      ordre,
      obligatoire: elements.categoryRequired.checked
    };

    const batch = writeBatch(db);

    if (editingId) {
      const matchingBases = latestBases.filter((item) =>
        (item.categoriesIngredients || []).some(
          (existingCategory) => existingCategory.id === editingId
        )
      );

      if (!matchingBases.length) {
        throw new Error("Cette catégorie n'existe plus.");
      }

      matchingBases.forEach((matchingBase) => {
        const updatedCategories = matchingBase.categoriesIngredients.map(
          (item) => item.id === editingId
            ? {
                ...item,
                nom,
                ordre,
                ...(matchingBase.id === baseId
                  ? { obligatoire: elements.categoryRequired.checked }
                  : {})
              }
            : item
        );

        batch.update(doc(db, "dessertsConfigurables", matchingBase.id), {
          categoriesIngredients: updatedCategories,
          updatedAt: serverTimestamp()
        });
      });
    } else {
      batch.update(doc(db, "dessertsConfigurables", baseId), {
        categoriesIngredients: [...categories, category],
        updatedAt: serverTimestamp()
      });
    }

    await batch.commit();
    resetCategoryForm();
    await loadBases();
    elements.categoryBase.value = baseId;
    renderCategories();
    setStatus(elements.categoriesStatus, "Catégorie enregistrée.");
  } catch (error) {
    console.error("Erreur catégorie :", error);
    setStatus(elements.categoriesStatus, error.message || "Impossible d'enregistrer la catégorie.", true);
  }
}
function editCategory(id) {
  const base = currentBases.find((item) => item.id === elements.categoryBase.value);
  const category = base?.categoriesIngredients?.find((item) => item.id === id);
  if (!category) return;

  elements.categoryId.value = category.id;
  elements.categoryName.value = category.nom || "";
  elements.categoryOrder.value = Number(category.ordre || 0);
  elements.categoryRequired.checked = category.obligatoire === true;

  setFormMode(elements.categorySave, elements.categoryCancel, true, "la catégorie");
  elements.categoryName.focus();
}

async function deleteCategory(id) {
  const baseId = elements.categoryBase.value;
  const base = currentBases.find((item) => item.id === baseId);
  if (!base) return;

  const inUse = currentIngredients.some((ingredient) =>
    (ingredient.baseIds || []).includes(baseId) &&
    ingredient.categorieIngredientId === id
  );

  if (inUse) {
    setStatus(elements.categoriesStatus, "Cette catégorie est utilisée par un ingrédient. Désactive ou réaffecte d'abord cet ingrédient.", true);
    return;
  }

  if (!confirm("Retirer cette catégorie de la base ?")) return;

  try {
    const productsSnapshot = await getDocs(productsCollection);
    const categoryStillUsed = productsSnapshot.docs.some((productDoc) => {
      const ingredient = productDoc.data();

      return (
        ingredient.typeProduit === "ingredientPersonnalisable" &&
        (ingredient.baseIds || []).includes(baseId) &&
        ingredient.categorieIngredientId === id
      );
    });

    if (categoryStillUsed) {
      throw new Error(
        "Cette catégorie est encore utilisée par un ingrédient. Réaffecte-le d'abord."
      );
    }

    const baseRef = doc(db, "dessertsConfigurables", baseId);
    const latestBaseSnapshot = await getDoc(baseRef);

    if (!latestBaseSnapshot.exists()) {
      throw new Error("Cette base n'existe plus.");
    }

    const latestCategories = latestBaseSnapshot.data().categoriesIngredients || [];

    if (!latestCategories.some((item) => item.id === id)) {
      throw new Error("Cette catégorie n'existe plus.");
    }

    await updateDoc(baseRef, {
      categoriesIngredients: latestCategories.filter(
        (item) => item.id !== id
      ),
      updatedAt: serverTimestamp()
    });

    resetCategoryForm();
    await loadBases();
    elements.categoryBase.value = baseId;
    renderCategories();
    setStatus(elements.categoriesStatus, "Catégorie retirée.");
  } catch (error) {
    console.error("Erreur suppression catégorie :", error);
    setStatus(elements.categoriesStatus, "Impossible de retirer la catégorie.", true);
  }
}

async function saveIngredient(event) {
  event.preventDefault();

  try {
    const nom = elements.ingredientName.value.trim();
    if (!nom) throw new Error("Le nom de l'ingrédient est obligatoire.");

    const prix = toPrice(elements.ingredientPrice.value);
    const ordre = toNonNegativeInteger(elements.ingredientOrder.value, "L'ordre");
    const seuilAlerte = toNonNegativeInteger(elements.ingredientAlert.value, "Le seuil d'alerte");
    const baseIds = getSelectedIngredientBaseIds();
    const categorieIngredientId = elements.ingredientCategory.value;

    if (!baseIds.length) {
      throw new Error("Sélectionne au moins une base.");
    }

    if (!categorieIngredientId) {
      throw new Error("Sélectionne une catégorie.");
    }

    const basesSnapshot = await getDocs(basesCollection);
    const selectedBases = basesSnapshot.docs.filter((baseDoc) =>
      baseIds.includes(baseDoc.id)
    );

    if (selectedBases.length !== baseIds.length) {
      throw new Error("Une ou plusieurs bases sélectionnées n'existent plus.");
    }

    const compatibleBases = selectedBases.filter((baseDoc) =>
      (baseDoc.data().categoriesIngredients || []).some(
        (category) => category.id === categorieIngredientId
      )
    );

    if (compatibleBases.length !== baseIds.length) {
      throw new Error("La catégorie choisie doit exister sur toutes les bases sélectionnées.");
    }

    const id = elements.ingredientId.value.trim();
    const actif = elements.ingredientActive.checked;

    const data = {
      nom,
      prix,
      categorie: "Ingredient personnalisable",
      typeProduit: "ingredientPersonnalisable",
      baseIds,
      categorieIngredientId,
      actif,
      ordre,
      seuilAlerte,
      updatedAt: serverTimestamp()
    };

    if (id) {
      const ingredientRef = doc(db, "produits", id);
      const existing = await getDoc(ingredientRef);

      if (!existing.exists()) {
        throw new Error("Cet ingrédient n'existe plus.");
      }

      const previous = existing.data();

      if (previous.typeProduit !== "ingredientPersonnalisable") {
        throw new Error("Ce produit n'est pas un ingrédient personnalisable.");
      }

      const stockDisponible = toNonNegativeInteger(
        elements.ingredientAvailable.value,
        "Le stock disponible"
      );

      await updateDoc(ingredientRef, {
        ...data,
        stockInitial: Number(previous.stockInitial || 0),
        stockReserve: Number(previous.stockReserve || 0),
        stockVendu: Number(previous.stockVendu || 0),
        stockDisponible
      });
    } else {
      const stockInitial = toNonNegativeInteger(
        elements.ingredientInitial.value,
        "Le stock initial"
      );

      await addDoc(productsCollection, {
        ...data,
        stockInitial,
        stockDisponible: stockInitial,
        stockReserve: 0,
        stockVendu: 0,
        createdAt: serverTimestamp()
      });
    }

    resetIngredientForm();
    await loadIngredients();
    setStatus(elements.ingredientsStatus, "Ingrédient enregistré.");
  } catch (error) {
    console.error("Erreur enregistrement ingrédient :", error);
    setStatus(
      elements.ingredientsStatus,
      error.message || "Impossible d'enregistrer l'ingrédient.",
      true
    );
  }
}

function editIngredient(id) {
  const ingredient = currentIngredients.find((item) => item.id === id);
  if (!ingredient) return;

  elements.ingredientId.value = ingredient.id;
  elements.ingredientName.value = ingredient.nom || "";
  elements.ingredientPrice.value = Number(ingredient.prix || 0);
  elements.ingredientOrder.value = Number(ingredient.ordre || 0);
  elements.ingredientInitial.value = Number(ingredient.stockInitial || 0);
  elements.ingredientAlert.value = Number(ingredient.seuilAlerte || 0);
  elements.ingredientAvailable.value = Number(ingredient.stockDisponible || 0);
  elements.ingredientInitial.disabled = true;
  elements.ingredientActive.checked = ingredient.actif !== false;

  renderIngredientBaseOptions(ingredient.baseIds || []);
  renderIngredientCategoryOptions(ingredient.categorieIngredientId || "");

  selectedIngredientId = ingredient.id;

  setFormMode(
    elements.ingredientSave,
    elements.ingredientCancel,
    true,
    "l'ingrédient"
  );

  elements.ingredientName.focus();
}

async function toggleIngredient(id) {
  const ingredient = currentIngredients.find((item) => item.id === id);
  if (!ingredient) return;

  try {
    const ingredientRef = doc(db, "produits", id);
    const latestSnapshot = await getDoc(ingredientRef);

    if (!latestSnapshot.exists()) {
      throw new Error("Cet ingrédient n'existe plus.");
    }

    if (latestSnapshot.data().typeProduit !== "ingredientPersonnalisable") {
      throw new Error("Ce produit n'est pas un ingrédient personnalisable.");
    }

    await updateDoc(ingredientRef, {
      actif: latestSnapshot.data().actif === false,
      updatedAt: serverTimestamp()
    });

    await loadIngredients();
    setStatus(elements.ingredientsStatus, "Statut de l'ingrédient mis à jour.");
  } catch (error) {
    console.error("Erreur statut ingrédient :", error);
    setStatus(elements.ingredientsStatus, "Impossible de modifier le statut.", true);
  }
}

function handleListAction(event, actions) {
  const button = event.target.closest("button[data-action]");
  if (!button) return;

  const { action, id } = button.dataset;
  if (!id || !actions[action]) return;

  actions[action](id);
}

function initDessertsConfigurables() {
  elements.baseForm.addEventListener("submit", saveBase);
  elements.baseCancel.addEventListener("click", resetBaseForm);

  elements.basesList.addEventListener("click", (event) => {
    handleListAction(event, {
      "edit-base": editBase,
     "toggle-base": toggleBase,
     "delete-base": deleteBase
    });
  });

  elements.categoryBase.addEventListener("change", () => {
    resetCategoryForm();
    renderCategories();
  });

  elements.categoryForm.addEventListener("submit", saveCategory);
  elements.categoryCancel.addEventListener("click", resetCategoryForm);

  elements.categoriesList.addEventListener("click", (event) => {
    handleListAction(event, {
      "edit-category": editCategory,
      "delete-category": deleteCategory
    });
  });

  elements.ingredientBases.addEventListener("change", () => {
    renderIngredientCategoryOptions();
  });

  elements.ingredientForm.addEventListener("submit", saveIngredient);
  elements.ingredientCancel.addEventListener("click", resetIngredientForm);

  elements.ingredientsList.addEventListener("click", (event) => {
    handleListAction(event, {
      "edit-ingredient": editIngredient,
      "toggle-ingredient": toggleIngredient
    });
  });

  resetBaseForm();
  resetCategoryForm();
  resetIngredientForm();

  if (!FIREBASE_READY) {
    setStatus(elements.basesStatus, "Firebase n'est pas disponible.", true);
    return;
  }

  auth.onAuthStateChanged(async (user) => {
    currentUser = user;

    if (!currentUser) return;

    try {
      await loadBases();
      await loadIngredients();
    } catch (error) {
      console.error("Erreur chargement desserts personnalisables :", error);
      setStatus(elements.basesStatus, "Impossible de charger les données.", true);
    }
  });
}

initDessertsConfigurables();
