(() => {
  const host = document.getElementById("cdc-announcement");
  if (!host) return;

  function render(item) {
    if (!item || !item.texte) return;

    const names = {
      stock: "Disponibilités limitées",
      nouveaute: "Nouveauté",
      traiteur: "Prestations traiteur",
      important: "Information",
      libre: "Le Carnet du Chef"
    };

    const inner = document.createElement("div");
    inner.className = "cdc-announcement-inner";

    const label = document.createElement("span");
    label.className = "cdc-announcement-label";
    label.textContent = names[item.categorie] || "Le Carnet du Chef";

    const message = document.createElement("span");
    message.textContent = item.texte;

    inner.append(label, message);

    if (item.boutonTexte && item.boutonUrl) {
      const link = document.createElement("a");
      link.textContent = item.boutonTexte;
      link.href = item.boutonUrl;

      if (/^https:\/\//i.test(item.boutonUrl)) {
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }

      inner.append(link);
    }

    host.replaceChildren(inner);
    host.hidden = false;
  }

  // Démonstration locale uniquement : aucune requête ni écriture Firebase.
  const params = new URLSearchParams(window.location.search);
  if (
    window.location.hostname === "localhost" &&
    params.get("annonce-demo") === "1"
  ) {
    render({
      categorie: "traiteur",
      texte: "Un mariage, un anniversaire ou un événement à organiser ? Découvrez les prestations traiteur du Carnet du Chef.",
      boutonTexte: "Découvrir nos prestations",
      boutonUrl: "/pages/prestations.html"
    });
    return;
  }

  const endpoint =
    "https://europe-west9-carnet-du-chef.cloudfunctions.net/annonceAccueil";

  fetch(endpoint, { headers: { Accept: "application/json" } })
    .then(response => {
      if (!response.ok) throw new Error("Annonce indisponible");
      return response.json();
    })
    .then(data => {
      if (data && data.ok) render(data.annonce);
    })
    .catch(() => {
      host.hidden = true;
    });
})();
