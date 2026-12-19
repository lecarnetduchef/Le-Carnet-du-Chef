(() => {
  "use strict";

  const endpoint = "https://" + "europe-west9-carnet-du-chef.cloudfunctions.net" + "/getCatalogue";
  const section = document.getElementById("home-featured-products");
  const grid = document.getElementById("home-featured-products-grid");

  if (!section || !grid) return;

  const euro = new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency: "EUR"
  });

  function makeText(tag, className, value) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    element.textContent = String(value ?? "");
    return element;
  }

  function makeCard(product) {
    const card = document.createElement("article");
    card.className = "home-featured-card";

    if (typeof product.photo === "string" && product.photo.trim()) {
      const image = document.createElement("img");
      image.className = "home-featured-card-image";
      image.src = product.photo;
      image.alt = String(product.nom || "Création du Carnet du Chef");
      image.loading = "lazy";
      image.decoding = "async";
      image.addEventListener("error", () => {
        const placeholder = makeText(
          "div",
          "home-featured-card-image-placeholder",
          "Le Carnet du Chef"
        );
        placeholder.setAttribute("aria-label", "Photo indisponible");
        image.replaceWith(placeholder);
      }, { once: true });
      card.appendChild(image);
    } else {
      card.appendChild(makeText(
        "div",
        "home-featured-card-image-placeholder",
        "Le Carnet du Chef"
      ));
    }

    const body = document.createElement("div");
    body.className = "home-featured-card-body";
    body.appendChild(makeText("h3", "", product.nom || "Création du chef"));

    if (product.description) {
      body.appendChild(makeText(
        "p",
        "home-featured-card-description",
        product.description
      ));
    }

    body.appendChild(makeText(
      "p",
      "home-featured-card-price",
      product.apercuLocal
        ? "Prix non affiché en aperçu"
        : euro.format(Number(product.prix) || 0)
    ));

    const link = makeText("a", "btn btn-secondary", "Découvrir et commander");
    link.href = "pages/commande.html";
    body.appendChild(link);
    card.appendChild(body);

    return card;
  }

  async function loadFeaturedProducts() {
    try {
      const localPreview =
        (window.location.hostname === "localhost" ||
          window.location.hostname === "127.0.0.1") &&
        new URLSearchParams(window.location.search).get("apercuProduits") === "1";

      if (localPreview) {
        const heading = section.querySelector(".eyebrow");
        const intro = section.querySelector(".section-heading > div > p:last-child");

        if (heading) heading.textContent = "Aperçu local — vrais produits";
        if (intro) intro.textContent = "Produits sélectionnés depuis le catalogue.";

        const response = await fetch(
          "http://127.0.0.1:5001/carnet-du-chef/europe-west9/getCatalogue",
          { cache: "no-store" }
        );
        if (!response.ok) throw new Error("Catalogue local indisponible");

        const data = await response.json();
        const products = Array.isArray(data.produitsMisEnAvant)
          ? data.produitsMisEnAvant
          : [];

        const eligible = products.filter(product =>
          product &&
          product.actif !== false &&
          product.typeProduit !== "ingredientPersonnalisable" &&
          Number(product.stockDisponible) > 0
        ).slice(0, 3);

        if (!eligible.length) {
          if (intro) intro.textContent = "Aucun plat mis en avant disponible.";
          section.hidden = false;
          grid.replaceChildren();
          return;
        }

        const fragment = document.createDocumentFragment();
        eligible.forEach(product => fragment.appendChild(makeCard(product)));
        grid.replaceChildren(fragment);
        section.hidden = false;
        return;
      }

      const response = await fetch(endpoint, { cache: "no-store" });
      if (!response.ok) throw new Error("Catalogue indisponible");

      const data = await response.json();
      const products = Array.isArray(data.produitsMisEnAvant)
        ? data.produitsMisEnAvant
        : [];

      const eligible = products.filter(product =>
        product &&
        product.actif !== false &&
        product.typeProduit !== "ingredientPersonnalisable" &&
        Number(product.stockDisponible) > 0
      ).slice(0, 3);

      if (!eligible.length) return;

      const fragment = document.createDocumentFragment();
      eligible.forEach(product => fragment.appendChild(makeCard(product)));
      grid.replaceChildren(fragment);
      section.hidden = false;
    } catch (error) {
      console.warn("Sélection de produits de l’accueil indisponible.", error);
    }
  }

  loadFeaturedProducts();
})();
