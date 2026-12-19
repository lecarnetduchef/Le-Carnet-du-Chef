import { auth, db, FIREBASE_READY } from "../js/firebase-init.js";
import { doc, getDoc, setDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";

const COMMANDES_REF = doc(db, "siteContent", "commandes");
const DEFAULTS = {
  modeManuel: "auto",
  limiteDejeuner: "11:30",
  limiteDiner: "20:00",
  fermetureManuelleGlobale: false,
  fermetureManuelleDejeuner: false,
  fermetureManuelleDiner: false,
  fermetureExceptionnelle: { active: false, motif: "", dateDebut: null, dateFin: null },
  horairesOffres: {
    petitDejeuner: { debut: "08:00", fin: "10:00" },
    brunch: { debut: "09:00", fin: "13:00" },
    fromages: { debut: "17:00", fin: "20:00" }
  },
  joursOffres: {
    formule: [1, 2, 3, 4, 5, 6, 7],
    "petit-dejeuner": [1, 2, 3, 4, 5],
    brunch: [7],
    box: [1, 2, 3, 4, 5, 6, 7],
    fromages: [1, 2, 3, 4, 5, 6, 7]
  },
  joursReposActive: false,
  joursRepos: []
};

let joursRepos = [];

const DAY_OPTIONS = [
  [1, "Lundi"],
  [2, "Mardi"],
  [3, "Mercredi"],
  [4, "Jeudi"],
  [5, "Vendredi"],
  [6, "Samedi"],
  [7, "Dimanche"]
];

function renderDayCheckboxes(type) {
  return DAY_OPTIONS.map(([value, label]) => `
    <label class="admin-checkbox">
      <input type="checkbox" data-jour-offre="${type}" value="${value}">
      ${label}
    </label>
  `).join("");
}

function renderJoursRepos() {
  const e = elements();
  if (!e.joursReposList) return;

  if (!joursRepos.length) {
    e.joursReposList.innerHTML = '<p class="muted">Aucun jour de repos planifié.</p>';
    return;
  }

  e.joursReposList.innerHTML = joursRepos
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((item) => `
      <div class="admin-list-item">
        <strong>${item.date}</strong>
        ${item.motif ? ` — ${item.motif}` : ""}
        <button type="button" class="btn btn-secondary" data-remove-jour-repos="${item.date}">
          Supprimer
        </button>
      </div>
    `)
    .join("");

  e.joursReposList.querySelectorAll("[data-remove-jour-repos]").forEach((button) => {
    button.addEventListener("click", () => {
      const date = button.dataset.removeJourRepos;
      joursRepos = joursRepos.filter((item) => item.date !== date);
      renderJoursRepos();
    });
  });
}

function setJoursReposVisibility() {
  const e = elements();
  const visible = e.joursReposActive?.checked === true;

  if (e.joursReposDate) e.joursReposDate.disabled = !visible;
  if (e.joursReposMotif) e.joursReposMotif.disabled = !visible;
  if (e.joursReposAdd) e.joursReposAdd.disabled = !visible;
  if (e.joursReposList) e.joursReposList.style.opacity = visible ? "1" : "0.55";
}

function ensureUI() {
  if (document.querySelector("#commandes-config-section")) return;
  const settings = document.querySelector("#commandes-config-host") || document.querySelector("#settings-section");
  if (!settings) return;
  const section = document.createElement("section");
  section.id = "commandes-config-section";
  section.className = "admin-section admin-section-inner";
  section.hidden = false;
  section.innerHTML = `
    <div class="admin-section-heading compact"><div><p class="admin-eyebrow">SOURCE SERVEUR</p><h3>Horaires et fermetures des commandes</h3></div></div>
    <div class="admin-alert"><strong>Ces paramètres sont appliqués côté serveur avant tout accès au paiement.</strong><p>Une fermeture n'annule jamais les commandes déjà payées.</p></div>
    <form id="commandes-config-form">
      <div class="admin-form-grid">
        <div class="form-field admin-field-full"><label for="commandes-mode-manuel">État des commandes</label><select id="commandes-mode-manuel"><option value="auto">Automatique — respecter les horaires</option><option value="ouvert">Ouvert manuellement</option><option value="ferme">Fermé manuellement</option></select></div>
        <div class="form-field admin-field-full"><label for="commandes-mode-reception">Mode de réception catalogue</label><select id="commandes-mode-reception"><option value="tous">Retrait + livraison</option><option value="livraison">Livraison uniquement</option></select></div>
        <div class="form-field"><label for="commandes-limite-dejeuner">Limite déjeuner</label><input id="commandes-limite-dejeuner" type="time" required></div>
        <div class="form-field"><label for="commandes-limite-diner">Limite dîner</label><input id="commandes-limite-diner" type="time" required></div>
      </div>

      <div class="admin-section-heading compact">
        <div><p class="admin-eyebrow">RETRAIT ET LIVRAISON</p><h3>Créneaux de réception</h3></div></div>
      <div class="admin-form-grid">
        <div class="form-field"><label for="commandes-dejeuner-retrait-debut">Retrait déjeuner — début</label><input id="commandes-dejeuner-retrait-debut" type="time" required></div>
        <div class="form-field"><label for="commandes-dejeuner-retrait-fin">Retrait déjeuner — fin</label><input id="commandes-dejeuner-retrait-fin" type="time" required></div>
        <div class="form-field"><label for="commandes-dejeuner-livraison-debut">Livraison déjeuner — début</label><input id="commandes-dejeuner-livraison-debut" type="time" required></div>
        <div class="form-field"><label for="commandes-dejeuner-livraison-fin">Livraison déjeuner — fin</label><input id="commandes-dejeuner-livraison-fin" type="time" required></div>
        <div class="form-field"><label for="commandes-soir-retrait-debut">Retrait soir — début</label><input id="commandes-soir-retrait-debut" type="time" required></div>
        <div class="form-field"><label for="commandes-soir-retrait-fin">Retrait soir — fin</label><input id="commandes-soir-retrait-fin" type="time" required></div>
        <div class="form-field"><label for="commandes-soir-livraison-debut">Livraison soir — début</label><input id="commandes-soir-livraison-debut" type="time" required></div>
        <div class="form-field"><label for="commandes-soir-livraison-fin">Livraison soir — fin</label><input id="commandes-soir-livraison-fin" type="time" required></div>
      </div>
      <div class="admin-section-heading compact">
        <div><p class="admin-eyebrow">OFFRES SPÉCIFIQUES</p><h3>Horaires de commande</h3></div>
      </div>
      <div class="admin-form-grid">
        <div class="form-field"><label for="commandes-petit-dejeuner-debut">Petit Déjeuner — début</label><input id="commandes-petit-dejeuner-debut" type="time" required></div>
        <div class="form-field"><label for="commandes-petit-dejeuner-fin">Petit Déjeuner — fin</label><input id="commandes-petit-dejeuner-fin" type="time" required></div>
        <div class="form-field"><label for="commandes-brunch-debut">Brunch — début</label><input id="commandes-brunch-debut" type="time" required></div>
        <div class="form-field"><label for="commandes-brunch-fin">Brunch — fin</label><input id="commandes-brunch-fin" type="time" required></div>
        <div class="form-field"><label for="commandes-fromages-debut">Plateaux de fromages — début</label><input id="commandes-fromages-debut" type="time" required></div>
        <div class="form-field"><label for="commandes-fromages-fin">Plateaux de fromages — fin</label><input id="commandes-fromages-fin" type="time" required></div>
      </div>
      <div class="admin-section-heading compact">
        <div><p class="admin-eyebrow">JOURS AUTORISÉS</p><h3>Jours de commande par type d’offre</h3></div>
      </div>

      <div class="admin-form-grid">
        <div class="form-field admin-field-full">
          <strong>Formules classiques</strong>
          <div class="admin-checkboxes">${renderDayCheckboxes("formule")}</div>
        </div>
        <div class="form-field admin-field-full">
          <strong>Petit Déjeuner</strong>
          <div class="admin-checkboxes">${renderDayCheckboxes("petit-dejeuner")}</div>
        </div>
        <div class="form-field admin-field-full">
          <strong>Brunch</strong>
          <div class="admin-checkboxes">${renderDayCheckboxes("brunch")}</div>
        </div>
        <div class="form-field admin-field-full">
          <strong>Box</strong>
          <div class="admin-checkboxes">${renderDayCheckboxes("box")}</div>
        </div>
        <div class="form-field admin-field-full">
          <strong>Plateaux de fromages</strong>
          <div class="admin-checkboxes">${renderDayCheckboxes("fromages")}</div>
        </div>
      </div>

      <div class="admin-section-heading compact">
        <div><p class="admin-eyebrow">REPOS PLANIFIÉS</p><h3>Jours de repos</h3></div>
      </div>

      <div class="admin-checkboxes">
        <label class="admin-checkbox">
          <input id="commandes-jours-repos-active" type="checkbox">
          Activer les jours de repos planifiés
        </label>
      </div>

      <div class="admin-form-grid">
        <div class="form-field">
          <label for="commandes-jours-repos-date">Date de repos</label>
          <input id="commandes-jours-repos-date" type="date">
        </div>
        <div class="form-field">
          <label for="commandes-jours-repos-motif">Motif</label>
          <input id="commandes-jours-repos-motif" type="text" maxlength="120" placeholder="Repos">
        </div>
        <div class="form-field admin-field-full">
          <button id="commandes-jours-repos-add" type="button" class="btn btn-secondary">
            Ajouter ce jour de repos
          </button>
        </div>
        <div class="form-field admin-field-full">
          <div id="commandes-jours-repos-list"></div>
        </div>
      </div>

      <div class="admin-checkboxes">
        <label class="admin-checkbox"><input id="commandes-fermeture-globale" type="checkbox"> Fermeture manuelle globale</label>
        <label class="admin-checkbox"><input id="commandes-fermeture-dejeuner" type="checkbox"> Fermeture manuelle déjeuner</label>
        <label class="admin-checkbox"><input id="commandes-fermeture-diner" type="checkbox"> Fermeture manuelle dîner</label>
        <label class="admin-checkbox"><input id="commandes-fermeture-exceptionnelle" type="checkbox"> Fermeture exceptionnelle active</label>
      </div>
      <div class="admin-form-grid">

<div class="form-field admin-field-full"><label for="commandes-fermeture-motif">Motif / message</label><textarea id="commandes-fermeture-motif" rows="3"></textarea></div>
        <div class="form-field"><label for="commandes-fermeture-date-debut">Date début</label><input id="commandes-fermeture-date-debut" type="date"></div>
        <div class="form-field"><label for="commandes-fermeture-date-fin">Date fin</label><input id="commandes-fermeture-date-fin" type="date"></div>
      </div>
      <div class="admin-form-actions"><button id="commandes-config-save" type="submit" class="btn btn-primary">Enregistrer les paramètres</button><span id="commandes-config-status" class="muted" aria-live="polite"></span></div>
    </form>`;
  settings.appendChild(section);
}

function elements() {
  return {
    section: document.querySelector("#commandes-config-section"),
    form: document.querySelector("#commandes-config-form"),
    modeManuel: document.querySelector("#commandes-mode-manuel"),
    modeReception: document.querySelector("#commandes-mode-reception"),
    limiteDejeuner: document.querySelector("#commandes-limite-dejeuner"),
    limiteDiner: document.querySelector("#commandes-limite-diner"),
    dejeunerRetraitDebut: document.querySelector("#commandes-dejeuner-retrait-debut"),
    dejeunerRetraitFin: document.querySelector("#commandes-dejeuner-retrait-fin"),
    dejeunerLivraisonDebut: document.querySelector("#commandes-dejeuner-livraison-debut"),
    dejeunerLivraisonFin: document.querySelector("#commandes-dejeuner-livraison-fin"),
    soirRetraitDebut: document.querySelector("#commandes-soir-retrait-debut"),
    soirRetraitFin: document.querySelector("#commandes-soir-retrait-fin"),
    soirLivraisonDebut: document.querySelector("#commandes-soir-livraison-debut"),
    soirLivraisonFin: document.querySelector("#commandes-soir-livraison-fin"),
    petitDejeunerDebut: document.querySelector("#commandes-petit-dejeuner-debut"),
    petitDejeunerFin: document.querySelector("#commandes-petit-dejeuner-fin"),
    brunchDebut: document.querySelector("#commandes-brunch-debut"),
    brunchFin: document.querySelector("#commandes-brunch-fin"),
    fromagesDebut: document.querySelector("#commandes-fromages-debut"),
    fromagesFin: document.querySelector("#commandes-fromages-fin"),
    fermetureGlobale: document.querySelector("#commandes-fermeture-globale"),
    fermetureDejeuner: document.querySelector("#commandes-fermeture-dejeuner"),
    fermetureDiner: document.querySelector("#commandes-fermeture-diner"),
    fermetureExceptionnelle: document.querySelector("#commandes-fermeture-exceptionnelle"),
    joursOffres: document.querySelectorAll("[data-jour-offre]"),
    joursReposActive: document.querySelector("#commandes-jours-repos-active"),
    joursReposDate: document.querySelector("#commandes-jours-repos-date"),
    joursReposMotif: document.querySelector("#commandes-jours-repos-motif"),
    joursReposAdd: document.querySelector("#commandes-jours-repos-add"),
    joursReposList: document.querySelector("#commandes-jours-repos-list"),
    motif: document.querySelector("#commandes-fermeture-motif"),
    dateDebut: document.querySelector("#commandes-fermeture-date-debut"),
    dateFin: document.querySelector("#commandes-fermeture-date-fin"),
    status: document.querySelector("#commandes-config-status"),
    saveButton: document.querySelector("#commandes-config-save")
  };
}


async function setServiceClosure(field, closed, service) {
  const status = document.querySelector("#orders-status");
  const buttons = [

  e.fermetureExceptionnelle.addEventListener("change", setExceptionnelleVisibility);
  e.joursReposActive.addEventListener("change", setJoursReposVisibility);

  e.joursReposAdd.addEventListener("click", () => {
    const date = e.joursReposDate.value;
    const motif = e.joursReposMotif.value.trim();

    if (!date) {
      showStatus("Choisis une date de repos.", true);
      return;
    }

    if (joursRepos.some((item) => item.date === date)) {
      showStatus("Cette date de repos est déjà enregistrée.", true);
      return;
    }

    joursRepos.push({ date, motif });
    e.joursReposDate.value = "";
    e.joursReposMotif.value = "";
    renderJoursRepos();
    showStatus("");
  });

  auth.onAuthStateChanged((user) => {
    e.section.hidden = !user;
    if (user) void load();
  });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
else init();

import("./finance.js");
import("./finance-enhancer.js?v=20260927");
