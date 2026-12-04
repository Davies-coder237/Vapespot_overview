// ÉTAPE 6 — endpoint qui archive la souscription Web Push du client.
// Le widget POSTe après autorisation (clic « Autoriser ») : {subscription} + clientId
// en query (+ email optionnel). On stocke `push:<clientId>` dans le KV VAPESPOT_ORDERS.
// Le Worker dédié vapespot-orders-do la relit (même namespace via CHAT_INDEX) pour
// notifier le client quand il est HORS du site.

const ID_RE = /^[A-Za-z0-9_-]{6,128}$/;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export async function onRequestPost(context: any): Promise<Response> {
  const { request, env } = context;
  const url = new URL(request.url);
  const clientId = String(url.searchParams.get("clientId") ?? "");

  if (!ID_RE.test(clientId)) {
    return json({ ok: false, error: "invalid_chat" }, 400);
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "bad_json" }, 400);
  }
  const sub = body?.subscription;
  if (!sub || typeof sub?.endpoint !== "string" || typeof sub?.keys?.p256dh !== "string" || typeof sub?.keys?.auth !== "string") {
    return json({ ok: false, error: "invalid_subscription" }, 400);
  }
  if (!/^https:\/\//.test(sub.endpoint) || sub.endpoint.length > 512) {
    return json({ ok: false, error: "invalid_endpoint" }, 400);
  }

  // Mailto du support (pour les enquêtes du service push) — info utile, optionnel.
  // Forme alignée sur ce que le DO lit (endpoint + keys à la racine).
  const record = {
    endpoint: sub.endpoint,
    expirationTime: typeof sub.expirationTime === "number" ? sub.expirationTime : null,
    keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    email:
      typeof url.searchParams.get("email") === "string"
        ? url.searchParams.get("email")
        : null,
    updatedAt: new Date().toISOString(),
  };

  try {
    await env.VAPESPOT_ORDERS.put("push:" + clientId, JSON.stringify(record));
  } catch (e) {
    return json({ ok: false, error: "kv_write_failed" }, 500);
  }
  return json({ ok: true });
}