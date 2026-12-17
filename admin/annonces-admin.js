import { auth } from "../js/firebase-init.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-auth.js";

const API = "https://europe-west9-carnet-du-chef.cloudfunctions.net/annoncesAdmin";
const $ = id => document.getElementById(id);
const form = $("annonce-form");
if (form) {
  const status = $("annonce-status");
  const history = $("annonce-history");
  const preview = $("annonce-preview-box");
  const fields = {
    id: $("annonce-id"), categorie: $("annonce-categorie"), texte: $("annonce-texte"),
    boutonTexte: $("annonce-bouton-texte"), boutonUrl: $("annonce-bouton-url"),
    startAt: $("annonce-debut"), endAt: $("annonce-fin"), active: $("annonce-active")
  };

  function tell(message, error = false) {
    status.hidden = false;
    status.textContent = message;
    status.style.borderColor = error ? "#b42318" : "";
  }
  function toLocal(value) {
    if (!value) return "";
    const d = new Date(value);
    if (!Number.isFinite(d.getTime())) return "";
    const pad = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  async function request(method = "GET", payload) {
    const user = auth.currentUser;
    if (!user) throw new Error("Connectez-vous à l'administration.");
    const token = await user.getIdToken();
    const response = await fetch(API, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(payload ? {"Content-Type":"application/json"} : {}) },
      ...(payload ? { body: JSON.stringify(payload) } : {})
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.message || "Erreur de communication.");
    return data;
  }
  function reset() {
    form.reset(); fields.id.value = ""; preview.hidden = true;
    status.hidden = true;
  }
  function loadItem(item) {
    fields.id.value = item.id || "";
    fields.categorie.value = item.categorie || "libre";
    fields.texte.value = item.texte || "";
    fields.boutonTexte.value = item.boutonTexte || "";
    fields.boutonUrl.value = item.boutonUrl || "";
    fields.startAt.value = toLocal(item.startAt);
    fields.endAt.value = toLocal(item.endAt);
    fields.active.checked = item.active === true;
    preview.hidden = true;
    status.hidden = true;
    form.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  function renderHistory(items) {
    history.replaceChildren();
    if (!items.length) { history.textContent = "Aucune annonce enregistrée."; return; }
    for (const item of items) {
      const card = document.createElement("article");
      const title = document.createElement("strong");
      title.textContent = `${item.categorie || "libre"} — ${item.active ? "Activée" : "Désactivée"}`;
      const p = document.createElement("p"); p.textContent = item.texte || "";
      const dates = document.createElement("small");
      dates.textContent = `Début : ${item.startAt || "immédiat"} · Fin : ${item.endAt || "sans date de fin"}`;
      const edit = document.createElement("button");
      edit.type = "button"; edit.className = "btn btn-secondary"; edit.textContent = "Modifier";
      edit.addEventListener("click", () => loadItem(item));
      const del = document.createElement("button");
      del.type = "button"; del.className = "btn btn-secondary"; del.textContent = "Supprimer";
      del.addEventListener("click", async () => {
        if (!confirm("Supprimer définitivement cette annonce ?")) return;
        try { await request("POST", { action: "delete", id: item.id }); tell("Annonce supprimée."); await refresh(); }
        catch (e) { tell(e.message, true); }
      });
      card.append(title, p, dates, document.createElement("br"), edit, del);
      history.append(card);
    }
  }
  async function refresh() {
    try { renderHistory((await request()).annonces || []); }
    catch (e) { history.textContent = e.message; }
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const payload = {
      action: "save", id: fields.id.value || undefined,
      categorie: fields.categorie.value, texte: fields.texte.value,
      boutonTexte: fields.boutonTexte.value, boutonUrl: fields.boutonUrl.value,
      startAt: fields.startAt.value ? new Date(fields.startAt.value).toISOString() : "",
      endAt: fields.endAt.value ? new Date(fields.endAt.value).toISOString() : "",
      active: fields.active.checked
    };
    $("annonce-save").disabled = true;
    try {
      await request("POST", payload);
      tell("Annonce enregistrée. Rechargez l'accueil pour vérifier son affichage.");
      reset(); await refresh();
    } catch (e) { tell(e.message, true); }
    finally { $("annonce-save").disabled = false; }
  });
  $("annonce-new").addEventListener("click", reset);
  $("annonce-preview").addEventListener("click", () => {
    preview.replaceChildren();
    const inner = document.createElement("div"); inner.className = "cdc-announcement-inner";
    const label = document.createElement("span"); label.className = "cdc-announcement-label";
    label.textContent = fields.categorie.options[fields.categorie.selectedIndex].text;
    const message = document.createElement("span"); message.textContent = fields.texte.value;
    inner.append(label, message);
    if (fields.boutonTexte.value && fields.boutonUrl.value) {
      const link = document.createElement("a"); link.textContent = fields.boutonTexte.value;
      link.href = fields.boutonUrl.value; link.addEventListener("click", e => e.preventDefault());
      inner.append(link);
    }
    preview.append(inner); preview.hidden = false;
  });
  onAuthStateChanged(auth, user => { if (user) void refresh(); });
}
