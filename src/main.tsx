import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { getRouter } from "./router";
import { captureClickId } from "./lib/storage";
import { registerPushWorker } from "./lib/push";
import "./styles.css";

// Marque le DOM comme « JS actif » → css `html.js .seo-block.seo-dupe{display:none}`
// masque les blocs SEO qui doublonnent une section live (Trending/Related), sans
// casser le maillage pour les crawlers sans JS (qui voient le HTML statique).
document.documentElement.classList.add("js");

// Désactive l'invite PWA "Installer l'application" (bouton navigateur + widget bureau).
// Le manifest sert uniquement aux favicons/maskable, pas à l'installation.
window.addEventListener("beforeinstallprompt", (e) => e.preventDefault());

// Capture du clickid pub PopCash dès l'arrivée sur le site (premier chargement),
// AVANT toute navigation SPA qui retirerait le paramètre d'URL.
// Le clickid est ainsi gardé en localStorage pour le conversion tracker.
captureClickId();

// ÉTAPE 6 — enregistre le service worker des notifications Web Push (une seule fois).
// L'autorisation, elle, n'est demandée qu'à l'ouverture du chat / au checkout.
registerPushWorker();

const router = getRouter();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>
);
