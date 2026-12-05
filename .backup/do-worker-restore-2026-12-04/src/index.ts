// Worker dédié aux Durable Objects des commandes VapeSpot.
// Déployé séparément des Pages (npx wrangler deploy dans do-worker/).
// ⚠️ Ne PAS committer : dossier local d'infra (ajouté au .gitignore).
//
// Deux classes :
//  - OrderCounter : compteur atomique des n° de commande VS-XXXX (branché sur Pages).
//  - ChatRoom      : ÉTAPE 1 du chat maison (Option A) — une « pièce » persistante par
//                    conversation (clé chat:<id> : VS-XXXX ou visitor:<id>). Garde
//                    l'historique dans state.storage, tient les WebSockets du client,
//                    relaie client→admin (hook étape 3), reçoit admin→client.
//                    ⚠️ ROBUSTESSE : à chaque réveil (hibernation) les handlers relisent
//                    TOUT depuis le storage — jamais de variable d'instance frontière.
import { DurableObject } from "cloudflare:workers";
// ÉTAPE 6 — notification Web Push au client (hors ligne). Lib standard `web-push`
// (VAPID) ; fonctionne sous le runtime Workers grâce au flag nodejs_compat.
// Secrets : VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (wrangler secret put).
import webpush from "web-push";

// Clé KV des souscriptions Web Push du client. Le widget POSTe son abonnement
// (PushSubscription JSON {endpoint, keys:{p256dh, auth}}) sur /push-subscribe →
// stocké `push:<clientId>` dans le KV VAPESPOT_ORDERS (= binding CHAT_INDEX ici).
// Le DO les relit à l'envoi admin quand le client est HORS LIGNE.
const PUSH_KEY_PREFIX = "push:";

// ----------------------------------------------------------------------------
// OrderCounter (existant, inchangé)
// ----------------------------------------------------------------------------
export class OrderCounter extends DurableObject {
  async next(): Promise<number> {
    const raw = await this.ctx.storage.get<number>("n");
    const n = (raw ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return n;
  }
}

// ----------------------------------------------------------------------------
// ChatRoom — ÉTAPE 1 (chat maison)
// ----------------------------------------------------------------------------
// Message mis en historique (persisté dans state.storage, sérialisé en JSON).
type ChatMessage = {
  from: "client" | "admin" | "system";
  kind: "text" | "image";
  text?: string; // texte (message, ou légende système)
  image?: string; // ÉTAPE 5 : ref de la photo (KV/R2) côté client ou admin
  at: string; // timestamp ISO
  seq: number; // séquence monotone dans la conversation
};

// Plafond de messages conservés en historique (évite une croissance KV illimitée).
const MAX_HISTORY = 500;

// ÉTAPE 4 : clé storage transitoire de la légende associée à la prochaine image
// client (envoi en 2 temps côté widget). Stockée dans le storage plutôt qu'en
// variable d'instance pour survivre à une hibernation entre les 2 frames.
const PENDING_IMG_TEXT = "pendingClientImageText";

export class ChatRoom extends DurableObject {
  // --------------------------------------------------------------------------
  // Point d'entrée unique. Deux sortes d'appels possibles :
  //   1. Upgrade WebSocket du client → request.webSocket est présent (ÉTAPE 2 en
  //      parle ; ici la pièce sait l'accepter et rejouer l'historique).
  //   2. Push POST admin/système (webhook Telegram → ÉTAPE 3) → request.method POST.
  // --------------------------------------------------------------------------
  async fetch(request: Request): Promise<Response> {
    // HIBERNATION : le DO crée LUI-MÊME le WebSocketPair et rend 101 au client.
    // (Le Worker/Pages se contente de forwarder la requête d'upgrade, sans paire.)
    if (request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      const ws: WebSocket = server;
      this.ctx.acceptWebSocket(ws);
      this.log("client connecté (upgrade, paire DO)");

      // Épinglage de la conversation (Cas A, un seul chat) — infos transmises par
      // l'endpoint Pages (déjà validé) en query. On relit meta à chaque fois.
      const u = new URL(request.url);
      const ref = u.searchParams.get("ref");          // clientId (clé du DO)
      const username = u.searchParams.get("username"); // libellé convivial "Visitor 8327"
      const email = u.searchParams.get("email");
      const order = u.searchParams.get("order");
      const amount = u.searchParams.get("amount");     // total A$ (affichage bulle, optionnel)
      const meta = (await this.getMeta()) ?? {};
      const preOrder = !!(meta.email && meta.orderNumber); // déjà épinglé avant ?
      let changed = false;
      if (ref && !meta.ref) { meta.ref = ref; changed = true; }
      if (username && !meta.label) { meta.label = username; changed = true; }
      if (email && order) {
        meta.email = email;
        meta.orderNumber = order;
        meta.updatedAt = new Date().toISOString();
        changed = true;
        this.log(`conversation épinglée sur ${order} · ${email}`);
      }
      if (changed) await this.setMeta(meta);
      await this.touchIndex(); // visible immédiatement dans la vue admin

      // ÉTAPE 4 : à la 1re épinglage d'une commande (Cas A), on injecte la
      // confirmation « order attaché » + la salutation préenregistrée DANS la
      // conversation (persistée → rejouée à la reconnexion, visible de l'admin).
      if (email && order && !preOrder) {
        await this.attachOrderBubble(order, email, amount || "");
      }

      // Reconnect : ré-expédie tout l'historique sauvegardé au client.
      const history = await this.getHistory();
      if (history.length > 0) {
        ws.send(JSON.stringify({ type: "history", messages: history }));
      }
      return new Response(null, { status: 101, webSocket: client });
    }
    // Fin de la branche Hibernation (le DO rend 101 ; le 101 est renvoyé tel quel) —

    // 2) Push admin→client (POST, utilisé par l'endpoint telegram-webhook ÉTAPE 3).
    if (request.method === "POST") {
      const purl = new URL(request.url);
      let payload: { text?: unknown; image?: unknown; typing?: boolean; seq?: unknown } = {};
      try {
        payload = (await request.json()) as { text?: unknown; image?: unknown; typing?: boolean; seq?: unknown };
      } catch {
        /* corps non-JSON ignoré */
      }
      // ÉTAPE 7 (Phase 2) — l'admin supprime un message : on le retire de l'historique
      // et on prévient les clients connectés (frame {type:"delete",seq}) pour qu'il
      // disparaisse à l'écran. Aucune restriction sur l'auteur (client OU admin).
      if (purl.pathname === "/delete") {
        const seq = Number(payload.seq);
        if (!Number.isFinite(seq)) return this.json({ ok: false, error: "bad_seq" }, 400);
        await this.deleteMessage(seq);
        return this.json({ ok: true, seq });
      }
      // Phase 3 — l'admin PURGE toute la conversation : historique vidé, seq/meta
      // remis à zéro, chat vide renvoyé aux clients connectés + entrée `chat-index:`
      // retirée de la liste admin.
      if (purl.pathname === "/purge") {
        await this.purgeChat();
        return this.json({ ok: true });
      }
      // Étape 1 (Option B) : l'admin a appuyé sur ↩️ Reply → le client voit
      // « Support is typing… ». Signal volatil, aucun message persisté.
      if (payload.typing === true) {
        await this.broadcastTypingToClient(true);
        return this.json({ ok: true, typing: true });
      }
      const text = typeof payload.text === "string" ? payload.text : "";
      const image = typeof payload.image === "string" ? payload.image : "";
      if (!text && !image) {
        return this.json({ ok: false, error: "missing_text_or_image" }, 400);
      }
      // L'admin vient d'écrire → petite présence « Support is typing… » côté client
      // juste avant la livraison du message (comme une vraie conversation).
      await this.broadcastTypingToClient(true);
      const msg: ChatMessage = {
        from: "admin",
        kind: image ? "image" : "text",
        text: text || undefined,
        image: image || undefined,
        at: new Date().toISOString(),
        seq: await this.nextSeq(),
      };
      await this.appendMessage(msg);
      await this.broadcast(msg); // pousse aux sockets connectées (même hibernées)
      await this.broadcastTypingToClient(false);
      await this.touchIndex(); // push admin → dialogue remonte dans la liste
      // ÉTAPE 6 — si le client n'a AUCUNE WebSocket ouverte (il a quitté le site /
      // fermé l'onglet), sa réponse ne peut pas lui parvenir en direct → on envoie
      // une notification Web Push au navigateur (comme WhatsApp hors app).
      if (this.ctx.getWebSockets().length === 0) {
        const pushed = await this.notifyOfflineClient(msg).catch((e) => {
          this.log("notifyOfflineClient échec " + String(e));
          return false;
        });
        this.log(`client hors ligne → Web Push ${pushed ? "envoyé" : "non envoyé"}`);
      }
      return this.json({ ok: true, seq: msg.seq });
    }

    // 3) Introspection/débogage (GET /history) — utilitaire de vérification.
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/history") {
      // Phase 2 : on expose aussi l'état « le client est en train d'écrire » pour que
      // la page admin l'affiche (le widget envoie déjà des frames typing en continu).
      await this.clearUnread(); // Phase 4 : l'admin a ouvert le fil → non-lus = 0
      return this.json({
        messages: await this.getHistory(),
        meta: await this.getMeta(),
        clientTyping: await this.isClientTyping(),
        returning: (await this.ctx.storage.get<number>("returning")) ?? 0,
      });
    }

    return new Response("ChatRoom " + (this.metaName ?? ""), { status: 200 });
  }

  // --------------------------------------------------------------------------
  // Handlers WebSocket (rappelés par le runtime, y compris après hibernation)
  // --------------------------------------------------------------------------
  // Message entrant du client → stocké + relaie vers Telegram (bloqué à ÉTAPE 3).
  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (data instanceof ArrayBuffer) {
      await this.handleClientImage(data); // ÉTAPE 5 : image client → KV + sendPhoto
      await this.touchIndex(); // activité image → remonte dans la liste
      return;
    }

    let raw = "";
    if (typeof data === "string") raw = data;

    // Frame de contrôle « frappe » (le client écrit) → on ne crée AUCUN message,
    // on prévient juste l'admin (pastille typing via sendChatAction Telegram).
    let parsedCtl: { kind?: string; active?: unknown } | null = null;
    try {
      parsedCtl = JSON.parse(raw);
    } catch {
      /* pas du JSON → message texte normal */
    }
    if (parsedCtl?.kind === "typing") {
      await this.handleClientTyping(!!parsedCtl.active);
      await this.touchIndex();
      return;
    }
    if (parsedCtl?.kind === "imageText") {
      // ÉTAPE 4 : légende de la prochaine image client (envoi en 2 temps). On la
      // retient dans le storage (safe hibernation) ; le binaire image qui suit la
      // consomme. Toujours posée (même vide) pour annuler toute légende précédente.
      const text = typeof (parsedCtl as { text?: unknown }).text === "string"
        ? (parsedCtl as { text: string }).text
        : "";
      try {
        await this.ctx.storage.put(PENDING_IMG_TEXT, text, { expirationTtl: 120 });
      } catch {
        /* ignoré */
      }
      return;
    }

    let msg: ChatMessage;
    try {
      const parsed = JSON.parse(raw);
      msg = {
        from: "client",
        kind: parsed.kind === "image" ? "image" : "text",
        text: typeof parsed.text === "string" ? parsed.text : "",
        image: typeof parsed.image === "string" ? parsed.image : undefined,
        at: new Date().toISOString(),
        seq: await this.nextSeq(),
      };
    } catch {
      msg = {
        from: "client",
        kind: "text",
        text: raw,
        at: new Date().toISOString(),
        seq: await this.nextSeq(),
      };
    }

    if (msg.kind === "text" && !msg.text) return; // message vide ignoré
    await this.appendMessage(msg);
    await this.incUnread(); // Phase 4 : badge non-lus admin
    await this.broadcast(msg); // écho : le client voit son propre message (upstream du DO)

    // ÉTAPE 4 : salutation préenregistrée apaisée à la 1re question du client
    // (persistée + diffusée, décision 27/11 « moins cassant »). UNE SEULE fois.
    const meta = (await this.getMeta()) ?? {};
    if (!meta.welcomeSent) {
      meta.welcomeSent = true;
      await this.setMeta(meta);
      const welcome: ChatMessage = {
        from: "system",
        kind: "text",
        text:
          "Hey! 👋 We got your message — a real person will be with you shortly, " +
          "usually within a couple of minutes. Thanks for reaching out!",
        at: new Date().toISOString(),
        seq: await this.nextSeq(),
      };
      await this.appendMessage(welcome);
      await this.broadcast(welcome);
    }

    // → ÉTAPE 3 : relaye ce message à l'admin sur Telegram (sendTelegram existant).
    await this.relayToAdmin(msg);
    await this.touchIndex(); // message client → conversation remonte dans la liste
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean
  ): Promise<void> {
    this.log(`client déconnecté (${code} ${reason})`);
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    this.log(`erreur websocket ${String(error)}`);
  }

  // --------------------------------------------------------------------------
  // Helpers internes
  // --------------------------------------------------------------------------
  private async nextSeq(): Promise<number> {
    const s = (await this.ctx.storage.get<number>("seq")) ?? 0;
    const seq = s + 1;
    await this.ctx.storage.put("seq", seq);
    return seq;
  }

  private async getHistory(): Promise<ChatMessage[]> {
    return (await this.ctx.storage.get<ChatMessage[]>("history")) ?? [];
  }

  private async appendMessage(msg: ChatMessage): Promise<void> {
    const history = await this.getHistory();
    history.push(msg);
    const trimmed = history.length > MAX_HISTORY ? history.slice(-MAX_HISTORY) : history;
    await this.ctx.storage.put("history", trimmed);
  }

  // ÉTAPE 7 (Phase 2) — retire un message de l'historique (par seq) et diffuse une
  // frame {type:"delete",seq} aux clients connectés pour qu'il disparaisse à l'écran
  // immédiatement (le prochain reconnect rejoue l'historique sans ce message).
  private async deleteMessage(seq: number): Promise<void> {
    const history = await this.getHistory();
    const next = history.filter((m) => m.seq !== seq);
    await this.ctx.storage.put("history", next);
    const data = JSON.stringify({ type: "delete", seq });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(data);
      } catch {
        /* socket morte, ignorée */
      }
    }
    await this.touchIndex();
    this.log(`deleteMessage seq=${seq} → ${next.length} restants`);
  }

  // Phase 3 — purge une conversation entière : vide l'historique persisté, remet
  // seq/meta à zéro, renvoie un chat vide ({type:"history",messages:[]}) aux clients
  // connectés (le widget vide son état), et retire l'entrée `chat-index:` de la liste.
  private async purgeChat(): Promise<void> {
    // Phase 3b — on consigne que cette conversation a été purgée (compteur
    // persistant, PAS effacé ici) : la prochaine fois que ce client écrit, il
    // sera identifié comme « ancien client / returning ». Le DO garde la même clé
    // (chat:<clientId>) donc le compteur survit à la purge.
    const prior = (await this.ctx.storage.get<number>("returning")) ?? 0;
    await this.ctx.storage.put("returning", prior + 1);
    await this.ctx.storage.delete("history");
    await this.ctx.storage.delete("seq");
    await this.ctx.storage.delete("meta");
    await this.ctx.storage.delete("lastClientTypingAt");
    await this.ctx.storage.delete("lastTypingAt");
    const data = JSON.stringify({ type: "history", messages: [] });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(data); } catch { /* socket morte, ignorée */ }
    }
    await this.removeIndex();
    this.log("purgeChat — historique vidé, seq/meta remis à zéro, index retiré");
  }

  // Retire l'entrée `chat-index:<clientId>` du KV CHAT_INDEX (la conversation quitte
  // la liste « all conversations » de l'admin). Le ref = id du DO (indépendant de meta,
  // qui vient d'être effacé).
  private async removeIndex(): Promise<void> {
    try {
      const env = this.env as Record<string, unknown>;
      const kv = env.CHAT_INDEX as
        | { delete(key: string): Promise<void> }
        | undefined;
      if (!kv) { this.log("CHAT_INDEX introuvable — index non retiré"); return; }
      const ref = String(this.ctx.id?.name ?? "").replace(/^chat:/, "");
      if (!ref) return;
      await kv.delete("chat-index:" + ref);
      this.log(`removeIndex — chat-index:${ref} supprimé`);
    } catch (e) {
      this.log("removeIndex échec " + String(e));
    }
  }

  // Phase 2 — « le client est en train d'écrire » (vu par l'admin via /history).
  // Le widget envoie des frames typing au fil des frappes ; on retient le dernier
  // instant → vrai tant que moins de ~8 s ont passé.
  private async isClientTyping(): Promise<boolean> {
    const last = await this.ctx.storage.get<number>("lastClientTypingAt");
    if (!last) return false;
    return Date.now() - last < 8000;
  }

  // Métadonnées de la conversation (email + orderNumber posés au checkout — décision 27/11)
  async getMeta(): Promise<Record<string, unknown> | null> {
    return (await this.ctx.storage.get<Record<string, unknown>>("meta")) ?? null;
  }
  async setMeta(meta: Record<string, unknown>): Promise<void> {
    await this.ctx.storage.put("meta", meta);
  }

  // Index KV de la conversation pour la vue admin « all conversations ».
  // Durable Objects ne s'énumèrent pas globalement : on écrit une entrée
  // `chat-index:<clientId>` dans le KV (même namespace que VAPESPOT_ORDERS,
  // binding CHAT_INDEX) à CHAQUE activité (connexion, message client, push
  // admin). → l'admin lit la préfixe `chat-index:` avec la liste la plus récente
  // en tête. Couvre aussi les visiteurs qui écrivent SANS avoir passé commande.
  private async touchIndex(): Promise<void> {
    try {
      const env = this.env as Record<string, unknown>;
      const kv = env.CHAT_INDEX as
        | { put(key: string, value: string): Promise<void> }
        | undefined;
      if (!kv) {
        this.log("CHAT_INDEX introuvable — index non écrit");
        return;
      }
      const meta = (await this.getMeta()) ?? {};
      const ref = meta.ref
        ? String(meta.ref)
        : String(this.ctx.id?.name ?? "").replace(/^chat:/, "");
      if (!ref) return;
      // Phase 3b — « ancien client » : si cette conversation a déjà été purgée au
      // moins une fois (compteur `returning` persistant, non effacé par purgeChat),
      // on signale l'entrée index pour que l'admin voie qu'il revient.
      const prior = (await this.ctx.storage.get<number>("returning")) ?? 0;
      // Phase 4 — aperçu du dernier message (liste façon WhatsApp) + non-lus admin.
      const hist = await this.getHistory();
      const last = hist.length ? hist[hist.length - 1] : null;
      let lastText = last && last.kind === "image"
        ? "📷 Photo"
        : last && last.text ? String(last.text).replace(/\s+/g, " ").slice(0, 60) : "";
      if (last && last.from === "admin" && lastText) lastText = "You: " + lastText;
      const unread = (await this.ctx.storage.get<number>("unread")) ?? 0;
      const entry = {
        clientId: ref,
        label: meta.label ? String(meta.label) : "",
        email: meta.email ? String(meta.email) : "",
        orderNumber: meta.orderNumber ? String(meta.orderNumber) : "",
        returning: prior > 0,
        lastText,
        lastFrom: last ? (last.from === "admin" ? "admin" : "client") : "",
        unread,
        updatedAt: new Date().toISOString(),
      };
      await kv.put("chat-index:" + ref, JSON.stringify(entry));
    } catch (e) {
      this.log("touchIndex échec " + String(e));
    }
  }

  // Phase 4 — index « non-lus » : compteur persistant incrémenté à CHAQUE message
  // du client (texte ou image), remis à 0 quand l'admin ouvre le fil (/history).
  // Sert au badge rouge façon WhatsApp dans la liste des conversations.
  private async incUnread(): Promise<void> {
    try {
      const n = ((await this.ctx.storage.get<number>("unread")) ?? 0) + 1;
      await this.ctx.storage.put("unread", Math.min(n, 9999));
      await this.touchIndex(); // l'index porte le nouveau compte tout de suite
    } catch (e) {
      this.log("incUnread échec " + String(e));
    }
  }

  private async clearUnread(): Promise<void> {
    try {
      if (((await this.ctx.storage.get<number>("unread")) ?? 0) !== 0) {
        await this.ctx.storage.put("unread", 0);
        await this.touchIndex();
      }
    } catch {
      /* non bloquant */
    }
  }

  // Pousse un message à TOUTES les sockets connectées. getWebSockets() fonctionne
  // même pendant l'hibernation → l'admin→client rejoint le client parti/en veille.
  private async broadcast(msg: ChatMessage): Promise<void> {
    const data = JSON.stringify({ type: "message", message: msg });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(data);
      } catch {
        /* socket morte, ignorée */
      }
    }
    this.log(`broadcast seq=${msg.seq} à ${this.ctx.getWebSockets().length} socket(s)`);
  }

  // Étape 1 (Option B) — pousse la présence « l'admin écrit » aux sockets connectées
  // (le widget affiche « Support is typing… »). Signal volatil, non persisté.
  private async broadcastTypingToClient(active: boolean): Promise<void> {
    const data = JSON.stringify({ type: "typing", active });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(data);
      } catch {
        /* socket morte, ignorée */
      }
    }
  }

  // Étape 2 — confirme au client que son message (jusqu'à seq) a bien été reçu
  // chez l'admin (relais Telegram réussi) → bascule 1 coche → 2 coches.
  private async broadcastRead(upto: number): Promise<void> {
    const data = JSON.stringify({ type: "read", upto });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(data);
      } catch {
        /* socket morte, ignorée */
      }
    }
  }

  // Le client écrit → le DO affiche la pastille "typing…" côté admin via
  // api.sendChatAction (SANS message ni notification : Telegram retire la pastille
  // après ~5 s). Throttlé à ~4 s pour ne pas flouter l'API/l'UI.
  private async handleClientTyping(active: boolean): Promise<void> {
    if (!active) return; // l'arrêt n'appelle rien : la pastille s'efface seule
    const env = this.env as Record<string, unknown>;
    const token = env.TELEGRAM_BOT_TOKEN as string | undefined;
    const chatId = env.TELEGRAM_CHAT_ID as string | number | undefined;
    if (!token || !chatId) return;
    const last = (await this.ctx.storage.get<number>("lastTypingAt")) ?? 0;
    const now = Date.now();
    // Phase 2 : on retient le dernier instant de frappe (sans throttle) pour exposer
    // "clientTyping" à l'admin via /history. Le throttle ci-dessous ne concerne que
    // l'appel Telegram sendChatAction (éviter de flouter l'API).
    await this.ctx.storage.put("lastClientTypingAt", now);
    if (now - last < 4000) return; // throttlé ; on se souvient du dernier envoi
    await this.ctx.storage.put("lastTypingAt", now);
    const res = await fetch(`https://api.telegram.org/bot${token}/sendChatAction`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, action: "typing" }),
    }).catch(() => null);
    if (!res || res.status !== 200) {
      this.log(`sendChatAction KO ${res ? res.status : "network"}`);
    }
  }

  // Règle : ce DO (Worker dédié) n'envoie AU CLIENT que par WebSocket (étape 2).
  // Pour que l'ADMIN réponde, le DO doit identifier LA conversation atomique.
  // callback_data (≤ 64 octets) = clientId (clé du DO), posé par le widget (~22 car.).
  private async relayToAdmin(msg: ChatMessage): Promise<void> {
    if (msg.from !== "client") return;
    const env = this.env as Record<string, unknown>;
    const token = env.TELEGRAM_BOT_TOKEN as string | undefined;
    const chatId = env.TELEGRAM_CHAT_ID as string | number | undefined;
    if (!token || !chatId) {
      this.log("secrets Telegram manquants côté worker — message non relayé");
      return;
    }
    const meta = (await this.getMeta()) ?? {};
    const ref = meta.ref ? String(meta.ref) : (this.ctx.id?.name ?? "");
    const label = ref
      ? await this.adminLabel(ref, meta)
      : "Client · renseignement";
    if (!ref) return; // sans clé DO on ne peut pas faire remonter l'admin→client

    const caption = (msg.kind === "image"
      ? `📷 ${label}`
      : `💬 ${label}`) + (msg.text ? `\n\n${msg.text}` : "");

    const payload = {
      chat_id: chatId,
      text: caption,
      disable_notification: false,
      reply_markup: { inline_keyboard: [[{ text: "↩️ Reply", callback_data: ref }]] },
    };
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.status !== 200) {
      const t = await res.text().catch(() => "");
      this.log(`sendToAdmin KO ${res.status} ${t.slice(0, 120)}`);
    } else {
      // Étape 2 : confirmé reçu chez l'admin → le client passe à la double coche.
      await this.broadcastRead(msg.seq);
      this.log(`message client relayé à l'admin (${label})`);
    }
  }

  // Libellé humain montré à l'admin. Priorité à la commande (email + VS-XXXX) ;
  // avant commande : Visitor <libellé> fourni par le widget au 1er upgrade.
  // ÉTAPE 4 : confirmation « order attaché » injectée dans la conversation quand la
  // commande est épinglée (Cas A). Persistée + diffusée aux sockets connectées.
  private async attachOrderBubble(order: string, email: string, amount: string): Promise<void> {
    const totalPart = amount ? ` — total A$${amount}` : "";
    // 1) message vu COMME celui du client (from:"client" → bulle droite + heure +
    //    accusés ✓✓) : la "commande passée". Le client la voit comme SON message.
    const sys: ChatMessage = {
      from: "client",
      kind: "text",
      text: `🛒 Order ${order} has been placed${totalPart}.`,
      at: new Date().toISOString(),
      seq: await this.nextSeq(),
    };
    await this.appendMessage(sys);
    await this.broadcast(sys);
    // La commande a bien été reçue → le client passe tout de suite à la double coche.
    await this.broadcastRead(sys.seq);
    // 2) message de l'ADMIN (réponse à la commande — ton d'entreprise formel validé) :
    //    bulle gauche, comme s'il venait du support, pas d'un robot.
    const reply: ChatMessage = {
      from: "admin",
      kind: "text",
      text:
        `👋 Your order ${order} has been received and is now being processed. ` +
        `A member of our team will reply here shortly — usually within a couple of ` +
        `minutes — to confirm the details with you.`,
      at: new Date().toISOString(),
      seq: await this.nextSeq(),
    };
    await this.appendMessage(reply);
    await this.broadcast(reply);
  }

  private async adminLabel(ref: string, meta: Record<string, unknown>): Promise<string> {
    if (meta.email && meta.orderNumber) {
      return `${String(meta.orderNumber)} · ${String(meta.email)}`;
    }
    const friend =
      meta.label && String(meta.label).length > 0
        ? String(meta.label)
        : ref.slice(0, 6); // repli : début de la clé opaque
    return `Visitor ${friend} · renseignement · sans commande`;
  }

  // ÉTAPE 5 — image du client : stocke les octets dans KV CHAT_IMAGES, ajoute un
  // message image à l'historique, le diffuse (s'affiche chez le client), puis
  // sendPhoto à l'admin avec le bouton « ↩️ Reply » (callback_data = clientId).
  private async handleClientImage(bytes: ArrayBuffer): Promise<void> {
    const images = (this.env as Record<string, unknown>)?.CHAT_IMAGES as
      | { put(k: string, v: ArrayBuffer, o: object): Promise<void> }
      | undefined;
    if (!images) {
      this.log("CHAT_IMAGES introuvable côté worker — image non stockée");
      return;
    }
    const key = "i_" + crypto.randomUUID().replace(/-/g, "");
    try {
      await images.put(key, bytes, { expirationTtl: 7 * 24 * 3600 });
    } catch (e) {
      this.log("KV put image KO " + String(e));
      return;
    }
    // ÉTAPE 4 : légende optionnelle posée avant l'image (frame imageText) → consommée ici.
    let caption = "";
    try {
      caption = String((await this.ctx.storage.get(PENDING_IMG_TEXT)) ?? "");
      await this.ctx.storage.delete(PENDING_IMG_TEXT);
    } catch {
      /* ignoré */
    }
    const msg: ChatMessage = {
      from: "client",
      kind: "image",
      image: "/chatimg/" + key,
      text: caption || undefined,
      at: new Date().toISOString(),
      seq: await this.nextSeq(),
    };
    await this.appendMessage(msg);
    await this.incUnread(); // Phase 4 : badge non-lus admin
    await this.broadcast(msg);
    await this.relayImageToAdmin(msg, bytes);
  }

  // Relais image client → admin (sendPhoto multipart + étiquette + bouton Reply).
  private async relayImageToAdmin(msg: ChatMessage, bytes: ArrayBuffer): Promise<void> {
    const env = this.env as Record<string, unknown>;
    const token = env.TELEGRAM_BOT_TOKEN as string | undefined;
    const chatId = env.TELEGRAM_CHAT_ID as string | number | undefined;
    const meta = (await this.getMeta()) ?? {};
    const ref = meta.ref ? String(meta.ref) : (this.ctx.id?.name ?? "");
    if (!token || !chatId || !ref) {
      this.log("secrets Telegram manquants côté worker (image)");
      return;
    }
    const label = await this.adminLabel(ref, meta);
    const fd = new FormData();
    fd.set("chat_id", String(chatId));
    // ÉTAPE 4 : si le client a mis une légende, on l'ajoute à la photo côté admin.
    fd.set("caption", `📷 ${label}` + (msg.text ? `\n${msg.text}` : ""));
    fd.set("photo", new Blob([bytes], { type: "image/jpeg" }), "photo.jpg");
    fd.set(
      "reply_markup",
      JSON.stringify({
        inline_keyboard: [[{ text: "↩️ Reply", callback_data: ref }]],
      }),
    );
    const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
      method: "POST",
      body: fd,
    });
    if (res.status !== 200) {
      const t = await res.text().catch(() => "");
      this.log(`sendPhoto KO ${res.status} ${t.slice(0, 120)}`);
    } else {
      // Étape 2 : confirmé reçu chez l'admin → le client passe à la double coche.
      await this.broadcastRead(msg.seq);
      this.log(`image client relayée à l'admin (${label})`);
    }
  }

  private get metaName(): string | null {
    // Pas de variable d'instance frontière : lit depuis le storage si besoin d'un libellé.
    return null;
  }

  // ÉTAPE 6 — le client a quitté le site (0 WebSocket) : lui envoyer une
  // notification Web Push du navigateur, comme un message WhatsApp hors app.
  // Retourne true si la notif a été envoyée (et la souscription retirée si morte).
  private async notifyOfflineClient(msg: ChatMessage): Promise<boolean> {
    // Identifiant de la conversation → clé de sa souscription push.
    const meta = (await this.getMeta()) ?? {};
    const ref = meta.ref ? String(meta.ref) : "";
    if (!ref) return false;

    const env = this.env as Record<string, unknown>;
    const kv = env.CHAT_INDEX as
      | { get(key: string): Promise<string | null>; delete(key: string): Promise<void> }
      | undefined;
    const subRaw = kv ? await kv.get(PUSH_KEY_PREFIX + ref) : null;
    if (!subRaw) return false;

    let sub: { endpoint: string; keys?: { p256dh: string; auth: string } };
    try {
      sub = JSON.parse(subRaw) as { endpoint: string; keys?: { p256dh: string; auth: string } };
    } catch {
      return false;
    }
    if (!sub || !sub.endpoint) return false;

    const subject = String(env.VAPID_SUBJECT ?? "");
    const pub = String(env.VAPID_PUBLIC_KEY ?? "");
    const priv = String(env.VAPID_PRIVATE_KEY ?? "");
    if (!subject || !pub || !priv) {
      this.log("VAPID secrets manquants — push non envoyé");
      return false;
    }
    webpush.setVapidDetails(subject, pub, priv);

    const body =
      msg.kind === "image"
        ? "You received a photo from the Vape Spot support team."
        : msg.text || "You have a new message from the Vape Spot support team.";

    const payload = JSON.stringify({
      title: "Vape Spot",
      body,
      icon: "/favicon-192.png",
      badge: "/favicon-16.png",
      tag: `chat-${ref}`,
      data: { url: "/?openChat=1" },
    });

    try {
      await webpush.sendNotification(sub, payload);
      return true;
    } catch (err) {
      // 404/410 = la souscription du navigateur est morte/désactivée → on la retire.
      const sc =
        typeof err === "object" && err !== null && "statusCode" in err
          ? Number((err as { statusCode?: unknown }).statusCode)
          : 0;
      if (sc === 404 || sc === 410) {
        this.log(`souscription push mortière (${sc}) → supprimée pour ${ref}`);
        try {
          await kv?.delete(PUSH_KEY_PREFIX + ref);
        } catch {
          /* ignoré */
        }
      }
      return false;
    }
  }

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  private log(...a: unknown[]): void {
    console.log("[ChatRoom]", this.ctx.name ?? "", ...a);
  }
}

// ----------------------------------------------------------------------------
// Export par défaut : petit serveur HTTP du Worker (health + débogage DO).
// ----------------------------------------------------------------------------
type Env = Record<string, unknown> & {
  ORDER_COUNTER?: DurableObjectNamespace;
  CHAT_ROOM?: DurableObjectNamespace;
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    }

    // Utile uniquement pour vérifier que le ChatRoom est atteignable (ÉTAPE 1).
    // /chat-debug?name=<clé> → appelle le ChatRoom sans WebSocket et renvoie son état.
    if (url.pathname === "/chat-debug" && env.CHAT_ROOM) {
      const name = url.searchParams.get("name") ?? "debug";
      const id = env.CHAT_ROOM.idFromName(name);
      const stub = env.CHAT_ROOM.get(id);
      try {
        const res = await stub.fetch(new Request("https://x/history"));
        const body = await res.text();
        return new Response(`ChatRoom [${name}] répond: ${body}`, { status: 200 });
      } catch (e) {
        return new Response("ChatRoom [${name}] erreur: " + String(e), { status: 500 });
      }
    }

    return new Response("vapespot-orders-do", { status: 200 });
  },
};