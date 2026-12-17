const admin = require("firebase-admin");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { onRequest } = require("firebase-functions/v2/https");

if (!admin.apps.length) admin.initializeApp();
const db = getFirestore();

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};

function send(res, status, body) {
  return res.set(corsHeaders).status(status).json(body);
}

async function requireAdmin(req) {
  const match = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  if (!match) {
    const err = new Error("Authentification requise.");
    err.status = 401;
    throw err;
  }
  let decoded;
  try {
    decoded = await admin.auth().verifyIdToken(match[1]);
  } catch {
    const err = new Error("Jeton invalide ou expiré.");
    err.status = 401;
    throw err;
  }
  if (decoded.admin !== true) {
    const err = new Error("Accès administrateur requis.");
    err.status = 403;
    throw err;
  }
}

function validNow(item, now = Date.now()) {
  const start = item.startAt ? Date.parse(item.startAt) : NaN;
  const end = item.endAt ? Date.parse(item.endAt) : NaN;
  return item.active === true
    && (!item.startAt || (Number.isFinite(start) && start <= now))
    && (!item.endAt || (Number.isFinite(end) && end > now));
}

const annonceAccueil = onRequest({ region: "europe-west9", cors: true }, async (req, res) => {
  if (req.method === "OPTIONS") return send(res, 204, {});
  if (req.method !== "GET") return send(res, 405, { ok: false });
  try {
    const snap = await db.collection("annoncesAccueil").get();
    const items = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .filter(item => validNow(item))
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    const item = items[0];
    if (!item) return send(res, 200, { ok: true, annonce: null });
    return send(res, 200, {
      ok: true,
      annonce: {
        categorie: item.categorie,
        texte: item.texte,
        boutonTexte: item.boutonTexte || "",
        boutonUrl: item.boutonUrl || ""
      }
    });
  } catch (error) {
    console.error("Lecture annonce accueil :", error);
    return send(res, 500, { ok: false, message: "Annonce indisponible." });
  }
});

const annoncesAdmin = onRequest({ region: "europe-west9", cors: true }, async (req, res) => {
  if (req.method === "OPTIONS") return send(res, 204, {});
  try {
    await requireAdmin(req);
    const col = db.collection("annoncesAccueil");

    if (req.method === "GET") {
      const snap = await col.get();
      const items = snap.docs.map(d => ({ id: d.id, ...d.data() }))
        .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
      return send(res, 200, { ok: true, annonces: items });
    }

    if (req.method !== "POST") return send(res, 405, { ok: false });

    const body = req.body || {};
    const action = String(body.action || "");
    if (action === "delete") {
      const id = String(body.id || "");
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) {
        return send(res, 400, { ok: false, message: "Identifiant invalide." });
      }
      await col.doc(id).delete();
      return send(res, 200, { ok: true });
    }

    if (action !== "save") return send(res, 400, { ok: false, message: "Action inconnue." });

    const id = body.id ? String(body.id) : "";
    if (id && !/^[A-Za-z0-9_-]{1,100}$/.test(id)) {
      return send(res, 400, { ok: false, message: "Identifiant invalide." });
    }
    const categories = ["stock", "nouveaute", "traiteur", "important", "libre"];
    const categorie = String(body.categorie || "");
    const texte = String(body.texte || "").trim();
    const boutonTexte = String(body.boutonTexte || "").trim().slice(0, 60);
    const boutonUrl = String(body.boutonUrl || "").trim();
    const startAt = String(body.startAt || "");
    const endAt = String(body.endAt || "");
    const active = body.active === true;

    if (!categories.includes(categorie)) return send(res, 400, { ok: false, message: "Catégorie invalide." });
    if (!texte || texte.length > 240) return send(res, 400, { ok: false, message: "Le texte doit contenir de 1 à 240 caractères." });
    if (Boolean(boutonTexte) !== Boolean(boutonUrl)) {
      return send(res, 400, { ok: false, message: "Renseignez le texte et l'adresse du bouton, ou laissez les deux vides." });
    }
    if (boutonUrl && !/^https:\/\/[^\s]+$/i.test(boutonUrl) && !/^\/(?!\/)[^\s]*$/.test(boutonUrl)) {
      return send(res, 400, { ok: false, message: "Le lien doit être une URL HTTPS ou un chemin interne commençant par /." });
    }
    if (startAt && !Number.isFinite(Date.parse(startAt))) return send(res, 400, { ok: false, message: "Date de début invalide." });
    if (endAt && !Number.isFinite(Date.parse(endAt))) return send(res, 400, { ok: false, message: "Date de fin invalide." });
    if (startAt && endAt && Date.parse(endAt) <= Date.parse(startAt)) {
      return send(res, 400, { ok: false, message: "La fin doit être postérieure au début." });
    }

    const ref = id ? col.doc(id) : col.doc();
    const payload = {
      categorie, texte, boutonTexte, boutonUrl, startAt, endAt, active,
      updatedAt: new Date().toISOString(),
      updatedBy: "admin"
    };

    await db.runTransaction(async tx => {
      if (active) {
        const snap = await tx.get(col);
        snap.docs.forEach(d => {
          if (d.id !== ref.id && d.data().active === true) {
            tx.update(d.ref, { active: false, updatedAt: new Date().toISOString() });
          }
        });
      }
      const dataToSave = { ...payload };
      if (!id) dataToSave.createdAt = new Date().toISOString();
      tx.set(ref, dataToSave, { merge: true });
    });

    return send(res, 200, { ok: true, id: ref.id });
  } catch (error) {
    console.error("Gestion annonces admin :", error);
    return send(res, error.status || 500, {
      ok: false,
      message: error.status ? error.message : "Erreur lors de l'enregistrement."
    });
  }
});

module.exports = { annonceAccueil, annoncesAdmin };
