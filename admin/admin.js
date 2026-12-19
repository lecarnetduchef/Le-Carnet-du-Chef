import { auth, db, FIREBASE_READY } from "../js/firebase-init.js";
import { signInWithEmailAndPassword, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-auth.js";
import { collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, addDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";

const MENU_IDS = [1, 2, 3];
const CHEF_PRESENTATION_REF = doc(db, "siteContent", "chefPresentation");
const DEMANDE_STATUSES = { nouvelle: "Nouvelle", en_cours: "En cours", traitee: "Traitée", annulee: "Annulée" };
const pendingUrls = new Map();
let els = {};
let initialized = false;
let demandesInitialized = false;
let demandesCache = [];
let demandesFilter = "all";
let selectedDemandeId = null;
let devisInitialized = false;
let devisDemandes = [];
let devisSelectedId = null;
let devisCurrent = null;

function cacheElements() {
  els = {
    configWarning: document.querySelector("#config-warning"), loginScreen: document.querySelector("#login-screen"), loginForm: document.querySelector("#login-form"), loginError: document.querySelector("#login-error"), dashboard: document.querySelector("#dashboard"), logoutBtn: document.querySelector("#logout-btn"), userEmail: document.querySelector("#user-email"), chefPresentation: document.querySelector("#chef-presentation"), saveChefPresentationButton: document.querySelector("#save-chef-presentation-btn"), chefPresentationStatus: document.querySelector("#chef-presentation-status"), chefPresentationPreview: document.querySelector("#chef-presentation-preview"), closeOrdersButton: document.querySelector("#close-orders-btn"), openOrdersButton: document.querySelector("#open-orders-btn"), automaticOrdersButton: document.querySelector("#automatic-orders-btn"), ordersStatus: document.querySelector("#orders-status"), ordersStateLabel: document.querySelector("#orders-state-label"), ordersStateBadge: document.querySelector("#orders-state-badge"), statActiveProducts: document.querySelector("#stat-active-products"), statOutProducts: document.querySelector("#stat-out-products"), statStock: document.querySelector("#stat-stock"), statDemandes: document.querySelector("#stat-demandes"), statDevis: document.querySelector("#stat-devis"), dashboardStatus: document.querySelector("#dashboard-status"), stocksTableBody: document.querySelector("#stocks-table-body"), stocksStatus: document.querySelector("#stocks-status"), adminPageTitle: document.querySelector("#admin-page-title"), sidebar: document.querySelector("#admin-sidebar"), mobileMenu: document.querySelector("#admin-menu-toggle"), dashboardSection: document.querySelector("#dashboard-section"), requestsSection: document.querySelector("#requests-section"), demandesCount: document.querySelector("#demandes-count"), demandesRefresh: document.querySelector("#demandes-refresh-btn"), demandesLoading: document.querySelector("#demandes-loading"), demandesError: document.querySelector("#demandes-error"), demandesEmpty: document.querySelector("#demandes-empty"), demandesList: document.querySelector("#demandes-list"), demandeDetailPanel: document.querySelector("#demande-detail-panel"), demandeDetailTitle: document.querySelector("#demande-detail-title"), demandeDetailContent: document.querySelector("#demande-detail-content"), demandeDetailStatus: document.querySelector("#demande-detail-status"), demandeDetailSave: document.querySelector("#demande-detail-save"), demandeDetailDelete: document.querySelector("#demande-detail-delete"), demandeDetailMessage: document.querySelector("#demande-detail-message"), demandeDetailClose: document.querySelector("#demande-detail-close"), qualificationCategorie: document.querySelector("#demande-qualification-categorie"), qualificationSousCategorie: document.querySelector("#demande-qualification-sous-categorie"), qualificationPriorite: document.querySelector("#demande-qualification-priorite"), qualificationPotentiel: document.querySelector("#demande-qualification-potentiel"), qualificationBesoinPrecision: document.querySelector("#demande-qualification-besoin-precision"), qualificationCommentaire: document.querySelector("#demande-qualification-commentaire"), qualificationSave: document.querySelector("#demande-qualification-save"), qualificationMessage: document.querySelector("#demande-qualification-message")
  };
}
function start() { if (initialized) return; initialized = true; cacheElements(); initNavigation(); initProductsParentNavigation(); injectOrderControlIfNeeded(); if (!FIREBASE_READY) { els.configWarning.hidden = false; els.loginScreen.hidden = true; els.dashboard.hidden = true; return; } initAuth(); }
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true }); else start();
function injectOrderControlIfNeeded() { if (!els.dashboardSection || document.querySelector("#dashboard-order-control")) return; const heading = els.dashboardSection.querySelector(".admin-section-heading"); if (!heading) return; const panel = document.createElement("section"); panel.id = "dashboard-order-control"; panel.className = "admin-command-control"; panel.setAttribute("aria-labelledby", "orders-control-title"); panel.innerHTML = `<div class="admin-command-control-head"><div><p class="admin-eyebrow">ACTION PRIORITAIRE</p><h3 id="orders-control-title">ÉTAT DES COMMANDES</h3></div><span id="orders-state-badge" class="admin-order-state admin-order-state-unknown">Vérification…</span></div><div class="admin-command-status-row"><strong id="orders-state-label">Vérification de l’état…</strong><span class="muted">Contrôle global des commandes du site.</span></div><div class="admin-form-actions admin-command-actions"><button type="button" id="automatic-orders-btn" class="btn btn-secondary">🕐 Mode automatique</button><button type="button" id="close-orders-btn" class="btn btn-danger">🔴 Fermer les commandes</button><button type="button" id="open-orders-btn" class="btn btn-primary">🟢 Ouvrir les commandes</button></div><div id="orders-status" class="admin-alert" hidden aria-live="polite"></div>`; heading.insertAdjacentElement("afterend", panel); cacheElements(); }
function initProductsParentNavigation() {
  const parent = document.querySelector('[data-admin-target="products-section"]');
  const submenu = document.querySelector("#admin-products-submenu");
  if (!parent || !submenu) return;

  const setOpen = (open) => {
    submenu.hidden = !open;
    parent.setAttribute("aria-expanded", String(open));
  };

  setOpen(false);

  parent.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    const open = parent.getAttribute("aria-expanded") === "true";
    setOpen(!open);
  }, true);
}
function updateDashboardGreeting() {
  const greeting = document.querySelector("#dashboard-greeting");
  const message = document.querySelector("#dashboard-context-message");
  if (!greeting || !message) return;

  const hour = new Date().getHours();

  if (hour >= 5 && hour < 18) {
    greeting.textContent = "Bonjour Chef 👋";
  } else if (hour >= 18 && hour < 23) {
    greeting.textContent = "Bonsoir Chef 👋";
  } else {
    greeting.textContent = "Bonne nuit Chef 🌙";
  }

  const orders = Number(els.statOrders?.textContent || 0);
  const demandes = Number(els.statDemandes?.textContent || 0);
  const ruptures = Number(els.statOutProducts?.textContent || 0);

  if (ruptures > 0) {
    message.textContent = `Attention Chef : ${ruptures} rupture${ruptures > 1 ? "s" : ""} de stock demande${ruptures > 1 ? "nt" : ""} votre attention.`;
  } else if (orders > 0) {
    message.textContent = `Chef, vous avez ${orders} commande${orders > 1 ? "s" : ""} actuellement dans votre suivi.`;
  } else if (demandes > 0) {
    message.textContent = `Chef, ${demandes} demande${demandes > 1 ? "s" : ""} attend${demandes > 1 ? "ent" : ""} actuellement votre attention.`;
  } else {
    message.textContent = "Tout est à jour pour le moment, Chef.";
  }
}

setInterval(updateDashboardGreeting, 60000);

function initNavigation() { const items = document.querySelectorAll("[data-admin-target]"); const views = document.querySelectorAll("[data-admin-view]"); items.forEach((item) => { item.addEventListener("click", () => { const target = item.dataset.adminTarget; if (target === "products-section") return; if (!auth.currentUser || !els.dashboard || els.dashboard.hidden) return; const productsSubmenu = document.querySelector("#admin-products-submenu"); const productsParent = document.querySelector('[data-admin-target="products-section"]'); if (productsSubmenu) productsSubmenu.hidden = true; if (productsParent) productsParent.setAttribute("aria-expanded", "false"); views.forEach((view) => { view.hidden = view.id !== target; view.classList.toggle("active", view.id === target); }); items.forEach((nav) => nav.classList.toggle("active", nav === item)); const title = item.querySelector("span")?.textContent?.trim() || "Administration"; if (els.adminPageTitle) els.adminPageTitle.textContent = title; closeMobileNavigation(); if (target === "stocks-section") void renderStocks(); if (target === "dashboard-section") { updateDashboardGreeting(); void loadDashboardStats(); void loadOrdersState(); } if (target === "requests-section") startDemandes(); if (target === "quotes-section") startDevis(); if (target === "document-section" || target === "factures-section" || target === "encaissements-section") startFactures(); }); }); if (els.mobileMenu && els.sidebar) els.mobileMenu.addEventListener("click", () => { if (!auth.currentUser || els.dashboard.hidden) return; const open = els.sidebar.classList.toggle("is-open"); els.mobileMenu.setAttribute("aria-expanded", String(open)); }); }
function closeMobileNavigation() { if (!els.sidebar || !els.mobileMenu) return; els.sidebar.classList.remove("is-open"); els.mobileMenu.setAttribute("aria-expanded", "false"); }
function resetAdminToLogin() { if (els.dashboard) els.dashboard.hidden = true; if (els.loginScreen) els.loginScreen.hidden = false; pendingUrls.clear(); closeMobileNavigation(); const views = document.querySelectorAll("[data-admin-view]"); views.forEach((view) => { view.hidden = true; view.classList.remove("active"); }); if (els.dashboardSection) { els.dashboardSection.hidden = false; els.dashboardSection.classList.add("active"); } const navItems = document.querySelectorAll("[data-admin-target]"); navItems.forEach((item) => item.classList.toggle("active", item.dataset.adminTarget === "dashboard-section")); if (els.adminPageTitle) els.adminPageTitle.textContent = "Tableau de bord"; if (els.userEmail) els.userEmail.textContent = ""; selectedDemandeId = null; devisSelectedId = null; devisCurrent = null; }

function showSettingsCommandStatus(message, isError = false) {
  const status = document.querySelector("#settings-orders-status");
  if (!status) return;
  status.textContent = message;
  status.style.display = "block";
  status.setAttribute("role", "status");
  status.dataset.error = String(isError);
}

async function setSettingsServiceClosure(field, closed, service) {
  const button = document.activeElement;
  if (!auth.currentUser) {
    showSettingsCommandStatus("Connecte-toi pour modifier les services.", true);
    return;
  }
  if (button instanceof HTMLButtonElement) button.disabled = true;
  showSettingsCommandStatus(`Enregistrement du service ${service}…`);
  try {
    await setDoc(doc(db, "siteContent", "commandes"), {
      [field]: closed,
      updatedAt: serverTimestamp()
    }, { merge: true });
    showSettingsCommandStatus(
      `Service ${service} ${closed ? "fermé" : "ouvert"} avec succès.`
    );
  } catch (error) {
    console.error("Erreur de modification du service :", error);
    showSettingsCommandStatus(
      `Impossible de modifier le service ${service} : ${error?.message || "erreur inconnue"}`,
      true
    );
  } finally {
    if (button instanceof HTMLButtonElement) button.disabled = false;
  }
}

function bindSettingsOrderButtons() {
  const bind = (id, action) => {
    const button = document.querySelector(`#${id}`);
    if (button && button.dataset.orderHandlerBound !== "true") {
      button.dataset.orderHandlerBound = "true";
      button.addEventListener("click", action);
    }
  };

  bind("settings-close-orders-btn", async () => {
    if (!auth.currentUser) {
      showSettingsCommandStatus("Connecte-toi pour modifier les commandes.", true);
      return;
    }
    const button = document.querySelector("#settings-close-orders-btn");
    if (button) button.disabled = true;
    showSettingsCommandStatus("Fermeture des commandes en cours…");
    try {
      await setDoc(doc(db, "siteContent", "commandes"), {
        modeManuel: "ferme",
        updatedAt: serverTimestamp()
      }, { merge: true });
      showSettingsCommandStatus("Commandes globales fermées.");
      await loadOrdersState();
    } catch (error) {
      showSettingsCommandStatus(
        `Impossible de fermer les commandes : ${error?.message || "erreur inconnue"}`,
        true
      );
    } finally {
      if (button) button.disabled = false;
    }
  });

  bind("settings-open-orders-btn", async () => {
    if (!auth.currentUser) {
      showSettingsCommandStatus("Connecte-toi pour modifier les commandes.", true);
      return;
    }
    const button = document.querySelector("#settings-open-orders-btn");
    if (button) button.disabled = true;
    showSettingsCommandStatus("Ouverture des commandes en cours…");
    try {
      await setDoc(doc(db, "siteContent", "commandes"), {
        modeManuel: "ouvert",
        updatedAt: serverTimestamp()
      }, { merge: true });
      showSettingsCommandStatus("Commandes globales ouvertes.");
      await loadOrdersState();
    } catch (error) {
      showSettingsCommandStatus(
        `Impossible d’ouvrir les commandes : ${error?.message || "erreur inconnue"}`,
        true
      );
    } finally {
      if (button) button.disabled = false;
    }
  });

  bind("close-lunch-service-btn", () =>
    void setSettingsServiceClosure("fermetureManuelleDejeuner", true, "du midi"));
  bind("open-lunch-service-btn", () =>
    void setSettingsServiceClosure("fermetureManuelleDejeuner", false, "du midi"));
  bind("close-dinner-service-btn", () =>
    void setSettingsServiceClosure("fermetureManuelleDiner", true, "du soir"));
  bind("open-dinner-service-btn", () =>
    void setSettingsServiceClosure("fermetureManuelleDiner", false, "du soir"));
}

function initAuth() { onAuthStateChanged(auth, async (user) => { if (user) { els.loginScreen.hidden = true; els.dashboard.hidden = false; els.userEmail.textContent = user.email || "administrateur"; startFactures(); await loadChefPresentation(); await loadDashboardStats(); await renderStocks(); await loadOrdersState(); startDemandes(); } else resetAdminToLogin(); }); els.loginForm.addEventListener("submit", async (e) => { e.preventDefault(); els.loginError.hidden = true; try { await signInWithEmailAndPassword(auth, els.loginForm.email.value.trim(), els.loginForm.password.value); } catch (err) { els.loginError.textContent = "Connexion impossible : " + traduireErreur(err.code); els.loginError.hidden = false; } }); if (els.logoutBtn) els.logoutBtn.addEventListener("click", async (event) => { event.preventDefault(); els.logoutBtn.disabled = true; try { await signOut(auth); resetAdminToLogin(); } catch (error) { console.error("Erreur de déconnexion Firebase :", error); } finally { els.logoutBtn.disabled = false; } }); if (els.saveChefPresentationButton) els.saveChefPresentationButton.addEventListener("click", (event) => { event.preventDefault(); void saveChefPresentation(); }); if (els.chefPresentation) els.chefPresentation.addEventListener("input", updateChefPresentationPreview); if (els.closeOrdersButton) els.closeOrdersButton.addEventListener("click", async () => { if (!auth.currentUser) return; try { await setDoc(doc(db, "siteContent", "commandes"), { modeManuel: "ferme", updatedAt: serverTimestamp() }, { merge: true }); showOrderStatus("🔴 Commandes forcées fermées.", false); updateOrdersStateUI("ferme"); } catch (error) { showOrderStatus(`Impossible de fermer les commandes : ${error?.message || "erreur inconnue"}`, true); } }); if (els.openOrdersButton) els.openOrdersButton.addEventListener("click", async () => { if (!auth.currentUser) return; try { await setDoc(doc(db, "siteContent", "commandes"), { modeManuel: "ouvert", updatedAt: serverTimestamp() }, { merge: true }); showOrderStatus("🟢 Commandes forcées ouvertes.", false); updateOrdersStateUI("ouvert"); } catch (error) { showOrderStatus(`Impossible d’ouvrir les commandes : ${error?.message || "erreur inconnue"}`, true); } }); bindSettingsOrderButtons(); if (els.automaticOrdersButton) els.automaticOrdersButton.addEventListener("click", async () => { if (!auth.currentUser) return; try { await setDoc(doc(db, "siteContent", "commandes"), { modeManuel: null, fermetureManuelleGlobale: false, updatedAt: serverTimestamp() }, { merge: true }); showOrderStatus("🕐 Mode automatique rétabli.", false); updateOrdersStateUI("aucun"); } catch (error) { showOrderStatus(`Impossible de rétablir le mode automatique : ${error?.message || "erreur inconnue"}`, true); } }); }
async function loadOrdersState() { if (!auth.currentUser || !els.ordersStateLabel || !els.ordersStateBadge) return; try { const snapshot = await getDoc(doc(db, "siteContent", "commandes")); const data = snapshot.exists() ? snapshot.data() : {}; const mode = data.modeManuel === "ouvert" || data.modeManuel === "ferme" ? data.modeManuel : "aucun"; updateOrdersStateUI(mode); } catch (error) { console.error("Impossible de lire l’état des commandes :", error); els.ordersStateLabel.textContent = "État indisponible"; els.ordersStateBadge.textContent = "Erreur de lecture"; els.ordersStateBadge.className = "admin-order-state admin-order-state-unknown"; } }
function updateOrdersStateUI(mode) {
  if (!els.ordersStateLabel || !els.ordersStateBadge) return;

  const labels = {
    ouvert: ["🟢 Commandes forcées ouvertes", "OUVERTES"],
    ferme: ["🔴 Commandes forcées fermées", "FERMÉES"],
    aucun: ["🕐 Commandes en mode automatique", "AUTOMATIQUE"]
  };

  const [label, badge] = labels[mode] || labels.aucun;

  els.ordersStateLabel.textContent = label;
  els.ordersStateBadge.textContent = badge;
  els.ordersStateBadge.className =
    `admin-order-state ${
      mode === "ferme"
        ? "admin-order-state-closed"
        : mode === "ouvert"
          ? "admin-order-state-open"
          : "admin-order-state-unknown"
    }`;

  const serviceBadge = document.querySelector("#dashboard-service-badge");
  const serviceSummary = document.querySelector("#dashboard-service-summary");
  const serviceDetails = document.querySelector("#dashboard-service-details");

  if (serviceBadge) {
    serviceBadge.textContent = badge;
  }

  if (serviceSummary) {
    serviceSummary.textContent =
      mode === "ouvert"
        ? "Les commandes sont actuellement forcées ouvertes."
        : mode === "ferme"
          ? "Les commandes sont actuellement forcées fermées."
          : "Les commandes suivent automatiquement les horaires définis.";
  }

  if (serviceDetails) {
    serviceDetails.innerHTML = "";

    const detail = document.createElement("div");
    detail.style.cssText =
      "display:flex;align-items:center;gap:.6rem;padding:.65rem 0;border-top:1px solid rgba(0,0,0,.08);";

    detail.innerHTML =
      mode === "aucun"
        ? "<span>🕐</span><span>Mode automatique actif</span>"
        : mode === "ouvert"
          ? "<span>🟢</span><span>Ouverture forcée active</span>"
          : "<span>🔴</span><span>Fermeture forcée active</span>";

    serviceDetails.appendChild(detail);
  }
}
function showOrderStatus(message, isError) { if (!els.ordersStatus) return; els.ordersStatus.textContent = message; els.ordersStatus.className = `admin-alert ${isError ? "admin-alert-error" : "admin-alert-success"}`; els.ordersStatus.hidden = false; }
function traduireErreur(code) { return { "auth/invalid-email": "adresse email invalide.", "auth/user-not-found": "aucun compte avec cet email.", "auth/wrong-password": "mot de passe incorrect.", "auth/invalid-credential": "identifiants incorrects.", "auth/too-many-requests": "trop de tentatives, réessayez plus tard." }[code] || "veuillez réessayer."; }
async function loadChefPresentation() { if (!els.chefPresentation) return; const fallback = "[Texte à compléter : présentation personnelle du chef — parcours, expériences, ce qui l'anime au quotidien.]"; els.chefPresentation.value = fallback; updateChefPresentationPreview(); setChefPresentationStatus(""); try { const snap = await getDoc(CHEF_PRESENTATION_REF); const texte = snap.exists() && typeof snap.data().texte === "string" ? snap.data().texte : ""; if (texte.trim()) { els.chefPresentation.value = texte; updateChefPresentationPreview(); } } catch (error) { console.error("Erreur de lecture Firestore de la présentation du chef :", error); setChefPresentationStatus("Impossible de charger le texte enregistré. Le texte actuel est conservé.", true); } }
async function saveChefPresentation() { if (!els.chefPresentation || !els.saveChefPresentationButton) return; const texte = els.chefPresentation.value; setChefPresentationStatus("Enregistrement en cours…"); els.saveChefPresentationButton.disabled = true; try { await setDoc(CHEF_PRESENTATION_REF, { texte, updatedAt: serverTimestamp() }, { merge: true }); setChefPresentationStatus("Présentation du chef enregistrée avec succès."); } catch (error) { console.error("Erreur Firestore lors de l'enregistrement de la présentation du chef :", error); setChefPresentationStatus(`Erreur lors de l'enregistrement : ${error?.message || "opération impossible"}`, true); } finally { els.saveChefPresentationButton.disabled = false; } }
function updateChefPresentationPreview() { if (!els.chefPresentationPreview || !els.chefPresentation) return; els.chefPresentationPreview.textContent = els.chefPresentation.value; els.chefPresentationPreview.hidden = !els.chefPresentation.value; }
function setChefPresentationStatus(message, isError = false) { if (!els.chefPresentationStatus) return; els.chefPresentationStatus.textContent = message; els.chefPresentationStatus.style.color = isError ? "#a33" : ""; }

function updateDashboardStockAlert(products) { const alert = document.querySelector("#dashboard-stock-alert"); const count = document.querySelector("#dashboard-stock-alert-count"); const summary = document.querySelector("#dashboard-stock-alert-summary"); const list = document.querySelector("#dashboard-stock-alert-list"); if (!alert || !count || !summary || !list) return; const activeProducts = products.filter((product) => product.actif !== false); const lowStock = activeProducts.filter((product) => { const stock = Number(product.stockDisponible || 0); const seuil = Number(product.seuilAlerte || 0); return seuil > 0 && stock > 0 && stock <= seuil; }).map((product) => ({ ...product, type: "low", stock: Number(product.stockDisponible || 0), seuil: Number(product.seuilAlerte || 0) })); const outOfStock = activeProducts.filter((product) => Number(product.stockDisponible || 0) <= 0).map((product) => ({ ...product, type: "out", stock: 0, seuil: Number(product.seuilAlerte || 0) })); const alerts = [...outOfStock, ...lowStock].sort((a, b) => a.stock - b.stock); if (!alerts.length) { alert.hidden = true; count.textContent = "0"; summary.textContent = "Aucun produit à surveiller"; list.innerHTML = ""; return; } alert.hidden = false; count.textContent = String(alerts.length); summary.textContent = alerts.length === 1 ? "1 produit nécessite votre attention" : `${alerts.length} produits nécessitent votre attention`; const visibleAlerts = alerts.slice(0, 5); list.innerHTML = visibleAlerts.map((product) => { const isOut = product.type === "out"; return `<div style="display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:0.65rem 0;border-top:1px solid rgba(0,0,0,0.08);"><div style="min-width:0;"><strong style="display:block;">${isOut ? "🔴" : "🟠"} ${escapeHtml(product.nom || "Produit sans nom")}</strong><small>${isOut ? "Rupture de stock" : `Stock disponible : ${product.stock} · Seuil : ${product.seuil}`}</small></div><span style="white-space:nowrap;font-weight:600;">${isOut ? "RUPTURE" : "STOCK FAIBLE"}</span></div>`; }).join(""); if (alerts.length > 5) list.insertAdjacentHTML("beforeend", `<small style="display:block;margin-top:0.75rem;font-weight:600;">+ ${alerts.length - 5} autre${alerts.length - 5 > 1 ? "s" : ""} alerte${alerts.length - 5 > 1 ? "s" : ""}</small>`); }
async function loadDashboardStats() {
  if (!auth.currentUser) return;

  try {
    const [
      commandesSnap,
      demandesSnap,
      devisSnap,
      facturesSnap,
      clientsSnap,
      produitsSnap,
      paiementsSnap,
      remboursementsSnap
    ] = await Promise.all([
      getDocs(collection(db, "commandes")),
      getDocs(collection(db, "demandes")),
      getDocs(collection(db, "devis")),
      getDocs(collection(db, "factures")),
      getDocs(collection(db, "clients")),
      getDocs(collection(db, "produits")),
      getDocs(collection(db, "paiements")),
      getDocs(collection(db, "remboursements"))
    ]);

    const commandes = commandesSnap.docs.map((item) => ({
      id: item.id,
      ...item.data()
    }));

    const demandes = demandesSnap.docs.map((item) => ({
      id: item.id,
      ...item.data()
    }));

    const devis = devisSnap.docs.map((item) => ({
      id: item.id,
      ...item.data()
    }));

    const factures = facturesSnap.docs.map((item) => ({
      id: item.id,
      ...item.data()
    }));

    const clients = clientsSnap.docs.map((item) => ({
      id: item.id,
      ...item.data()
    }));

    const products = produitsSnap.docs.map((item) => ({
      id: item.id,
      ...item.data()
    }));

    const paiements = paiementsSnap.docs.map((item) => ({
      id: item.id,
      ...item.data()
    }));

    const remboursements = remboursementsSnap.docs.map((item) => ({
      id: item.id,
      ...item.data()
    }));

    const activeProducts = products.filter((product) => product.actif !== false);

    const outOfStock = activeProducts.filter(
      (product) => Number(product.stockDisponible || 0) <= 0
    );

    const availableStock = activeProducts.reduce(
      (total, product) => total + Number(product.stockDisponible || 0),
      0
    );

    /*
     * FINANCE
     *
     * Source du CA réel :
     * paiements Stripe effectivement payés.
     *
     * Une commande catalogue et un paiement Commercial
     * arrivent tous deux dans cette collection.
     *
     * On ne recompte donc jamais une facture ou une commande
     * en parallèle : le paiement réussi est la source financière.
     */
    const paidPayments = paiements.filter(
      (paiement) =>
        String(paiement.provider || "").toLowerCase() === "stripe" &&
        String(paiement.statut || "").toLowerCase() === "paye"
    );

    const successfulRefunds = remboursements.filter(
      (remboursement) =>
        String(remboursement.provider || "").toLowerCase() === "stripe" &&
        String(remboursement.statut || "").toLowerCase() === "rembourse"
    );

    const refundAmount = (remboursement) =>
      Number(remboursement.montantCentimes || 0) / 100;

    const refundTotal = successfulRefunds.reduce(
      (total, remboursement) =>
        total + refundAmount(remboursement),
      0
    );

    const paymentAmount = (paiement) => {
      if (paiement.montant != null) {
        return Number(paiement.montant || 0);
      }

      if (paiement.montantCentimes != null) {
        return Number(paiement.montantCentimes || 0) / 100;
      }

      return 0;
    };

    const paymentDate = (paiement) => {
      const value =
        paiement.paidAt ||
        paiement.date ||
        paiement.createdAt ||
        paiement.updatedAt;

      if (!value) return null;

      if (typeof value === "object" && typeof value.toDate === "function") {
        return value.toDate();
      }

      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? null : date;
    };

    const grossRevenue = paidPayments.reduce(
      (total, paiement) => total + paymentAmount(paiement),
      0
    );

    const netRevenue = Math.max(0, grossRevenue - refundTotal);

    /*
     * Micro-BIC sans versement libératoire :
     * pour la vente de denrées, l'abattement forfaitaire est de 71 %.
     * La base imposable théorique correspond donc à 29 % du CA.
     *
     * Ce n'est PAS l'impôt réellement dû.
     */
    const taxableBase = netRevenue * 0.29;

    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth();

    const monthStart = new Date(currentYear, currentMonth, 1);
    const nextMonthStart = new Date(currentYear, currentMonth + 1, 1);

    const monthPayments = paidPayments.filter((paiement) => {
      const date = paymentDate(paiement);
      return date && date >= monthStart && date < nextMonthStart;
    });

    const monthRefunds = successfulRefunds.filter((remboursement) => {
      const value =
        remboursement.paidAt ||
        remboursement.date ||
        remboursement.createdAt ||
        remboursement.updatedAt;

      if (!value) return false;

      const date =
        typeof value === "object" && typeof value.toDate === "function"
          ? value.toDate()
          : new Date(value);

      return !Number.isNaN(date.getTime()) &&
        date >= monthStart &&
        date < nextMonthStart;
    });

    const monthGrossRevenue = monthPayments.reduce(
      (total, paiement) => total + paymentAmount(paiement),
      0
    );

    const monthRefundTotal = monthRefunds.reduce(
      (total, remboursement) =>
        total + refundAmount(remboursement),
      0
    );

    const monthRevenue = Math.max(
      0,
      monthGrossRevenue - monthRefundTotal
    );

    /*
     * Prévision :
     * rythme journalier réel du mois en cours.
     * On projette ce rythme sur le mois complet.
     */
    const elapsedDays = Math.max(
      1,
      Math.min(
        now.getDate(),
        Math.ceil((now - monthStart) / 86400000)
      )
    );

    const daysInMonth = Math.round(
      (nextMonthStart - monthStart) / 86400000
    );

    const dailyRunRate = monthRevenue / elapsedDays;
    const monthlyForecast = dailyRunRate * daysInMonth;

    /*
     * Potentiel commercial :
     * les devis qui ne sont pas encore payés.
     * Ce montant n'entre JAMAIS dans le CA réel.
     */
    const commercialPipeline = devis.reduce((total, devisItem) => {
      const status = String(devisItem.statut || "").toLowerCase();

      if (["paye", "annule", "refuse"].includes(status)) {
        return total;
      }

      const amount = Number(
        devisItem.total ??
        devisItem.montantTotal ??
        devisItem.totalTTC ??
        devisItem.montant ??
        0
      );

      return total + (Number.isFinite(amount) ? amount : 0);
    }, 0);

    const revenueFormatter = new Intl.NumberFormat("fr-FR", {
      style: "currency",
      currency: "EUR"
    });

    const formatEUR = (value) => revenueFormatter.format(
      Number.isFinite(Number(value)) ? Number(value) : 0
    );

    if (els.statOrders) {
      els.statOrders.textContent = String(commandes.length);
    }

    if (els.statDemandes) {
      els.statDemandes.textContent = String(demandes.length);
    }

    if (els.statDevis) {
      els.statDevis.textContent = String(devis.length);
    }

    if (els.statFactures) {
      els.statFactures.textContent = String(factures.length);
    }

    if (els.statClients) {
      els.statClients.textContent = String(clients.length);
    }

    if (els.statActiveProducts) {
      els.statActiveProducts.textContent = String(activeProducts.length);
    }

    if (els.statOutProducts) {
      els.statOutProducts.textContent = String(outOfStock.length);
    }

    if (els.statStock) {
      els.statStock.textContent = String(availableStock);
    }

    const revenueValue = document.querySelector("#dashboard-revenue-value");
    const revenueOrders = document.querySelector("#dashboard-revenue-orders");

    if (revenueValue) {
      revenueValue.textContent = formatEUR(netRevenue);
    }

    if (revenueOrders) {
      revenueOrders.innerHTML = `
        <strong>CA du mois : ${formatEUR(monthRevenue)}</strong>
        <br>
        Base imposable estimée : ${formatEUR(taxableBase)}
        <br>
        Prévision mensuelle : ${formatEUR(monthlyForecast)}
        <br>
        Potentiel devis : ${formatEUR(commercialPipeline)}
      `;
    }

    const revenueTitle = document.querySelector("#dashboard-revenue-title");

    if (revenueTitle) {
      revenueTitle.textContent = "CA encaissé";
    }

    const revenueDescription = document.querySelector(
      "#dashboard-revenue-card .lcc-panel-description"
    );

    if (revenueDescription) {
      revenueDescription.textContent =
        `${paidPayments.length} paiement(s) Stripe encaissé(s) · ` +
        `${formatEUR(refundTotal)} remboursé(s) · ` +
        `base imposable estimée à 29 %`;
    }

    updateDashboardStockAlert(products);

    if (els.dashboardStatus) {
      els.dashboardStatus.hidden = true;
    }
  } catch (error) {
    console.error(
      "Impossible de charger les indicateurs du tableau de bord :",
      error
    );

    [
      els.statOrders,
      els.statDemandes,
      els.statDevis,
      els.statFactures,
      els.statClients,
      els.statActiveProducts,
      els.statOutProducts,
      els.statStock
    ].forEach((element) => {
      if (element) element.textContent = "—";
    });

    const revenueValue = document.querySelector("#dashboard-revenue-value");
    const revenueOrders = document.querySelector("#dashboard-revenue-orders");

    if (revenueValue) {
      revenueValue.textContent = "—";
    }

    if (revenueOrders) {
      revenueOrders.textContent = "Finance indisponible actuellement";
    }

    if (els.dashboardStatus) {
      els.dashboardStatus.textContent =
        "Les indicateurs du tableau de bord ne sont pas disponibles actuellement.";
      els.dashboardStatus.hidden = false;
    }
  }
}
async function renderStocks() {
  if (!els.stocksTableBody || !auth.currentUser) return;

  els.stocksTableBody.innerHTML =
    '<tr><td colspan="7" class="muted">Chargement…</td></tr>';

  try {
    const snapshot = await getDocs(collection(db, "produits"));

    const products = snapshot.docs
      .map((item) => ({ id: item.id, ...item.data() }))
      .sort((a, b) => Number(a.ordre || 0) - Number(b.ordre || 0));

    if (!products.length) {
      els.stocksTableBody.innerHTML =
        '<tr><td colspan="7" class="muted">Aucun produit enregistré.</td></tr>';
      return;
    }

    els.stocksTableBody.innerHTML = "";

    products.forEach((product) => {
      const row = document.createElement("tr");

      const values = [
        product.nom || "Produit sans nom",
        Number(product.stockInitial || 0),
        Number(product.stockDisponible || 0),
        Number(product.stockReserve || 0),
        Number(product.stockVendu || 0),
        product.actif === false
          ? "Désactivé"
          : Number(product.stockDisponible || 0) <= 0
            ? "Rupture"
            : "Actif"
      ];

      values.forEach((value) => {
        const cell = document.createElement("td");
        cell.textContent = String(value);
        row.appendChild(cell);
      });

      const actionCell = document.createElement("td");

      if (product.typeProduit === "ingredientPersonnalisable") {
        const managedLabel = document.createElement("span");
        managedLabel.textContent = "Géré dans Desserts personnalisables";
        actionCell.appendChild(managedLabel);
      } else {
        const deleteButton = document.createElement("button");
        deleteButton.type = "button";
        deleteButton.className = "btn btn-secondary";
        deleteButton.textContent = "Supprimer";

        deleteButton.addEventListener("click", async () => {
          const confirmed = window.confirm(
            `Supprimer définitivement le stock « ${product.nom || "Produit sans nom"} » ?`
          );
          if (!confirmed) return;

          try {
            const latestSnapshot = await getDoc(doc(db, "produits", product.id));

            if (!latestSnapshot.exists()) {
              row.remove();
              return;
            }

            if (latestSnapshot.data().typeProduit === "ingredientPersonnalisable") {
              window.alert("Cet ingrédient doit être géré depuis Desserts personnalisables.");
              await renderStocks();
              return;
            }

            await deleteDoc(doc(db, "produits", product.id));
            row.remove();

            if (!els.stocksTableBody.children.length) {
              els.stocksTableBody.innerHTML =
                '<tr><td colspan="7" class="muted">Aucun produit enregistré.</td></tr>';
            }
          } catch (error) {
            console.error("Impossible de supprimer le stock :", error);
            window.alert(
              `Suppression impossible : ${error?.message || "erreur inconnue"}`
            );
          }
        });

        actionCell.appendChild(deleteButton);
      }

      row.appendChild(actionCell);

      els.stocksTableBody.appendChild(row);
    });
  } catch (error) {
    console.error("Impossible de charger les stocks :", error);
    els.stocksTableBody.innerHTML =
      '<tr><td colspan="7" class="muted">Impossible de charger les stocks.</td></tr>';
  }
}

function startDemandes() { if (!auth.currentUser || !els.requestsSection || demandesInitialized) return; demandesInitialized = true; demandesFilter = "all"; if (els.demandesRefresh) els.demandesRefresh.addEventListener("click", () => { void loadDemandes(); }); els.requestsSection.querySelectorAll("[data-demande-filter]").forEach((button) => button.addEventListener("click", () => { demandesFilter = button.dataset.demandeFilter || "all"; els.requestsSection.querySelectorAll("[data-demande-filter]").forEach((item) => item.classList.toggle("active", item === button)); renderDemandes(); })); if (els.demandeDetailClose) els.demandeDetailClose.addEventListener("click", closeDemandeDetail); if (els.demandeDetailSave) els.demandeDetailSave.addEventListener("click", () => { void saveDemandeStatus(); }); els.demandeDetailDelete?.addEventListener("click", () => { void deleteSelectedDemande(); }); if (els.qualificationSave) els.qualificationSave.addEventListener("click", () => { void saveDemandeQualification(); }); void loadDemandes(); }
function updateDashboardClientActivity(demandes) {
  const count = document.querySelector("#dashboard-client-activity-count");
  const summary = document.querySelector("#dashboard-client-activity-summary");
  const list = document.querySelector("#dashboard-client-activity-list");

  if (!count || !summary || !list) return;

  const rows = Array.isArray(demandes) ? demandes.slice(0, 5) : [];

  count.textContent = String(demandes.length);

  if (!demandes.length) {
    summary.textContent = "Aucune demande enregistrée.";
    list.innerHTML = "";
    return;
  }

  summary.textContent =
    demandes.length === 1
      ? "1 demande enregistrée dans l’activité client."
      : `${demandes.length} demandes enregistrées dans l’activité client.`;

  list.innerHTML = rows.map((demande) => {
    const client =
      demande.client && typeof demande.client === "object"
        ? demande.client
        : {};

    const nom =
      `${client.prenom || ""} ${client.nom || ""}`.trim() ||
      "Demande sans nom";

    const type = getDemandeTypeLabel(demande.type);
    const date = formatDate(demande.createdAt);

    return `<div style="display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:.65rem 0;border-top:1px solid rgba(0,0,0,.08);">
      <div style="min-width:0;">
        <strong style="display:block;">${escapeHtml(nom)}</strong>
        <small>${escapeHtml(type)} · ${escapeHtml(date)}</small>
      </div>
      <span style="white-space:nowrap;font-weight:600;">${escapeHtml(getDemandeStatusLabel(demande.statut))}</span>
    </div>`;
  }).join("");

  if (demandes.length > 5) {
    list.insertAdjacentHTML(
      "beforeend",
      `<small style="display:block;margin-top:.75rem;font-weight:600;">+ ${demandes.length - 5} autre${demandes.length - 5 > 1 ? "s" : ""}</small>`
    );
  }
}

async function loadDemandes() { if (!auth.currentUser || !els.demandesList) return; setDemandesState("loading"); try { const snap = await getDocs(collection(db, "demandes")); demandesCache = snap.docs.map((item) => ({ id: item.id, ...item.data() })).sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt)); if (els.demandesCount) els.demandesCount.textContent = String(demandesCache.length);
    updateDashboardClientActivity(demandesCache); renderDemandes(); setDemandesState(demandesCache.length ? "ready" : "empty"); } catch (error) { console.error("Impossible de charger les demandes :", error); setDemandesState("error", `Impossible de charger les demandes : ${error?.message || "erreur inconnue"}`); } }
function renderDemandes() { if (!els.demandesList) return; const rows = demandesCache.filter((demande) => { if (demandesFilter === "all") return true; if (demandesFilter === "particulier" || demandesFilter === "professionnel") { const client = demande.client && typeof demande.client === "object" ? demande.client : {}; return client.particulierProfessionnel === demandesFilter; } return normalizeDemandeStatus(demande.statut) === demandesFilter; }); els.demandesList.innerHTML = ""; if (!rows.length) { if (els.demandesEmpty) els.demandesEmpty.hidden = false; return; } if (els.demandesEmpty) els.demandesEmpty.hidden = true; rows.forEach((demande) => { const client = demande.client && typeof demande.client === "object" ? demande.client : {}; const profil = client.particulierProfessionnel === "professionnel" ? "Professionnel" : client.particulierProfessionnel === "particulier" ? "Particulier" : "Non renseigné"; const row = document.createElement("article"); row.className = "admin-order-row"; row.innerHTML = `<div class="admin-order-main"><div class="admin-order-title-line"><strong>${escapeHtml(`${client.prenom || ""} ${client.nom || ""}`.trim() || "Demande sans nom")}</strong><span class="admin-order-status">${escapeHtml(getDemandeStatusLabel(demande.statut))}</span></div><div class="admin-order-meta"><span>${escapeHtml(getDemandeTypeLabel(demande.type))}</span><span>${escapeHtml(profil)}</span><span>Événement : ${escapeHtml(getDemandeEventDate(demande) || "Non renseignée")}</span><span>${escapeHtml(demande.nombrePersonnes ? `${demande.nombrePersonnes} personne(s)` : "Personnes : non renseigné")}</span><span>Reçue : ${escapeHtml(formatDate(demande.createdAt))}</span></div></div><div class="admin-order-view"><button type="button" class="btn btn-secondary" data-demande-open="${escapeAttr(demande.id)}">Voir le détail</button></div>`; row.querySelector("[data-demande-open]").addEventListener("click", () => renderDemandeDetail(demande.id)); els.demandesList.appendChild(row); }); }
function renderDemandeDetail(id) { const demande = demandesCache.find((item) => item.id === id); if (!demande || !els.demandeDetailPanel) return; selectedDemandeId = id; if (els.demandeDetailTitle) els.demandeDetailTitle.textContent = `${getDemandeTypeLabel(demande.type)} — ${((demande.client || {}).prenom || "")} ${((demande.client || {}).nom || "")}`.trim(); if (els.demandeDetailContent) {
      els.demandeDetailContent.innerHTML = buildDemandeDetailHtml(demande);
      const saveClientButton = els.demandeDetailContent.querySelector("[data-demande-save-client]");
      if (saveClientButton) {
        saveClientButton.addEventListener("click", () => {
          void saveDemandeAsClient(demande.id);
        });
      }
    } if (els.demandeDetailStatus) els.demandeDetailStatus.value = normalizeDemandeStatus(demande.statut); const qualification = demande.qualification || {}; if (els.qualificationCategorie) els.qualificationCategorie.value = qualification.categorie || "a_qualifier"; if (els.qualificationSousCategorie) els.qualificationSousCategorie.value = qualification.sousCategorie || ""; if (els.qualificationPriorite) els.qualificationPriorite.value = qualification.priorite || "normale"; if (els.qualificationPotentiel) els.qualificationPotentiel.value = qualification.potentiel || "non_evalue"; if (els.qualificationBesoinPrecision) els.qualificationBesoinPrecision.checked = Boolean(qualification.besoinPrecision); if (els.qualificationCommentaire) els.qualificationCommentaire.value = qualification.commentaireInterne || ""; if (els.qualificationMessage) els.qualificationMessage.textContent = ""; if (els.demandeDetailMessage) els.demandeDetailMessage.textContent = ""; els.demandeDetailPanel.hidden = false; }
function buildDemandeDetailHtml(demande) { const rows = []; Object.entries(demande).forEach(([key, value]) => { if (key === "id" || value === undefined || value === null || value === "") return; appendDemandeDetailRows(rows, key, value); }); return `
      <div class="admin-order-detail-grid">${rows.join("")}</div>
      <div class="admin-form-actions" style="margin-top:1rem;">
        <button type="button" class="btn btn-primary" data-demande-save-client>
          Enregistrer client
        </button>
      </div>
    `; }
function appendDemandeDetailRows(rows, key, value) { if (value && typeof value === "object" && !Array.isArray(value) && typeof value.toMillis !== "function" && !(value instanceof Date)) { Object.entries(value).forEach(([childKey, childValue]) => { if (childValue !== undefined && childValue !== null && childValue !== "") appendDemandeDetailRows(rows, `${key}.${childKey}`, childValue); }); return; } const label = formatDemandeFieldLabel(key); const displayValue = key === "createdAt" ? formatDate(value) : formatDemandeValue(value); if (!displayValue) return; rows.push(`<div><span class="admin-detail-label">${escapeHtml(label)}</span><div style="white-space:pre-wrap;overflow-wrap:anywhere;">${escapeHtml(displayValue)}</div></div>`); }
function formatDemandeFieldLabel(key) { const labels = { type: "Type", statut: "Statut", createdAt: "Date de réception", updatedAt: "Dernière modification", prenom: "Prénom", nom: "Nom", telephone: "Téléphone", email: "Email", typePrestation: "Type de prestation", description: "Description du projet", dateEvenement: "Date de l’événement", dateSouhaitee: "Date souhaitée", heure: "Heure", heureDebut: "Heure de début", heureFin: "Heure de fin", duree: "Durée", nombrePersonnes: "Nombre de personnes", service: "Service", demande: "Demande", preferencesMenu: "Préférences menu", budget: "Budget", contraintesAlimentaires: "Contraintes alimentaires", precisionsContraintes: "Précisions contraintes", adresse: "Adresse", codePostal: "Code postal", ville: "Ville", besoinsParticuliers: "Besoins particuliers", informationsComplementaires: "Informations complémentaires", description: "Description", services: "Services", ordreComposition: "Ordre / composition", alimentsPrioriser: "Aliments à privilégier", alimentsEviter: "Aliments à éviter", allergies: "Allergies", equipements: "Équipements", informations: "Informations", client: "Client", projet: "Projet", lieu: "Lieu", repas: "Repas", preferences: "Préférences", cuisine: "Cuisine" }; const parts = String(key).split("."); return parts.map((part) => labels[part] || part.replace(/([A-Z])/g, " $1").replace(/^./, (letter) => letter.toUpperCase())).join(" · "); }
function formatDemandeValue(value) { if (Array.isArray(value)) return value.map((item) => typeof item === "object" ? JSON.stringify(item) : String(item)).join(", "); if (value instanceof Date) return formatDate(value); if (value && typeof value.toMillis === "function") return formatDate(value); return String(value); }
function getDemandeTypeLabel(type) { const labels = { traiteur: "Traiteur", chef_domicile: "Chef à domicile", demande_particuliere: "Demande particulière", accompagnement: "Accompagnement" }; return labels[type] || "Type non renseigné"; }
function getDemandeEventDate(demande) { return demande.dateEvenement || demande.dateSouhaitee || ""; }
function normalizeDemandeStatus(status) { const value = String(status || "").trim().toLowerCase(); return Object.prototype.hasOwnProperty.call(DEMANDE_STATUSES, value) ? value : "nouvelle"; }
function getDemandeStatusLabel(status) { return DEMANDE_STATUSES[normalizeDemandeStatus(status)]; }
function toMillis(value) { if (value === null || value === undefined || value === "") return 0; try { if (typeof value.toMillis === "function") { const millis = value.toMillis(); return Number.isFinite(millis) ? millis : 0; } if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : 0; if (typeof value === "number") return Number.isFinite(value) ? value : 0; if (typeof value === "object" && value.timestampValue) { const parsedTimestamp = Date.parse(String(value.timestampValue)); return Number.isFinite(parsedTimestamp) ? parsedTimestamp : 0; } if (typeof value === "object" && Number.isFinite(Number(value.seconds))) return Number(value.seconds) * 1000 + Math.floor(Number(value.nanoseconds || 0) / 1000000); const parsed = Date.parse(String(value)); return Number.isFinite(parsed) ? parsed : 0; } catch (_) { return 0; } }
function formatDate(value) { const millis = toMillis(value); if (!millis) return "Date inconnue"; try { return new Intl.DateTimeFormat("fr-FR", { dateStyle: "medium", timeStyle: "short" }).format(new Date(millis)); } catch (_) { return "Date inconnue"; } }
function setDemandesState(state, message = "") { if (els.demandesLoading) els.demandesLoading.hidden = state !== "loading"; if (els.demandesError) { els.demandesError.hidden = state !== "error"; els.demandesError.textContent = message; } if (els.demandesEmpty) els.demandesEmpty.hidden = state !== "empty"; if (els.demandesList) els.demandesList.hidden = state === "loading" || state === "error"; }
function closeDemandeDetail() { selectedDemandeId = null; if (els.demandeDetailPanel) els.demandeDetailPanel.hidden = true; }
async function saveDemandeQualification() { if (!auth.currentUser || !selectedDemandeId) return; const qualification = { categorie: els.qualificationCategorie?.value || "a_qualifier", sousCategorie: (els.qualificationSousCategorie?.value || "").trim(), priorite: els.qualificationPriorite?.value || "normale", potentiel: els.qualificationPotentiel?.value || "non_evalue", besoinPrecision: Boolean(els.qualificationBesoinPrecision?.checked), commentaireInterne: (els.qualificationCommentaire?.value || "").trim() }; if (els.qualificationSave) els.qualificationSave.disabled = true; if (els.qualificationMessage) els.qualificationMessage.textContent = "Enregistrement…"; try { await updateDoc(doc(db, "demandes", selectedDemandeId), { qualification, updatedAt: serverTimestamp() }); const local = demandesCache.find((item) => item.id === selectedDemandeId); if (local) local.qualification = qualification; if (els.qualificationMessage) els.qualificationMessage.textContent = "Qualification enregistrée."; } catch (error) { console.error("Impossible d’enregistrer la qualification :", error); if (els.qualificationMessage) els.qualificationMessage.textContent = `Impossible d’enregistrer la qualification : ${error?.message || "erreur inconnue"}`; } finally { if (els.qualificationSave) els.qualificationSave.disabled = false; } }
async function saveDemandeAsClient(id) {
  if (!auth.currentUser) return;

  const demande = demandesCache.find((item) => item.id === id);
  if (!demande) return;

  const client = demande.client || {};

  const prenom = String(client.prenom || demande.prenom || "").trim();
  const nom = String(client.nom || demande.nom || "").trim();
  const nomComplet = `${prenom} ${nom}`.trim();

  const email = String(
    client.email ||
    demande.email ||
    ""
  ).trim();

  const telephone = String(
    client.telephone ||
    demande.telephone ||
    ""
  ).trim();

  const adresseBase = String(
    client.adresse ||
    demande.adresse ||
    demande.lieu?.adresse ||
    ""
  ).trim();

  const codePostal = String(
    client.codePostal ||
    demande.codePostal ||
    demande.lieu?.codePostal ||
    ""
  ).trim();

  const ville = String(
    client.ville ||
    demande.ville ||
    demande.lieu?.ville ||
    ""
  ).trim();

  const adresse = [adresseBase, codePostal, ville]
    .filter(Boolean)
    .join(", ");

  if (!nomComplet) {
    alert("Impossible d’enregistrer le client : le nom du client est manquant.");
    return;
  }

  const button = els.demandeDetailContent?.querySelector("[data-demande-save-client]");
  if (button) button.disabled = true;

  try {
    await addDoc(collection(db, "clients"), {
      nom: nomComplet,
      email,
      telephone,
      adresse,
      notes: "",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });

    if (button) {
      button.textContent = "✓ Client enregistré";
      button.disabled = true;
    }

    if (els.demandeDetailMessage) {
      els.demandeDetailMessage.textContent = "✓ Client enregistré dans la base Clients.";
      els.demandeDetailMessage.hidden = false;
    }
  } catch (error) {
    console.error("Erreur lors de l’enregistrement du client :", error);

    if (button) button.disabled = false;

    alert(
      "Impossible d’enregistrer le client : " +
      (error?.message || "erreur inconnue")
    );
  }
}

async function deleteSelectedDemande() {
  if (!auth.currentUser || !selectedDemandeId) return;

  const demande = demandesCache.find((item) => item.id === selectedDemandeId);
  const client = demande?.client && typeof demande.client === "object"
    ? demande.client
    : {};

  const label =
    [client.prenom, client.nom].filter(Boolean).join(" ").trim()
    || selectedDemandeId;

  if (!window.confirm(`Supprimer définitivement la demande de ${label} ?\n\nCette action est irréversible.`)) {
    return;
  }

  if (els.demandeDetailDelete) {
    els.demandeDetailDelete.disabled = true;
  }

  if (els.demandeDetailMessage) {
    els.demandeDetailMessage.textContent = "Suppression…";
  }

  try {
    await deleteDoc(doc(db, "demandes", selectedDemandeId));

    const deletedId = selectedDemandeId;

    demandesCache = demandesCache.filter(
      (item) => item.id !== deletedId
    );

    selectedDemandeId = null;

    if (els.demandeDetailPanel) {
      els.demandeDetailPanel.hidden = true;
    }

    renderDemandes();

    if (els.demandesCount) {
      els.demandesCount.textContent = String(demandesCache.length);
    }
  } catch (error) {
    console.error("Erreur de suppression de la demande :", error);

    if (els.demandeDetailMessage) {
      els.demandeDetailMessage.textContent =
        `Impossible de supprimer la demande : ${error?.message || "erreur inconnue"}`;
    }
  } finally {
    if (els.demandeDetailDelete) {
      els.demandeDetailDelete.disabled = false;
    }
  }
}

async function saveDemandeStatus() { if (!auth.currentUser || !selectedDemandeId || !els.demandeDetailStatus) return; const status = normalizeDemandeStatus(els.demandeDetailStatus.value); if (!Object.prototype.hasOwnProperty.call(DEMANDE_STATUSES, status)) return; if (els.demandeDetailSave) els.demandeDetailSave.disabled = true; if (els.demandeDetailMessage) els.demandeDetailMessage.textContent = "Enregistrement…"; try { await updateDoc(doc(db, "demandes", selectedDemandeId), { statut: status, updatedAt: serverTimestamp() }); const local = demandesCache.find((item) => item.id === selectedDemandeId); if (local) local.statut = status; renderDemandes(); if (els.demandeDetailMessage) els.demandeDetailMessage.textContent = "Statut enregistré."; if (els.demandesCount) els.demandesCount.textContent = String(demandesCache.length); } catch (error) { console.error("Impossible d’enregistrer le statut de la demande :", error); if (els.demandeDetailMessage) els.demandeDetailMessage.textContent = `Impossible d’enregistrer le statut : ${error?.message || "erreur inconnue"}`; } finally { if (els.demandeDetailSave) els.demandeDetailSave.disabled = false; } }
function listValue(x) { return Array.isArray(x) ? x.join(", ") : x || ""; }
function escapeHtml(value) { return String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character])); }
function escapeAttr(value) { return escapeHtml(value); }

function startDevis() {
  if (!auth.currentUser) return;
  const section = document.querySelector("#quotes-section");
  if (!section) return;
  if (!devisInitialized) {
    devisInitialized = true;
    section.innerHTML = `<div class="admin-section-heading"><div><p class="admin-eyebrow">COMMERCIAL · PHASE 3</p><h2>Devis</h2><p class="muted">De la demande au suivi du devis, dans un seul espace.</p></div><div class="admin-orders-header-actions"><button id="devis-new-btn" type="button" class="btn btn-primary">＋ Créer un devis</button></div></div><div class="lcc-devis-steps"><span>Demande</span><b>→</b><span>Créer</span><b>→</b><span>Client</span><b>→</b><span>Prestations</span><b>→</b><span>Total</span><b>→</b><span>PDF</span><b>→</b><span>Envoi</span><b>→</b><span>Suivi</span></div><div id="devis-status" class="admin-alert" hidden></div><div class="lcc-devis-grid"><section class="admin-section lcc-devis-form"><div class="admin-section-heading compact"><div><p class="admin-eyebrow">CRÉATION</p><h3>Nouveau devis</h3></div><span id="devis-number" class="lcc-devis-number">Brouillon</span></div><div class="admin-form-grid"><label>Demande source<select id="devis-demande"><option value="">Sélectionner une demande…</option></select></label><label>Statut<select id="devis-statut"><option value="brouillon">Brouillon</option><option value="envoye">Envoyé</option><option value="accepte">Accepté</option><option value="refuse">Refusé</option><option value="expire">Expiré</option></select></label><label>Nom du client<input id="devis-client-nom" type="text"></label><label>Email<input id="devis-client-email" type="email"></label><label>Téléphone<input id="devis-client-telephone" type="tel"></label><label>Validité (jours)<input id="devis-validite" type="number" min="1" value="30"></label></div><div class="lcc-devis-subheading"><h4>Prestations</h4><button id="devis-add-line" type="button" class="btn btn-secondary">＋ Ajouter une prestation</button></div><div id="devis-lines"></div><div class="admin-form-grid lcc-devis-finance"><label>Remise (%)<input id="devis-remise" type="number" min="0" max="100" step="0.01" value="0"></label><label>Remise (€)<input id="devis-remise-euro" type="number" min="0" step="0.01" value="0"></label></div><label class="lcc-devis-full-label">Conditions<textarea id="devis-conditions" rows="5" placeholder="Conditions de prestation, règlement, annulation…"></textarea></label><div class="lcc-devis-total"><span>Total</span><strong id="devis-total">0,00 €</strong></div><div class="admin-form-actions"><button id="devis-save" type="button" class="btn btn-primary">Enregistrer le devis</button><button id="devis-pdf" type="button" class="btn btn-secondary">PDF / Imprimer</button><button id="devis-send" type="button" class="btn btn-secondary">Envoi par email</button></div></section><aside class="admin-section lcc-devis-tracking"><div class="admin-section-heading compact"><div><p class="admin-eyebrow">SUIVI</p><h3>Devis enregistrés</h3></div><button id="devis-refresh" type="button" class="btn btn-secondary">↻</button></div><div id="devis-list" class="lcc-devis-list"></div></aside></div><style>.lcc-devis-steps{display:flex;align-items:center;justify-content:center;gap:.65rem;flex-wrap:wrap;padding:.85rem 1rem;margin-bottom:1rem;background:var(--color-white);border:1px solid var(--color-border);border-radius:var(--radius-md);box-shadow:var(--shadow-card);font-size:.78rem;font-weight:700;color:var(--color-sage-dark)}.lcc-devis-steps b{color:var(--color-text-muted)}.lcc-devis-grid{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(280px,.7fr);gap:1rem}.lcc-devis-form,.lcc-devis-tracking{min-width:0}.lcc-devis-subheading{display:flex;align-items:center;justify-content:space-between;gap:1rem;margin:1.25rem 0 .75rem}.lcc-devis-subheading h4{margin:0;color:var(--color-sage-dark)}.lcc-devis-line{display:grid;grid-template-columns:minmax(0,1fr) 90px 120px 110px auto;gap:.5rem;align-items:center;margin-bottom:.55rem}.lcc-devis-line input{width:100%;box-sizing:border-box}.devis-line-total{font-weight:700;text-align:right}.lcc-devis-finance{margin-top:1rem}.lcc-devis-full-label{display:block;margin-top:1rem}.lcc-devis-full-label textarea{width:100%;box-sizing:border-box}.lcc-devis-total{display:flex;justify-content:space-between;align-items:center;margin:1rem 0;padding:1rem;background:var(--color-cream);border-radius:var(--radius-sm)}.lcc-devis-total strong{font-family:var(--font-display);font-size:1.8rem;color:var(--color-sage-dark)}.lcc-devis-number{font-size:.8rem;font-weight:700;color:var(--color-text-muted)}.lcc-devis-list{display:grid;gap:.55rem}.lcc-devis-list-item{display:grid;gap:.2rem;width:100%;text-align:left;padding:.8rem;border:1px solid var(--color-border);border-radius:12px;background:var(--color-white);cursor:pointer}.lcc-devis-list-item:hover{border-color:var(--color-sage-dark)}.lcc-devis-list-item small{color:var(--color-text-muted)}@media(max-width:900px){.lcc-devis-grid{grid-template-columns:1fr}.lcc-devis-line{grid-template-columns:1fr 80px 100px auto}.devis-line-total{grid-column:1/-1;text-align:left}.lcc-devis-line .devis-line-remove{grid-column:4;grid-row:1}.lcc-devis-steps{justify-content:flex-start}}@media(max-width:600px){.lcc-devis-line{grid-template-columns:1fr 1fr}.lcc-devis-line .devis-line-label{grid-column:1/-1}.lcc-devis-line .devis-line-remove{grid-column:2;grid-row:auto}.devis-line-total{grid-column:1}.lcc-devis-subheading{align-items:flex-start;flex-direction:column}}</style>`;
    document.querySelector("#devis-add-line")?.addEventListener("click", () => addDevisLine());
    document.querySelector("#devis-remise")?.addEventListener("input", updateDevisTotal);
    document.querySelector("#devis-remise-euro")?.addEventListener("input", updateDevisTotal);
    document.querySelector("#devis-save")?.addEventListener("click", () => void saveDevis());
    document.querySelector("#devis-pdf")?.addEventListener("click", printDevis);
    document.querySelector("#devis-send")?.addEventListener("click", sendDevis);
    document.querySelector("#devis-refresh")?.addEventListener("click", () => void loadDevisList());
    document.querySelector("#devis-new-btn")?.addEventListener("click", resetDevisForm);
    document.querySelector("#devis-demande")?.addEventListener("change", applyDevisDemande);
    addDevisLine();
  }
  void loadDevisDemandes();
  void loadDevisList();
}
function devisText(value) { return String(value ?? "").trim(); }
function devisMoney(value) { const n = Number(value); return Number.isFinite(n) ? Math.max(0, n) : 0; }
function addDevisLine(item = {}) { const container = document.querySelector("#devis-lines"); if (!container) return; const row = document.createElement("div"); row.className = "lcc-devis-line"; row.innerHTML = `<input class="devis-line-label" type="text" placeholder="Prestation" value="${escapeAttr(item.label || "")}"><input class="devis-line-qty" type="number" min="0" step="1" value="${Number(item.quantity || 1)}"><input class="devis-line-price" type="number" min="0" step="0.01" value="${Number(item.unitPrice || 0)}"><output class="devis-line-total">0,00 €</output><button type="button" class="btn btn-secondary devis-line-remove" aria-label="Supprimer la prestation">×</button>`; row.querySelectorAll("input").forEach((input) => input.addEventListener("input", updateDevisTotal)); row.querySelector(".devis-line-remove")?.addEventListener("click", () => { row.remove(); updateDevisTotal(); }); container.appendChild(row); updateDevisTotal(); }
function getDevisLines() { return Array.from(document.querySelectorAll(".lcc-devis-line")).map((row) => ({ label: devisText(row.querySelector(".devis-line-label")?.value), quantity: devisMoney(row.querySelector(".devis-line-qty")?.value), unitPrice: devisMoney(row.querySelector(".devis-line-price")?.value) })).filter((line) => line.label || line.unitPrice); }
function updateDevisTotal() { const lines = getDevisLines(); const subtotal = lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0); const pct = Math.min(100, Math.max(0, devisMoney(document.querySelector("#devis-remise")?.value))); const euro = Math.min(subtotal, devisMoney(document.querySelector("#devis-remise-euro")?.value)); const total = Math.max(0, subtotal - subtotal * pct / 100 - euro); document.querySelectorAll(".lcc-devis-line").forEach((row) => { const q = devisMoney(row.querySelector(".devis-line-qty")?.value); const p = devisMoney(row.querySelector(".devis-line-price")?.value); const out = row.querySelector(".devis-line-total"); if (out) out.textContent = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(q * p); }); const totalEl = document.querySelector("#devis-total"); if (totalEl) totalEl.textContent = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(total); return { subtotal, pct, euro, total, lines }; }
async function loadDevisDemandes() { const select = document.querySelector("#devis-demande"); if (!select || !auth.currentUser) return; try { const snap = await getDocs(collection(db, "demandes")); devisDemandes = snap.docs.map((item) => ({ id: item.id, ...item.data() })).sort((a,b) => toMillis(b.createdAt)-toMillis(a.createdAt)); const current = select.value; select.innerHTML = `<option value="">Sélectionner une demande…</option>`; devisDemandes.forEach((d) => { const c = d.client || {}; const name = `${c.prenom || ""} ${c.nom || ""}`.trim() || "Client sans nom"; const opt = document.createElement("option"); opt.value = d.id; opt.textContent = `${name} — ${d.type || "Demande"}${d.dateEvenement ? ` — ${d.dateEvenement}` : ""}`; select.appendChild(opt); }); if (current) select.value = current; } catch (error) { showDevisStatus(`Impossible de charger les demandes : ${error?.message || "erreur inconnue"}`, true); } }
function applyDevisDemande() { const id = document.querySelector("#devis-demande")?.value; const demande = devisDemandes.find((item) => item.id === id); if (!demande) return; devisSelectedId = id; const client = demande.client || {}; const set = (selector, value) => { const el = document.querySelector(selector); if (el) el.value = value || ""; }; set("#devis-client-nom", `${client.prenom || ""} ${client.nom || ""}`.trim()); set("#devis-client-email", client.email); set("#devis-client-telephone", client.telephone); const first = document.querySelector(".lcc-devis-line"); if (first && !first.querySelector(".devis-line-label")?.value) { const label = demande.projet?.typePrestation || demande.type || "Prestation"; first.querySelector(".devis-line-label").value = label; } updateDevisTotal(); }
function resetDevisForm() { devisSelectedId = null; devisCurrent = null; const demande = document.querySelector("#devis-demande"); if (demande) demande.value = ""; const status = document.querySelector("#devis-statut"); if (status) status.value = "brouillon"; ["#devis-client-nom","#devis-client-email","#devis-client-telephone","#devis-conditions"].forEach((selector) => { const el = document.querySelector(selector); if (el) el.value = ""; }); ["#devis-remise","#devis-remise-euro"].forEach((selector) => { const el = document.querySelector(selector); if (el) el.value = "0"; }); const lines = document.querySelector("#devis-lines"); if (lines) lines.innerHTML = ""; addDevisLine(); const number = document.querySelector("#devis-number"); if (number) number.textContent = "Brouillon"; updateDevisTotal(); }
function collectDevisForm() { const calc = updateDevisTotal(); return { demandeId: document.querySelector("#devis-demande")?.value || null, statut: document.querySelector("#devis-statut")?.value || "brouillon", client: { nom: devisText(document.querySelector("#devis-client-nom")?.value), email: devisText(document.querySelector("#devis-client-email")?.value), telephone: devisText(document.querySelector("#devis-client-telephone")?.value) }, prestations: calc.lines, sousTotal: calc.subtotal, remisePourcentage: calc.pct, remiseEuro: calc.euro, total: calc.total, conditions: devisText(document.querySelector("#devis-conditions")?.value), validiteJours: Math.max(1, Number(document.querySelector("#devis-validite")?.value || 30)), updatedAt: serverTimestamp() }; }
async function saveDevis() { if (!auth.currentUser) return; const payload = collectDevisForm(); if (!payload.client.nom && !payload.demandeId) { showDevisStatus("Sélectionnez une demande ou renseignez le client.", true); return; } const id = devisCurrent?.id || `DEV-${new Date().getFullYear()}-${Date.now().toString().slice(-6)}`; try { await setDoc(doc(db, "devis", id), { ...payload, createdAt: devisCurrent?.createdAt || serverTimestamp() }, { merge: true }); devisCurrent = { id, ...payload }; const number = document.querySelector("#devis-number"); if (number) number.textContent = id; showDevisStatus("Devis enregistré dans Firestore."); await loadDevisList(); } catch (error) { showDevisStatus(`Impossible d’enregistrer le devis : ${error?.message || "erreur inconnue"}`, true); } }
async function loadDevisList() { const list = document.querySelector("#devis-list"); if (!list || !auth.currentUser) return; try { const snap = await getDocs(collection(db, "devis")); const docs = snap.docs.map((item) => ({ id: item.id, ...item.data() })).sort((a,b) => toMillis(b.createdAt)-toMillis(a.createdAt)); list.innerHTML = ""; if (!docs.length) { list.innerHTML = `<div class="admin-empty-state compact"><span class="admin-empty-icon">▤</span><h3>Aucun devis</h3><p>Créez votre premier devis à partir d’une demande.</p></div>`; return; } docs.forEach((d) => {
      const row = document.createElement("div");
      row.className = "lcc-devis-list-item";

      const openButton = document.createElement("button");
      openButton.type = "button";
      openButton.className = "lcc-devis-list-open";
      openButton.innerHTML = `<strong>${escapeHtml(d.id)}</strong><span>${escapeHtml(d.client?.nom || "Client")}</span><small>${escapeHtml(d.statut || "brouillon")} · ${escapeHtml(formatDate(d.createdAt))} · ${escapeHtml(new Intl.NumberFormat("fr-FR",{style:"currency",currency:"EUR"}).format(Number(d.total || 0)))}</small>`;
      openButton.addEventListener("click", () => openDevis(d));

      const deleteButton = document.createElement("button");
      deleteButton.type = "button";
      deleteButton.className = "btn btn-danger lcc-devis-delete";
      deleteButton.textContent = "Supprimer";
      deleteButton.addEventListener("click", async (event) => {
        event.stopPropagation();

        if (!confirm(`Supprimer définitivement le devis ${d.id} ?\n\nCette action supprimera uniquement devis/${d.id}.`)) {
          return;
        }

        deleteButton.disabled = true;

        try {
          await deleteDoc(doc(db, "devis", d.id));

          if (devisCurrent?.id === d.id) {
            resetDevisForm();
          }

          showDevisStatus(`Devis ${d.id} supprimé.`);
          await loadDevisList();
        } catch (error) {
          deleteButton.disabled = false;
          showDevisStatus(`Impossible de supprimer le devis : ${error?.message || "erreur inconnue"}`, true);
        }
      });

      row.appendChild(openButton);
      row.appendChild(deleteButton);
      list.appendChild(row);
    }); } catch (error) { showDevisStatus(`Impossible de charger les devis : ${error?.message || "erreur inconnue"}`, true); } }
function openDevis(d) { devisCurrent = d; const set = (selector, value) => { const el = document.querySelector(selector); if (el) el.value = value ?? ""; }; const number = document.querySelector("#devis-number"); if (number) number.textContent = d.id; set("#devis-statut", d.statut || "brouillon"); set("#devis-client-nom", d.client?.nom); set("#devis-client-email", d.client?.email); set("#devis-client-telephone", d.client?.telephone); set("#devis-remise", d.remisePourcentage || 0); set("#devis-remise-euro", d.remiseEuro || 0); set("#devis-conditions", d.conditions || ""); const lines = document.querySelector("#devis-lines"); if (lines) lines.innerHTML = ""; (d.prestations || []).forEach((line) => addDevisLine(line)); if (!(d.prestations || []).length) addDevisLine(); const demande = document.querySelector("#devis-demande"); if (demande) demande.value = d.demandeId || ""; updateDevisTotal(); }
function printDevis() { if (!devisCurrent) { showDevisStatus("Enregistrez d’abord le devis avant de générer son PDF.", true); return; } window.print(); }
function sendDevis() { const email = document.querySelector("#devis-client-email")?.value.trim(); if (!email) { showDevisStatus("Aucune adresse email client n’est renseignée.", true); return; } const number = document.querySelector("#devis-number")?.textContent || "devis"; const subject = encodeURIComponent(`Devis ${number} — Le Carnet du Chef`); const body = encodeURIComponent(`Bonjour,\n\nVeuillez trouver votre devis ${number}.\n\nLe Carnet du Chef`); window.location.href = `mailto:${email}?subject=${subject}&body=${body}`; }
function showDevisStatus(message, isError = false) { const el = document.querySelector("#devis-status"); if (!el) return; el.textContent = message; el.className = `admin-alert ${isError ? "admin-alert-error" : "admin-alert-success"}`; el.hidden = false; }

function startFactures() {

  const documentSection = document.querySelector("#document-section");
  const facturesSection = document.querySelector("#factures-section");
  const encaissementsSection = document.querySelector("#encaissements-section");

  if (!documentSection || !facturesSection || !encaissementsSection) return;

  if (startFactures.initialized) {
    void loadFactures();
    return;
  }

  startFactures.initialized = true;

  documentSection.innerHTML = `
    <div class="admin-section-heading">
      <div>
        <p class="admin-eyebrow">Document</p>
        <h2>Document</h2>
        <p class="muted">Créer et gérer vos factures.</p>
      </div>
      <button id="facture-new" type="button" class="btn btn-primary">＋ Nouvelle facture</button>
    </div>

    <div id="factures-status" class="admin-alert" hidden aria-live="polite"></div>

    <section class="admin-section">
      <div class="admin-section-heading compact">
        <div>
          <p class="admin-eyebrow">Document</p>
          <h3 id="facture-editor-title">Nouvelle facture</h3>
        </div>
        <span id="facture-number" class="muted">Brouillon</span>
      </div>

      <div class="admin-form-grid">
        <label>Devis source<select id="facture-devis"><option value="">Sélectionner un devis…</option></select></label>
        <label>Statut<select id="facture-statut">
          <option value="impayee">Impayée</option>
          <option value="payee">Payée</option>
          <option value="annulee">Annulée</option>
          <option value="avoir">Avoir</option>
        </select></label>
        <label>Client<input id="facture-client" type="text"></label>
        <label>Email<input id="facture-email" type="email"></label>
        <label>Téléphone<input id="facture-telephone" type="tel"></label>
        <label>Date d’échéance<input id="facture-echeance" type="date"></label>
      </div>

      <div class="admin-section-heading compact" style="margin-top:1rem;">
        <h4>Prestations</h4>
        <button id="facture-add-line" type="button" class="btn btn-secondary">＋ Ajouter</button>
      </div>

      <div id="facture-lines"></div>

      <div class="admin-form-grid">
        <label>Remise (€)<input id="facture-remise" type="number" min="0" step="0.01" value="0"></label>
      </div>

      <label class="lcc-facture-full-label">Conditions<textarea id="facture-conditions" rows="5" placeholder="Conditions de règlement…"></textarea></label>

      <div class="lcc-facture-total">
        <span>Total</span>
        <strong id="facture-total">0,00 €</strong>
      </div>

      <div class="admin-form-actions">
        <button id="facture-save" type="button" class="btn btn-primary">Enregistrer</button>
        <button id="facture-pdf" type="button" class="btn btn-secondary">Télécharger / Imprimer</button>
        <button id="facture-send" type="button" class="btn btn-secondary">✉ Envoyer la facture</button>
        <button id="facture-payment-link" type="button" class="btn btn-primary">💳 Créer le lien Stripe</button>
        <button id="facture-payment-email" type="button" class="btn btn-secondary">✉ Envoyer le lien Stripe</button>
        <button id="facture-delete" type="button" class="btn btn-secondary">🗑 Supprimer</button>
      </div>
    </section>
  `;

  facturesSection.innerHTML = `
    <div class="admin-section-heading">
      <div>
        <p class="admin-eyebrow">Factures</p>
        <h2>Factures</h2>
        <p class="muted">Toutes les factures enregistrées.</p>
      </div>
      <div class="admin-orders-header-actions">
        <span class="admin-orders-total"><strong id="factures-total">0</strong> facture(s)</span>
        <button id="factures-refresh" type="button" class="btn btn-secondary">↻ Actualiser</button>
      </div>
    </div>

    <div class="admin-order-filters" role="toolbar" aria-label="Filtres des factures">
      <button type="button" class="admin-filter-btn active" data-facture-filter="all">Factures</button>
      <button type="button" class="admin-filter-btn" data-facture-filter="payee">Payées</button>
      <button type="button" class="admin-filter-btn" data-facture-filter="impayee">Impayées</button>
      <button type="button" class="admin-filter-btn" data-facture-filter="avoir">Avoirs</button>
      <button type="button" class="admin-filter-btn" data-facture-filter="history">Historique</button>
    </div>

    <div id="factures-list" class="lcc-factures-list"></div>
  `;

  encaissementsSection.innerHTML = `
    <div class="admin-section-heading">
      <div>
        <p class="admin-eyebrow">Encaissements</p>
        <h2>Encaissements</h2>
        <p class="muted">Chaque événement Stripe reste relié à sa facture.</p>
      </div>
      <div class="admin-orders-header-actions">
        <span class="admin-orders-total"><strong id="paiements-total">0</strong> paiement(s)</span>
        <button id="paiements-refresh" type="button" class="btn btn-secondary">↻ Actualiser</button>
      </div>
    </div>

    <div id="paiements-list" class="lcc-factures-list"></div>
    <div id="paiement-detail" class="admin-section" hidden style="margin-top:1rem;"></div>
  `;

  document.querySelector("#factures-refresh")?.addEventListener("click", () => void loadFactures());
  document.querySelector("#paiements-refresh")?.addEventListener("click", () => void loadFactures());
  document.querySelector("#facture-new")?.addEventListener("click", resetFactureForm);
  document.querySelector("#facture-add-line")?.addEventListener("click", () => addFactureLine());
  document.querySelector("#facture-remise")?.addEventListener("input", updateFactureTotal);
  document.querySelector("#facture-save")?.addEventListener("click", () => void saveFacture());
  document.querySelector("#facture-pdf")?.addEventListener("click", printFacture);
  document.querySelector("#facture-send")?.addEventListener("click", () => void sendFacture());
  document.querySelector("#facture-payment-link")?.addEventListener("click", () => void createFactureStripePayment());
  document.querySelector("#facture-payment-email")?.addEventListener("click", () => void sendFacturePaymentLink());
  document.querySelector("#facture-delete")?.addEventListener("click", () => void deleteFacture());
  document.querySelector("#facture-devis")?.addEventListener("change", applyFactureDevis);

  facturesSection.querySelectorAll("[data-facture-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      startFactures.filter = button.dataset.factureFilter || "all";
      facturesSection.querySelectorAll("[data-facture-filter]").forEach((item) => item.classList.toggle("active", item === button));
      void loadFactures();
    });
  });

  resetFactureForm();
  void loadFactureDevis();
  void loadFactures();
}

startFactures.initialized = false;
startFactures.filter = "all";
startFactures.current = null;
startFactures.devis = [];
startFactures.payments = [];
function factureMoney(value) { const n = Number(value); return Number.isFinite(n) ? Math.max(0, n) : 0; }
function factureText(value) { return String(value ?? "").trim(); }
function addFactureLine(item = {}) { const container = document.querySelector("#facture-lines"); if (!container) return; const row = document.createElement("div"); row.className = "lcc-facture-line"; row.innerHTML = `<input class="facture-line-label" type="text" placeholder="Prestation" value="${escapeAttr(item.label || "")}"><input class="facture-line-qty" type="number" min="0" step="1" value="${Number(item.quantity || 1)}"><input class="facture-line-price" type="number" min="0" step="0.01" value="${Number(item.unitPrice || 0)}"><output class="facture-line-total">0,00 €</output><button type="button" class="btn btn-secondary facture-line-remove">×</button>`; row.querySelectorAll("input").forEach((input) => input.addEventListener("input", updateFactureTotal)); row.querySelector(".facture-line-remove")?.addEventListener("click", () => { row.remove(); updateFactureTotal(); }); container.appendChild(row); updateFactureTotal(); }
function getFactureLines() { return Array.from(document.querySelectorAll(".lcc-facture-line")).map((row) => ({ label: factureText(row.querySelector(".facture-line-label")?.value), quantity: factureMoney(row.querySelector(".facture-line-qty")?.value), unitPrice: factureMoney(row.querySelector(".facture-line-price")?.value) })).filter((line) => line.label || line.unitPrice); }
function updateFactureTotal() { const lines = getFactureLines(); const subtotal = lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0); const remise = Math.min(subtotal, factureMoney(document.querySelector("#facture-remise")?.value)); const total = Math.max(0, subtotal - remise); document.querySelectorAll(".lcc-facture-line").forEach((row) => { const q = factureMoney(row.querySelector(".facture-line-qty")?.value); const p = factureMoney(row.querySelector(".facture-line-price")?.value); const out = row.querySelector(".facture-line-total"); if (out) out.textContent = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(q * p); }); const totalEl = document.querySelector("#facture-total"); if (totalEl) totalEl.textContent = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(total); return { subtotal, remise, total, lines }; }
async function loadFactureDevis() { const select = document.querySelector("#facture-devis"); if (!select || !auth.currentUser) return; try { const snap = await getDocs(collection(db, "devis")); startFactures.devis = snap.docs.map((item) => ({ id: item.id, ...item.data() })).filter((devis) => devis.statut === "accepte").sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt)); select.innerHTML = `<option value="">Sélectionner un devis accepté…</option>`; startFactures.devis.forEach((devis) => { const client = devis.client || {}; const total = factureMoney(devis.total); const option = document.createElement("option"); option.value = devis.id; option.textContent = `${devis.id} — ${client.nom || "Client"} — ${new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(total)}`; select.appendChild(option); }); } catch (error) { showFactureStatus(`Impossible de charger les devis : ${error?.message || "erreur inconnue"}`, true); } }
function applyFactureDevis() { const id = document.querySelector("#facture-devis")?.value; const devis = startFactures.devis.find((item) => item.id === id); if (!devis) return; startFactures.current = null; const set = (selector, value) => { const el = document.querySelector(selector); if (el) el.value = value ?? ""; }; const client = devis.client || {}; set("#facture-client", client.nom); set("#facture-email", client.email); set("#facture-telephone", client.telephone); set("#facture-conditions", devis.conditions || ""); const lines = document.querySelector("#facture-lines"); if (lines) lines.innerHTML = ""; (devis.prestations || []).forEach((line) => addFactureLine(line)); if (!(devis.prestations || []).length) addFactureLine({ label: "Prestation", quantity: 1, unitPrice: factureMoney(devis.total) }); const remise = document.querySelector("#facture-remise"); if (remise) remise.value = factureMoney(devis.remiseEuro || 0); updateFactureTotal(); }
function resetFactureForm() { startFactures.current = null; const title = document.querySelector("#facture-editor-title"); if (title) title.textContent = "Nouvelle facture"; const number = document.querySelector("#facture-number"); if (number) number.textContent = "Brouillon"; ["#facture-devis","#facture-client","#facture-email","#facture-telephone","#facture-conditions"].forEach((selector) => { const el = document.querySelector(selector); if (el) el.value = ""; }); const status = document.querySelector("#facture-statut"); if (status) status.value = "impayee"; const remise = document.querySelector("#facture-remise"); if (remise) remise.value = "0"; const echeance = document.querySelector("#facture-echeance"); if (echeance) { const date = new Date(); date.setDate(date.getDate() + 30); echeance.value = date.toISOString().slice(0, 10); } const lines = document.querySelector("#facture-lines"); if (lines) lines.innerHTML = ""; addFactureLine(); updateFactureTotal(); }
function collectFactureForm() { const calc = updateFactureTotal(); return { devisId: document.querySelector("#facture-devis")?.value || null, provider: "stripe", statut: document.querySelector("#facture-statut")?.value || "impayee", client: { nom: factureText(document.querySelector("#facture-client")?.value), email: factureText(document.querySelector("#facture-email")?.value), telephone: factureText(document.querySelector("#facture-telephone")?.value) }, prestations: calc.lines, sousTotal: calc.subtotal, remiseEuro: calc.remise, total: calc.total, conditions: factureText(document.querySelector("#facture-conditions")?.value), dateEcheance: document.querySelector("#facture-echeance")?.value || null, updatedAt: serverTimestamp() }; }
function nextFactureId() { return `FAC-${new Date().getFullYear()}-${Date.now().toString().slice(-6)}`; }
async function saveFacture() {
  if (!auth.currentUser) return;

  try {
    const payload = collectFactureForm();

    if (!payload.client.nom) {
      showFactureStatus("Renseignez le client avant d’enregistrer la facture.", true);
      return;
    }

    const id = startFactures.current?.id || nextFactureId();

    const history = Array.isArray(startFactures.current?.historique)
      ? startFactures.current.historique.map((item) => ({
          action: factureText(item?.action),
          statut: factureText(item?.statut),
          at: item?.at || new Date()
        }))
      : [];

    const entry = {
      action: startFactures.current ? "modification" : "creation",
      statut: payload.statut,
      at: new Date()
    };

    const documentData = {
      ...payload,
      createdAt: startFactures.current?.createdAt || serverTimestamp(),
      historique: [...history, entry]
    };

    showFactureStatus("Enregistrement de la facture…");

    await setDoc(
      doc(db, "factures", id),
      documentData,
      { merge: true }
    );

    startFactures.current = {
      id,
      ...payload,
      historique: [...history, entry]
    };

    const number = document.querySelector("#facture-number");
    if (number) number.textContent = id;

    const title = document.querySelector("#facture-editor-title");
    if (title) title.textContent = `Facture ${id}`;

    showFactureStatus(`Facture ${id} enregistrée avec succès.`);

    await loadFactures();
  } catch (error) {
    console.error("Erreur Firestore lors de l’enregistrement de la facture :", error);
    showFactureStatus(
      `Impossible d’enregistrer la facture : ${error?.message || "erreur inconnue"}`,
      true
    );
  }
}
async function loadFactures() {
  const list = document.querySelector("#factures-list");
  if (!list || !auth.currentUser) return;

  try {
    const [factureSnap, paiementSnap] = await Promise.all([
      getDocs(collection(db, "factures")),
      getDocs(collection(db, "paiements"))
    ]);

    const docs = factureSnap.docs
      .map((item) => ({ id: item.id, ...item.data() }))
      .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));

    const payments = paiementSnap.docs
      .map((item) => ({ id: item.id, ...item.data() }))
      .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));

    const total = document.querySelector("#factures-total");
    if (total) total.textContent = String(docs.length);

    const paymentTotal = document.querySelector("#paiements-total");
    if (paymentTotal) paymentTotal.textContent = String(payments.length);

    startFactures.payments = payments;
    renderFactures(docs);
    renderFacturePayments(payments, docs);
  } catch (error) {
    showFactureStatus(`Impossible de charger les données financières : ${error?.message || "erreur inconnue"}`, true);
  }
}

function openFacture(facture) {
  if (!facture || !facture.id) {
    showFactureStatus("Impossible d’ouvrir cette facture.", true);
    return;
  }

  startFactures.current = facture;

  const setValue = (selector, value) => {
    const element = document.querySelector(selector);
    if (element) element.value = value ?? "";
  };

  setValue("#facture-id", facture.id);
  setValue("#facture-devis", facture.devisId || "");
  setValue("#facture-statut", facture.statut || "impayee");
  setValue("#facture-client", facture.client?.nom || "");
  setValue("#facture-email", facture.client?.email || "");
  setValue("#facture-telephone", facture.client?.telephone || "");
  setValue("#facture-conditions", facture.conditions || "");
  setValue("#facture-echeance", facture.dateEcheance || "");

  const linesContainer = document.querySelector("#facture-lines");

  if (linesContainer) {
    linesContainer.innerHTML = "";

    (facture.prestations || []).forEach((line) => {
      addFactureLine({
        label: line.label || "",
        quantity: Number(line.quantity ?? 1),
        unitPrice: Number(line.unitPrice ?? 0)
      });
    });
  }

  updateFactureTotal();

  document.querySelector("#facture-form")?.scrollIntoView({
    behavior: "smooth",
    block: "start"
  });

  showFactureStatus(`Facture ${facture.id} sélectionnée.`);
}

function renderFactures(docs) {
  const list = document.querySelector("#factures-list");
  if (!list) return;

  const filtered = docs.filter((facture) => {
    const filter = startFactures.filter;
    if (filter === "all") return facture.statut !== "avoir";
    if (filter === "payee") return facture.statut === "payee";
    if (filter === "impayee") return facture.statut === "impayee" || facture.statut === "paiement_demande";
    if (filter === "avoir") return facture.statut === "avoir";
    return Array.isArray(facture.historique) && facture.historique.length > 0;
  });

  list.innerHTML = "";

  if (!filtered.length) {
    list.innerHTML = `<div class="admin-empty-state compact"><span class="admin-empty-icon">▧</span><h3>Aucune facture</h3><p>Aucun document ne correspond au filtre sélectionné.</p></div>`;
    return;
  }

  filtered.forEach((facture) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "lcc-facture-item";

    const labels = {
      payee: "Payée",
      impayee: "Impayée",
      paiement_demande: "Paiement demandé",
      annulee: "Annulée",
      avoir: "Avoir"
    };

    const badge =
      facture.statut === "payee"
        ? "lcc-facture-badge-payee"
        : facture.statut === "avoir"
          ? "lcc-facture-badge-avoir"
          : facture.statut === "annulee"
            ? "lcc-facture-badge-annulee"
            : "";

    item.innerHTML = `
      <strong>${escapeHtml(facture.id)}</strong>
      <span>${escapeHtml(facture.client?.nom || "Client sans nom")}</span>
      <span class="lcc-facture-badge ${badge}">${escapeHtml(labels[facture.statut] || "Impayée")}</span>
      <small>${escapeHtml(formatDate(facture.createdAt))} · ${escapeHtml(new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(factureMoney(Number(facture.total) > 0 ? facture.total : (Number(facture.totalCentimes || 0) / 100))))}</small>
    `;

    item.addEventListener("click", () => openFacture(facture));
    list.appendChild(item);
  });
}

function renderFacturePayments(payments, invoices) {
  const list = document.querySelector("#paiements-list");
  if (!list) return;

  list.innerHTML = "";

  if (!payments.length) {
    list.innerHTML = `<div class="admin-empty-state compact"><span class="admin-empty-icon">€</span><h3>Aucun paiement</h3><p>Aucun paiement enregistré pour le moment.</p></div>`;
    return;
  }

  payments.forEach((payment) => {
    const facture = invoices.find((item) => item.id === payment.factureId || (payment.commandeId && item.commandeId === payment.commandeId) || (payment.stripeInvoiceId && item.stripeInvoiceId === payment.stripeInvoiceId));
    const row = document.createElement("button");
    row.type = "button";
    row.className = "lcc-payment-row";

    const statusClass = payment.statut === "paye" || payment.statut === "valide"
      ? "lcc-payment-badge-paid"
      : "";

    row.innerHTML = `
      <div class="lcc-payment-main">
        <strong>${escapeHtml(payment.reference || payment.id || "Paiement")}</strong>
        <small>${escapeHtml(payment.client?.nom || payment.clientNom || "Client non renseigné")} · ${escapeHtml(payment.mode || "Stripe")} · ${escapeHtml(payment.date || formatDate(payment.createdAt || payment.paidAt))}</small>
        <span class="lcc-payment-badge ${statusClass}">${escapeHtml(payment.statut || "en_attente")}</span>
        <small>${facture ? `Facture liée : ${escapeHtml(facture.id)}` : payment.factureId ? `Facture liée : ${escapeHtml(payment.factureId)}` : "Aucune facture liée"}</small>
      </div>
      <strong>${escapeHtml(new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(factureMoney((Number(payment.montantCentimes || 0) / 100) || payment.montant || 0)))}</strong>
    `;

    row.addEventListener("click", () => openPaiementDetail(payment, facture));
    list.appendChild(row);
  });
}

function openPaiementDetail(payment, facture) {
  const detail = document.querySelector("#paiement-detail");
  if (!detail) return;

  const amount = (Number(payment.montantCentimes || 0) / 100) || Number(payment.montant || 0);

  detail.hidden = false;
  detail.innerHTML = `
    <div class="admin-section-heading compact">
      <div>
        <p class="admin-eyebrow">Détail du paiement</p>
        <h3>${escapeHtml(payment.reference || payment.id || "Paiement")}</h3>
      </div>
      <button type="button" class="btn btn-secondary" id="paiement-detail-close">Fermer</button>
    </div>

    <div class="admin-form-grid">
      <div><strong>Statut</strong><br>${escapeHtml(payment.statut || "en_attente")}</div>
      <div><strong>Montant</strong><br>${escapeHtml(new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(amount))}</div>
      <div><strong>Client</strong><br>${escapeHtml(payment.client?.nom || payment.clientNom || facture?.client?.nom || "Non renseigné")}</div>
      <div><strong>Stripe</strong><br>${escapeHtml(payment.stripePaymentIntentId || payment.stripeCheckoutSessionId || "—")}</div>
    </div>

    <div style="margin-top:1rem;padding:1rem;background:var(--color-cream);border-radius:12px;">
      <strong>Facture correspondante</strong><br>
      ${facture
        ? `<span>${escapeHtml(facture.id)} — ${escapeHtml(facture.client?.nom || "Client")} — ${escapeHtml(new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(factureMoney(facture.total)))}</span>
           <div style="margin-top:.75rem;"><button type="button" class="btn btn-primary" id="paiement-open-facture">Ouvrir la facture</button></div>`
        : `<span>La facture ${escapeHtml(payment.factureId || "liée")} n'est plus disponible.</span>`
      }
    </div>
  `;

  document.querySelector("#paiement-detail-close")?.addEventListener("click", () => {
    detail.hidden = true;
  });

  document.querySelector("#paiement-open-facture")?.addEventListener("click", () => {
    if (facture) openFacture(facture);
  });
}

async function createFactureStripePayment(factureId = null) {
  const id = factureId || startFactures.current?.id;

  if (!id) {
    showFactureStatus("Enregistrez d’abord la facture avant de créer son lien Stripe.", true);
    return null;
  }

  try {
    const currentUser = auth.currentUser;
    if (!currentUser) {
      throw new Error("Session administrateur expirée. Reconnectez-vous.");
    }
    const token = await currentUser.getIdToken();
    const response = await fetch("https://europe-west9-carnet-du-chef.cloudfunctions.net/createInvoicePayment", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ factureId: id })
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data.checkoutUrl) {
      throw new Error(data.message || data.error || "Impossible de créer le paiement Stripe.");
    }

    if (startFactures.current?.id === id) {
      startFactures.current = {
        ...startFactures.current,
        paiementId: data.paiementId || startFactures.current.paiementId,
        checkoutUrl: data.checkoutUrl
      };
    }

    showFactureStatus("Lien Stripe créé. Le paiement peut maintenant être effectué.");
    window.open(data.checkoutUrl, "_blank", "noopener");

    await loadFactures();
    return data;
  } catch (error) {
    showFactureStatus(error?.message || "Erreur Stripe.", true);
    return null;
  }
}

async function sendFacturePaymentLink() {
  const id = startFactures.current?.id;

  if (!id) {
    showFactureStatus("Enregistrez d’abord la facture avant d’envoyer le lien Stripe.", true);
    return;
  }

  try {
    const response = await fetch("https://europe-west9-carnet-du-chef.cloudfunctions.net/sendInvoicePaymentLink", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(auth.currentUser ? { Authorization: `Bearer ${await auth.currentUser.getIdToken()}` } : {})
      },
      body: JSON.stringify({ factureId: id })
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data.ok) {
      throw new Error(data.message || "Impossible d’envoyer le lien Stripe.");
    }

    showFactureStatus(`Lien Stripe envoyé à ${data.recipient}.`);
    await loadFactures();
  } catch (error) {
    showFactureStatus(error?.message || "Envoi du lien Stripe impossible.", true);
  }
}

async function buildFacturePdf() {
  if (!startFactures.current) {
    showFactureStatus("Enregistrez d’abord la facture avant de générer son PDF.", true);
    return;
  }

  try {
    const facture = startFactures.current;
    const module = await import("https://cdn.jsdelivr.net/npm/jspdf@4.2.1/+esm");
    const jsPDF = module.jsPDF || module.default?.jsPDF || module.default;

    if (!jsPDF) {
      throw new Error("Le générateur PDF est indisponible.");
    }

    const pdf = new jsPDF({
      orientation: "portrait",
      unit: "mm",
      format: "a4"
    });

    const pageWidth = 210;
    const pageHeight = 297;
    const margin = 18;
    const right = pageWidth - margin;

    const businessName = "Le Carnet du Chef";
    const businessAddress = "50 Rue Maréchal Foch";
    const businessCity = "42300 Roanne";
    const businessPhone = "07 45 71 04 53";
    const businessEmail = "lecarnetduchef@gmail.com";
    const businessSiret = "841 392 327 00034";

    const client = facture.client || {};
    const lines = Array.isArray(facture.prestations) ? facture.prestations : [];

    const money = (value) => {
      const amount = Number(value || 0);
      const fixed = amount.toFixed(2);
      const parts = fixed.split(".");
      const integer = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
      return `${integer},${parts[1]} EUR`;
    };

    const moneyFontSize = (value, base = 8) => {
      const length = money(value).length;
      if (length >= 15) return 6;
      if (length >= 13) return 6.5;
      if (length >= 11) return 7;
      return base;
    };

    const text = (value) => String(value ?? "").trim();

    const formatDate = (value) => {
      if (!value) return "";
      const date = value?.toDate ? value.toDate() : new Date(value);
      if (Number.isNaN(date.getTime())) return "";
      return date.toLocaleDateString("fr-FR");
    };

    let y = 20;

    // EN-TÊTE ENTREPRISE
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(20);
    pdf.text(businessName, margin, y);

    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(9);
    pdf.text(businessAddress, margin, y + 7);
    pdf.text(businessCity, margin, y + 12);
    pdf.text(`SIRET : ${businessSiret}`, margin, y + 17);
    pdf.text(`Tél. : ${businessPhone}`, margin, y + 22);
    pdf.text(businessEmail, margin, y + 27);

    // TITRE FACTURE
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(22);
    pdf.text("FACTURE", right, 25, { align: "right" });

    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(10);
    pdf.text(text(facture.id), right, 32, { align: "right" });

    if (facture.createdAt) {
      pdf.text(`Date : ${formatDate(facture.createdAt)}`, right, 38, { align: "right" });
    }

    if (facture.dateEcheance) {
      pdf.text(`Échéance : ${formatDate(facture.dateEcheance)}`, right, 44, { align: "right" });
    }

    // SÉPARATION
    pdf.line(margin, 55, right, 55);

    // CLIENT
    y = 68;
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(10);
    pdf.text("FACTURÉ À", margin, y);

    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(10);

    let clientY = y + 7;

    if (text(client.nom)) {
      pdf.text(text(client.nom), margin, clientY);
      clientY += 5;
    }

    if (text(client.email)) {
      pdf.text(text(client.email), margin, clientY);
      clientY += 5;
    }

    if (text(client.telephone)) {
      pdf.text(text(client.telephone), margin, clientY);
    }

    // TABLEAU DES PRESTATIONS
    y = 105;

    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(10);
    pdf.text("PRESTATIONS", margin, y);

    y += 8;

    const colDescription = margin;
    const colQty = 122;
    const colUnit = 157;
    const colTotal = right;

    pdf.setFontSize(8);
    pdf.setFont("helvetica", "bold");

    pdf.text("Description", colDescription, y);
    pdf.text("Qté", colQty, y, { align: "right" });
    pdf.text("Prix unitaire", colUnit, y, { align: "right" });
    pdf.text("Total", colTotal, y, { align: "right" });

    pdf.line(margin, y + 3, right, y + 3);

    y += 10;

    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(9);

    if (!lines.length) {
      pdf.text("Aucune prestation renseignée.", margin, y);
      y += 8;
    } else {
      for (const line of lines) {
        const description = text(
          line.label ||
          line.description ||
          line.libelle ||
          line.nom ||
          line.name ||
          "Prestation"
        );

        const quantity = Number(
          line.quantity ??
          line.quantite ??
          1
        );

        const unitPrice = Number(
          line.unitPrice ??
          line.prixUnitaire ??
          line.prix ??
          0
        );

        const total = quantity * unitPrice;

        const wrapped = pdf.splitTextToSize(description, 92);

        pdf.setFont("helvetica", "normal");
        pdf.setFontSize(8);
        pdf.text(wrapped, colDescription, y);

        pdf.setFontSize(8);
        pdf.text(String(quantity), colQty, y, { align: "right" });

        pdf.setFontSize(moneyFontSize(unitPrice));
        pdf.text(money(unitPrice), colUnit, y, { align: "right" });

        pdf.setFontSize(moneyFontSize(total));
        pdf.text(money(total), colTotal, y, { align: "right" });

        pdf.setFontSize(9);

        y += Math.max(6, wrapped.length * 5);

        if (y > 245) {
          pdf.addPage();
          y = 20;
        }
      }
    }

    pdf.line(margin, y + 2, right, y + 2);

    // TOTAUX
    y += 12;

    const subtotal = Number(facture.sousTotal || 0);
    const remise = Number(facture.remiseEuro || 0);
    const total = Number(facture.total || 0);

    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(10);

    pdf.text("Sous-total", 145, y, { align: "right" });
    pdf.text(money(subtotal), right, y, { align: "right" });

    if (remise > 0) {
      y += 7;
      pdf.text("Remise", 145, y, { align: "right" });
      pdf.text(`- ${money(remise)}`, right, y, { align: "right" });
    }

    y += 10;

    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(13);
    pdf.text("TOTAL À PAYER", 145, y, { align: "right" });

    pdf.setFontSize(moneyFontSize(total, 10));
    pdf.text(money(total), right, y, { align: "right" });

    pdf.setFontSize(10);

    // CONDITIONS
    y += 18;

    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(10);
    pdf.text("CONDITIONS DE RÈGLEMENT", margin, y);

    y += 7;

    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(9);

    const conditions = text(facture.conditions);

    if (conditions) {
      const wrappedConditions = pdf.splitTextToSize(conditions, pageWidth - (margin * 2));
      pdf.text(wrappedConditions, margin, y);
      y += wrappedConditions.length * 5;
    } else {
      pdf.text("Paiement par lien sécurisé Stripe.", margin, y);
      y += 5;
    }

    // RÉFÉRENCE DEVIS
    if (facture.devisId) {
      y += 7;
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(8);
      pdf.text(`Devis source : ${facture.devisId}`, margin, y);
    }

    // PIED DE PAGE
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(8);
    pdf.text(
      "Le Carnet du Chef · 50 Rue Maréchal Foch · 42300 Roanne",
      pageWidth / 2,
      pageHeight - 15,
      { align: "center" }
    );

    pdf.text(
      `SIRET ${businessSiret} · ${businessPhone} · ${businessEmail}`,
      pageWidth / 2,
      pageHeight - 10,
      { align: "center" }
    );

    const filename = `${text(facture.id) || "facture"}-Le-Carnet-du-Chef.pdf`;

    return {
      pdf,
      filename
    };
  } catch (error) {
    console.error("Erreur génération PDF facture :", error);
    throw error;
  }
}

async function printFacture() {
  try {
    const result = await buildFacturePdf();

    if (!result?.pdf) {
      throw new Error("Impossible de générer le PDF de la facture.");
    }

    result.pdf.save(result.filename);

    showFactureStatus(
      `PDF de la facture ${text(startFactures.current?.id)} généré avec succès.`
    );
  } catch (error) {
    console.error("Erreur génération PDF facture :", error);
    showFactureStatus(
      error?.message || "Impossible de générer le PDF de la facture.",
      true
    );
  }
}

async function sendFacture() {
  if (!startFactures.current?.id) {
    showFactureStatus("Enregistrez d’abord la facture avant de l’envoyer.", true);
    return;
  }

  try {
    showFactureStatus("Génération du PDF et préparation de l’envoi…");

    const result = await buildFacturePdf();

    if (!result?.pdf) {
      throw new Error("Impossible de générer le PDF de la facture.");
    }

    const blob = result.pdf.output("blob");

    const pdfBase64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();

      reader.onloadend = () => {
        const dataUrl = String(reader.result || "");
        const base64 = dataUrl.split(",")[1];

        if (!base64) {
          reject(new Error("Impossible de récupérer le contenu du PDF."));
          return;
        }

        resolve(base64);
      };

      reader.onerror = () => {
        reject(new Error("Impossible de lire le PDF généré."));
      };

      reader.readAsDataURL(blob);
    });

    const response = await fetch(
      "https://europe-west9-carnet-du-chef.cloudfunctions.net/sendInvoiceEmail",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(auth.currentUser
            ? {
                Authorization: `Bearer ${await auth.currentUser.getIdToken()}`
              }
            : {})
        },
        body: JSON.stringify({
          factureId: startFactures.current.id,
          pdfBase64
        })
      }
    );

    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data.ok) {
      throw new Error(
        data.message || "Impossible d’envoyer la facture."
      );
    }

    showFactureStatus(`Facture envoyée à ${data.recipient}.`);
  } catch (error) {
    console.error("Erreur envoi facture :", error);
    showFactureStatus(
      error?.message || "Envoi de la facture impossible.",
      true
    );
  }
}

async function deleteFacture() {
  const facture = startFactures.current;

  if (!facture?.id) {
    showFactureStatus("Sélectionnez une facture à supprimer.", true);
    return;
  }

  const linkedPaidPayments = (startFactures.payments || []).filter(
    (payment) =>
      payment.factureId === facture.id &&
      String(payment.statut || payment.status || "").toLowerCase() === "paye"
  );

  if (linkedPaidPayments.length) {
    showFactureStatus(
      "Cette facture possède un paiement déjà encaissé. Elle ne peut pas être supprimée afin de préserver l’historique financier.",
      true
    );
    return;
  }

  if (!window.confirm(`Supprimer définitivement la facture ${facture.id} ?`)) return;

  try {
    await deleteDoc(doc(db, "factures", facture.id));
    showFactureStatus(`Facture ${facture.id} supprimée.`);
    resetFactureForm();
    await loadFactures();
  } catch (error) {
    showFactureStatus(`Suppression impossible : ${error?.message || "erreur inconnue"}`, true);
  }
}

function showFactureStatus(message, isError = false) { const el = document.querySelector("#factures-status"); if (!el) return; el.textContent = message; el.className = `admin-alert ${isError ? "admin-alert-error" : "admin-alert-success"}`; el.hidden = false; }
