// Helpers des notifications Web Push au client (ÉTAPE 6).
// Le client autorise (clic « Autoriser » du navigateur) à l'ouverture du chat ou
// au checkout ; sa souscription est envoyée au serveur → le Worker l'utilise pour
// le notifier quand il est HORS du site (message admin hors ligne).
//
// ⚠️ Contrainte navigateur (non contournable) : on ne peut PAS s'auto-autoriser.
// Le clic sur nos boutons ne fait que déclencher la demande native ; si le client
// refuse, on respecte (bannière d'explication) — rien n'est perdu, la conversation
// est relue à son retour.

// Clé VAPID PUBLIQUE (jamais secrète). Générée avec `npx web-push generate-vapid-keys`.
// La clé privée + le subjectte sont en secrets du Worker vapespot-orders-do.
const VAPID_PUBLIC_KEY =
  "BDYSht4cbt8Ad81NY0HN2H-D78BmoP9fajPF-oxV-bmb771pq7WZTATk325bxBek4rhx6ww9Vu7RhGjM1UGgAMo";

// URL du endpoint qui archive la souscription côté serveur.
const SUB_ENDPOINT = "/push-subscribe";

export type PushState = "unsupported" | "granted" | "denied" | "default";

/** Enregistre le service worker une seule fois (appelé au chargement du site). */
export function registerPushWorker(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  if (!("Notification" in window)) return;
  if (location.hostname === "localhost" || location.hostname === "127.0.0.1") return; // push servi sur prod
  try {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      /* SW indisponible → on grise la fonctionnalité, pas critique */
    });
  } catch {
    /* ignoré */
  }
}

export function getPushState(): PushState {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  return Notification.permission as PushState;
}

/**
 * ÉTAPE 6 — le client a cliqué sur « Chat » / « Proceed to Checkout » : on
 * déclenche la demande d'autorisation et on enregistre la souscription si accordée.
 * Retourne l'état final (pour la bannière du widget). Ne hurle jamais : si l'état
 * est "denied", on ne repasse pas de popup.
 */
export async function ensurePushSubscription(
  clientId: string,
  email?: string,
): Promise<PushState> {
  const current = getPushState();
  if (current === "unsupported") return "unsupported";

  let permission = current;
  if (permission === "default") {
    try {
      permission = await Notification.requestPermission();
    } catch {
      return "default";
    }
  }
  if (permission === "denied") return "denied";
  // granted ou default→granted
  if (permission !== "granted") return permission as PushState;

  try {
    if (!("serviceWorker" in navigator)) return "denied";
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64urlToUint8Array(VAPID_PUBLIC_KEY),
      });
    }
    const snap = sub.toJSON();
    const payload = {
      subscription: {
        endpoint: snap.endpoint,
        keys: snap.keys,
      },
    };
    const qs = new URLSearchParams({ clientId });
    if (email) qs.set("email", email);
    // Envoie best-effort (fire-and-forget) : l'utilisateur ne doit pas attendre.
    void fetch(`${SUB_ENDPOINT}?${qs.toString()}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }).catch(() => {
      /* réseau KO → souscription non archivée, pas grave */
    });
    return "granted";
  } catch {
    return "denied";
  }
}

/** Convertit une clé VAPID base64url en Uint8Array (attendu par pushManager.subscribe). */
function base64urlToUint8Array(base64url: string): Uint8Array {
  const base64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
  const pad = base64.length % 4 === 0 ? "" : "=".repeat(4 - (base64.length % 4));
  const raw = atob(base64 + pad);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}