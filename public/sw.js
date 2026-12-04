// ÉTAPE 6 — Service worker des notifications Web Push au client (hors ligne).
// Enregistré par le site ; reçoit les push du Worker dédié, affiche une notif
// navigateur (comme WhatsApp hors app), et au clic rouvre le site sur le chat.
//
// Rôle du navigateur : la notif s'affiche même si l'onglet est fermé (SW actif).
// ⚠️ Contrainte (imposée par le navigateur, non contournable) : l'utilisateur doit
// avoir cliqué « Autoriser » une fois pour recevoir des push — on le fait au clic
// sur « Chat » / « Proceed to Checkout ».

self.addEventListener("install", () => {
  // active directement, sans attendre le prochain load
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  // reprend la main immédiatement sur les fetch (pas d'ancienne version)
  event.waitUntil(self.clients.claim());
});

// ── réception d'un push serveur → affiche la notification ──
self.addEventListener("push", (event) => {
  let data = { title: "Vape Spot", body: "You have a new message.", icon: "/favicon-192.png" };
  try {
    if (event.data) {
      const parsed = event.data.json();
      data = {
        title: typeof parsed.title === "string" ? parsed.title : data.title,
        body: typeof parsed.body === "string" ? parsed.body : data.body,
        icon: typeof parsed.icon === "string" ? parsed.icon : data.icon,
      };
      // `data.url` (ex. "/?openChat=1") → emmené au clic
      if (parsed.data && typeof parsed.data.url === "string") {
        event.__url = parsed.data.url;
      }
      if (typeof parsed.tag === "string") {
        event.__tag = parsed.tag;
      }
    }
  } catch {
    /* payload non-JSON → titre/texte par défaut */
  }

  const options = {
    body: data.body,
    icon: data.icon,
    badge: "/favicon-16.png",
    tag: event.__tag || "chat",
    renotify: true,
    data: { url: event.__url || "/?openChat=1" },
  };
  event.waitUntil(self.registration.showNotification(data.title, options));
});

// ── clic sur la notification → rouvre le site sur le chat ──
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const rel = (event.notification.data && event.notification.data.url) || "/?openChat=1";
  // openWindow/openWindow exige une URL absolue → on résout depuis la portée du SW.
  const absolute = new URL(rel, self.registration.scope).toString();

  const open = () =>
    clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((windowClients) => {
        for (const client of windowClients) {
          if (client.url.includes("vapespot.store") && "focus" in client) {
            client.navigate(absolute);
            return client.focus();
          }
        }
        return clients.openWindow(absolute);
      });

  event.waitUntil(open());
});