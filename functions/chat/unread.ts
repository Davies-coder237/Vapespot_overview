// BADGE « messages non lus » côté CLIENT — endpoint HTTP léger (12/12/2026).
// URL : /chat/unread?c=<clientId>
//
// Le widget interroge cette route en arrière-plan quand le chat est FERMÉ (le
// client navigue sur le site, ou revient après avoir quitté). Elle demandE au
// ChatRoom (via le DO) combien de messages ADMIN sont arrivés SANS socket ouverte
// (donc jamais vus). Pas de socket ici : un simple GET, coût DO quasi nul.
//
// Sécurité : renvoie un nombre OPAQUE — il faut connaître le clientId pour le
// lire, et on ne renvoie JAMAIS le contenu des messages (juste un int) → aucune
// fuite de contenu par énumération (même règle anti-enum que /track : hors-
// contenu, inexploitable).
const ID_RE = /^[A-Za-z0-9_-]{6,128}$/;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export async function onRequestGet(context: any): Promise<Response> {
  const { env, request } = context;
  const url = new URL(request.url);
  const clientId = url.searchParams.get("c")?.trim() ?? "";

  if (!ID_RE.test(clientId)) {
    return json({ ok: false, error: "invalid_chat" }, 400);
  }

  const doId = env.CHAT_ROOM.idFromName("chat:" + clientId);
  const stub = env.CHAT_ROOM.get(doId);

  // Forwarde une requête GET /unread au DO (lui seul sait le compteur, stocké en
  // memory/storage de son ChatRoom → zéro écriture KV, coût minime).
  const innerUrl = new URL(url.toString());
  innerUrl.pathname = "/unread";
  innerUrl.search = "";
  innerUrl.searchParams.set("ref", clientId);
  const res = await stub.fetch(new Request(innerUrl.toString(), { method: "GET" }));
  return res;
}