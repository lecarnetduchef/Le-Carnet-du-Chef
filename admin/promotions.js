import { auth } from "../js/firebase-init.js";

const API = {
  create: "createPromotionCampaign",
  list: "listPromotionCampaigns",
  codes: "listPromotionCodes",
  status: "setPromotionCampaignStatus",
  delete: "deletePromotionCampaign",
};

const form = document.querySelector("#promotion-campaign-form");
const message = document.querySelector("#promotion-form-message");
const list = document.querySelector("#promotion-campaigns-list");
const typeSelect = document.querySelector("#promotion-type");
const amountField = document.querySelector("#promotion-amount-field");
const amountInput = document.querySelector("#promotion-amount");
const amountLabel = document.querySelector("#promotion-amount-label");

function euroToCents(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Saisis un montant supérieur à zéro.");
  }
  return Math.round(amount * 100);
}

function showMessage(text, success = false) {
  message.hidden = false;
  message.textContent = text;
  message.className = `admin-alert ${success ? "admin-alert-success" : "admin-alert-error"}`;
}

async function apiRequest(endpoint, method = "GET", body = null) {
  const user = auth.currentUser;
  if (!user) throw new Error("Connexion administrateur requise.");

  const token = await user.getIdToken();
  const response = await fetch(
    `https://europe-west9-carnet-du-chef.cloudfunctions.net/${endpoint}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }
  );

  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(result.message || "Une erreur est survenue.");
  }
  return result;
}

function updateAmountField() {
  const type = typeSelect.value;
  amountField.hidden = type === "free_uncapped";
  amountInput.required = type !== "free_uncapped";

  if (type === "free_capped") {
    amountLabel.textContent = "Plafond de la commande (€)";
  }

  if (type === "fixed") {
    amountLabel.textContent = "Montant de la remise (€)";
  }

  if (type === "percentage") {
    amountLabel.textContent = "Pourcentage de remise (%)";
    amountInput.min = "1";
    amountInput.max = "100";
    amountInput.step = "1";
    amountInput.value = "100";
  } else {
    amountInput.removeAttribute("max");
    amountInput.min = "0.01";
    amountInput.step = "0.01";
    if (type === "free_capped") amountInput.value = "50";
    if (type === "fixed") amountInput.value = "15";
  }
}

function formatDate(value) {
  if (!value) return "Sans limite";
  const date = value._seconds
    ? new Date(value._seconds * 1000)
    : new Date(value);
  return Number.isNaN(date.getTime())
    ? "—"
    : date.toLocaleString("fr-FR");
}

function createButton(label, className, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
}

async function copyText(value, button) {
  try {
    await navigator.clipboard.writeText(value);
    const previous = button.textContent;
    button.textContent = "Copié !";
    button.disabled = true;
    setTimeout(() => {
      button.textContent = previous;
      button.disabled = false;
    }, 1500);
  } catch {
    alert("La copie automatique a échoué. Vérifie les autorisations du navigateur.");
  }
}

async function showCampaignCodes(campaign, panel, toggle) {
  if (!panel.hidden) {
    panel.hidden = true;
    toggle.textContent = "Voir les codes";
    return;
  }

  panel.hidden = false;
  panel.textContent = "Chargement des codes…";
  toggle.textContent = "Masquer les codes";
  toggle.disabled = true;

  try {
    const result = await apiRequest(
      `${API.codes}?campaignId=${encodeURIComponent(campaign.id)}`
    );

    panel.replaceChildren();

    if (!result.codes.length) {
      panel.textContent = "Aucun code trouvé pour cette campagne.";
      return;
    }

    const toolbar = document.createElement("div");
    toolbar.className = "promotion-codes-toolbar";

    const copyAll = createButton(
      "Tout copier",
      "btn btn-secondary",
      () => copyText(result.codes.map((item) => item.code).join("\n"), copyAll)
    );
    toolbar.append(copyAll);
    panel.append(toolbar);

    for (const item of result.codes) {
      const row = document.createElement("div");
      row.className = "promotion-code-item";

      const information = document.createElement("span");
      information.textContent =
        `${item.code} · ${item.utilisations}/${item.utilisationMax} utilisation(s) · ${item.reservations} réservation(s) · ${item.active ? "Actif" : "Inactif"}`;

      const copy = createButton(
        "Copier",
        "btn btn-secondary",
        () => copyText(item.code, copy)
      );

      row.append(information, copy);
      panel.append(row);
    }
  } catch (error) {
    panel.textContent = error.message;
  } finally {
    toggle.disabled = false;
  }
}

async function loadCampaigns() {
  list.textContent = "Chargement…";
  const result = await apiRequest(API.list);

  if (!result.campaigns.length) {
    list.textContent = "Aucune campagne pour le moment.";
    return;
  }

  list.replaceChildren();

  for (const campaign of result.campaigns) {
    const article = document.createElement("article");
    article.className = "admin-list-item";

    const title = document.createElement("h4");
    title.textContent = campaign.nom;

    const details = document.createElement("p");
    const reward = campaign.type === "free_capped"
      ? `Commande offerte jusqu'à ${(campaign.plafondCentimes / 100).toFixed(2)} €`
      : campaign.type === "free_uncapped"
        ? "Commande entièrement offerte"
        : campaign.type === "fixed"
          ? `Remise de ${(campaign.montantCentimes / 100).toFixed(2)} €`
          : `Remise de ${campaign.pourcentage} %`;

    const utilisations = campaign.nombreUtilisations || 0;
    const reservations = campaign.reservations || 0;
    const plafond = campaign.utilisationMax || 50;

    details.textContent =
      `${reward} · ${campaign.nombreCodes} codes · ${utilisations}/${plafond} utilisations consommées · ${reservations} réservation(s) en cours · Du ${formatDate(campaign.dateDebut)} au ${formatDate(campaign.dateFin)}`;

    const actions = document.createElement("div");
    actions.className = "promotion-campaign-actions";

    const toggle = createButton(
      campaign.active ? "Désactiver" : "Réactiver",
      "btn btn-secondary",
      async () => {
        toggle.disabled = true;
        try {
          await apiRequest(API.status, "PATCH", {
            campaignId: campaign.id,
            active: !campaign.active,
          });
          await loadCampaigns();
        } catch (error) {
          alert(error.message);
          toggle.disabled = false;
        }
      }
    );

    const codesPanel = document.createElement("div");
    codesPanel.className = "promotion-codes-panel";
    codesPanel.hidden = true;

    const codesToggle = createButton(
      "Voir les codes",
      "btn btn-secondary",
      () => showCampaignCodes(campaign, codesPanel, codesToggle)
    );

    actions.append(toggle, codesToggle);

    if (
      campaign.active === false &&
      Number(utilisations) === 0 &&
      Number(reservations) === 0
    ) {
      const deleteButton = createButton(
        "Supprimer",
        "btn btn-secondary",
        async () => {
          const confirmed = confirm(
            `Supprimer définitivement la campagne « ${campaign.nom} » et ses codes ?\n\nCette opération est irréversible. L'historique des réservations libérées sera conservé.`
          );

          if (!confirmed) return;

          deleteButton.disabled = true;
          try {
            await apiRequest(API.delete, "DELETE", {
              campaignId: campaign.id,
            });
            await loadCampaigns();
          } catch (error) {
            alert(error.message);
            deleteButton.disabled = false;
          }
        }
      );
      actions.append(deleteButton);
    }

    article.append(title, details, actions, codesPanel);
    list.append(article);
  }
}

typeSelect?.addEventListener("change", updateAmountField);

form?.addEventListener("submit", async (event) => {
  event.preventDefault();

  const submit = form.querySelector('[type="submit"]');
  submit.disabled = true;
  message.hidden = true;

  try {
    const data = new FormData(form);
    const type = String(data.get("type"));
    const amount = Number(data.get("montant"));

    const payload = {
      nom: String(data.get("nom")).trim(),
      type,
      nombreCodes: Number(data.get("nombreCodes")),
      prefixe: String(data.get("prefixe")).trim(),
      utilisationMaxParCode: Number(data.get("utilisationMaxParCode")),
      utilisationMaxCampagne: Number(data.get("utilisationMaxCampagne")),
      dateDebut: data.get("dateDebut") || null,
      dateFin: data.get("dateFin") || null,
    };

    if (type === "free_capped") {
      payload.plafondCentimes = euroToCents(amount);
    }

    if (type === "fixed") {
      payload.montantCentimes = euroToCents(amount);
    }

    if (type === "percentage") {
      if (!Number.isInteger(amount) || amount < 1 || amount > 100) {
        throw new Error("Le pourcentage doit être compris entre 1 et 100.");
      }
      payload.pourcentage = amount;
    }

    const result = await apiRequest(API.create, "POST", payload);
    showMessage(
      `${result.nombreCodes} codes créés :\n${result.codes.join(", ")}`,
      true
    );

    form.reset();
    updateAmountField();
    await loadCampaigns();
  } catch (error) {
    showMessage(error.message);
  } finally {
    submit.disabled = false;
  }
});

updateAmountField();

auth.onAuthStateChanged((user) => {
  if (user) {
    loadCampaigns().catch((error) => {
      list.textContent = error.message;
    });
  }
});
