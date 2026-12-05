var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/index.ts
import { DurableObject } from "cloudflare:workers";
var OrderCounter = class extends DurableObject {
  static {
    __name(this, "OrderCounter");
  }
  async next() {
    const raw = await this.ctx.storage.get("n");
    const n = (raw ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return n;
  }
};
var MAX_HISTORY = 500;
var ChatRoom = class extends DurableObject {
  static {
    __name(this, "ChatRoom");
  }
  // --------------------------------------------------------------------------
  // Point d'entrée unique. Deux sortes d'appels possibles :
  //   1. Upgrade WebSocket du client → request.webSocket est présent (ÉTAPE 2 en
  //      parle ; ici la pièce sait l'accepter et rejouer l'historique).
  //   2. Push POST admin/système (webhook Telegram → ÉTAPE 3) → request.method POST.
  // --------------------------------------------------------------------------
  async fetch(request) {
    if (request.webSocket) {
      const ws = request.webSocket;
      this.ctx.acceptWebSocket(ws);
      this.log("client connect\xE9 (upgrade)");
      const u = new URL(request.url);
      const ref = u.searchParams.get("ref");
      const username = u.searchParams.get("username");
      const email = u.searchParams.get("email");
      const order = u.searchParams.get("order");
      const amount = u.searchParams.get("amount");
      const meta = await this.getMeta() ?? {};
      const preOrder = !!(meta.email && meta.orderNumber);
      let changed = false;
      if (ref && !meta.ref) {
        meta.ref = ref;
        changed = true;
      }
      if (username && !meta.label) {
        meta.label = username;
        changed = true;
      }
      if (email && order) {
        meta.email = email;
        meta.orderNumber = order;
        meta.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
        changed = true;
        this.log(`conversation \xE9pingl\xE9e sur ${order} \xB7 ${email}`);
      }
      if (changed) await this.setMeta(meta);
      if (email && order && !preOrder) {
        await this.attachOrderBubble(order, email, amount || "");
      }
      const history = await this.getHistory();
      if (history.length > 0) {
        ws.send(JSON.stringify({ type: "history", messages: history }));
      }
      return new Response(null, { status: 101 });
    }
    if (request.method === "POST") {
      let payload = {};
      try {
        payload = await request.json();
      } catch {
      }
      const text = typeof payload.text === "string" ? payload.text : "";
      const image = typeof payload.image === "string" ? payload.image : "";
      if (!text && !image) {
        return this.json({ ok: false, error: "missing_text_or_image" }, 400);
      }
      const msg = {
        from: "admin",
        kind: image ? "image" : "text",
        text: text || void 0,
        image: image || void 0,
        at: (/* @__PURE__ */ new Date()).toISOString(),
        seq: await this.nextSeq()
      };
      await this.appendMessage(msg);
      await this.broadcast(msg);
      return this.json({ ok: true, seq: msg.seq });
    }
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/history") {
      return this.json({ messages: await this.getHistory(), meta: await this.getMeta() });
    }
    return new Response("ChatRoom " + (this.metaName ?? ""), { status: 200 });
  }
  // --------------------------------------------------------------------------
  // Handlers WebSocket (rappelés par le runtime, y compris après hibernation)
  // --------------------------------------------------------------------------
  // Message entrant du client → stocké + relaie vers Telegram (bloqué à ÉTAPE 3).
  async webSocketMessage(ws, data) {
    if (data instanceof ArrayBuffer) {
      await this.handleClientImage(data);
      return;
    }
    let raw = "";
    if (typeof data === "string") raw = data;
    let msg;
    try {
      const parsed = JSON.parse(raw);
      msg = {
        from: "client",
        kind: parsed.kind === "image" ? "image" : "text",
        text: typeof parsed.text === "string" ? parsed.text : "",
        image: typeof parsed.image === "string" ? parsed.image : void 0,
        at: (/* @__PURE__ */ new Date()).toISOString(),
        seq: await this.nextSeq()
      };
    } catch {
      msg = {
        from: "client",
        kind: "text",
        text: raw,
        at: (/* @__PURE__ */ new Date()).toISOString(),
        seq: await this.nextSeq()
      };
    }
    if (msg.kind === "text" && !msg.text) return;
    await this.appendMessage(msg);
    await this.broadcast(msg);
    const meta = await this.getMeta() ?? {};
    if (!meta.welcomeSent) {
      meta.welcomeSent = true;
      await this.setMeta(meta);
      const welcome = {
        from: "system",
        kind: "text",
        text: "Hey! \u{1F44B} We got your message \u2014 a real person will be with you shortly, usually within a couple of minutes. Thanks for reaching out!",
        at: (/* @__PURE__ */ new Date()).toISOString(),
        seq: await this.nextSeq()
      };
      await this.appendMessage(welcome);
      await this.broadcast(welcome);
    }
    await this.relayToAdmin(msg);
  }
  async webSocketClose(ws, code, reason, wasClean) {
    this.log(`client d\xE9connect\xE9 (${code} ${reason})`);
  }
  async webSocketError(ws, error) {
    this.log(`erreur websocket ${String(error)}`);
  }
  // --------------------------------------------------------------------------
  // Helpers internes
  // --------------------------------------------------------------------------
  async nextSeq() {
    const s = await this.ctx.storage.get("seq") ?? 0;
    const seq = s + 1;
    await this.ctx.storage.put("seq", seq);
    return seq;
  }
  async getHistory() {
    return await this.ctx.storage.get("history") ?? [];
  }
  async appendMessage(msg) {
    const history = await this.getHistory();
    history.push(msg);
    const trimmed = history.length > MAX_HISTORY ? history.slice(-MAX_HISTORY) : history;
    await this.ctx.storage.put("history", trimmed);
  }
  // Métadonnées de la conversation (email + orderNumber posés au checkout — décision 27/11)
  async getMeta() {
    return await this.ctx.storage.get("meta") ?? null;
  }
  async setMeta(meta) {
    await this.ctx.storage.put("meta", meta);
  }
  // Pousse un message à TOUTES les sockets connectées. getWebSockets() fonctionne
  // même pendant l'hibernation → l'admin→client rejoint le client parti/en veille.
  async broadcast(msg) {
    const data = JSON.stringify({ type: "message", message: msg });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(data);
      } catch {
      }
    }
    this.log(`broadcast seq=${msg.seq} \xE0 ${this.ctx.getWebSockets().length} socket(s)`);
  }
  // Règle : ce DO (Worker dédié) n'envoie AU CLIENT que par WebSocket (étape 2).
  // Pour que l'ADMIN réponde, le DO doit identifier LA conversation atomique.
  // callback_data (≤ 64 octets) = clientId (clé du DO), posé par le widget (~22 car.).
  async relayToAdmin(msg) {
    if (msg.from !== "client") return;
    const env = this.env;
    const token = env.TELEGRAM_BOT_TOKEN;
    const chatId = env.TELEGRAM_CHAT_ID;
    if (!token || !chatId) {
      this.log("secrets Telegram manquants c\xF4t\xE9 worker \u2014 message non relay\xE9");
      return;
    }
    const meta = await this.getMeta() ?? {};
    const ref = meta.ref ? String(meta.ref) : this.ctx.id?.name ?? "";
    const label = ref ? await this.adminLabel(ref, meta) : "Client \xB7 renseignement";
    if (!ref) return;
    const caption = (msg.kind === "image" ? `\u{1F4F7} ${label}` : `\u{1F4AC} ${label}`) + (msg.text ? `

${msg.text}` : "");
    const payload = {
      chat_id: chatId,
      text: caption,
      disable_notification: false,
      reply_markup: { inline_keyboard: [[{ text: "\u21A9\uFE0F Reply", callback_data: ref }]] }
    };
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (res.status !== 200) {
      const t = await res.text().catch(() => "");
      this.log(`sendToAdmin KO ${res.status} ${t.slice(0, 120)}`);
    } else {
      this.log(`message client relay\xE9 \xE0 l'admin (${label})`);
    }
  }
  // Libellé humain montré à l'admin. Priorité à la commande (email + VS-XXXX) ;
  // avant commande : Visitor <libellé> fourni par le widget au 1er upgrade.
  // ÉTAPE 4 : confirmation « order attaché » injectée dans la conversation quand la
  // commande est épinglée (Cas A). Persistée + diffusée aux sockets connectées.
  async attachOrderBubble(order, email, amount) {
    const totalPart = amount ? ` \xB7 A$${amount}` : "";
    const msg = {
      from: "system",
      kind: "text",
      text: `\u{1F389} Order ${order} is attached to this chat${totalPart}. 

Thanks, we've got it! A real person will be with you shortly, usually within a couple of minutes.`,
      at: (/* @__PURE__ */ new Date()).toISOString(),
      seq: await this.nextSeq()
    };
    await this.appendMessage(msg);
    await this.broadcast(msg);
  }
  async adminLabel(ref, meta) {
    if (meta.email && meta.orderNumber) {
      return `${String(meta.orderNumber)} \xB7 ${String(meta.email)}`;
    }
    const friend = meta.label && String(meta.label).length > 0 ? String(meta.label) : ref.slice(0, 6);
    return `Visitor ${friend} \xB7 renseignement \xB7 sans commande`;
  }
  // ÉTAPE 5 — image du client : stocke les octets dans KV CHAT_IMAGES, ajoute un
  // message image à l'historique, le diffuse (s'affiche chez le client), puis
  // sendPhoto à l'admin avec le bouton « ↩️ Reply » (callback_data = clientId).
  async handleClientImage(bytes) {
    const images = this.env?.CHAT_IMAGES;
    if (!images) {
      this.log("CHAT_IMAGES introuvable c\xF4t\xE9 worker \u2014 image non stock\xE9e");
      return;
    }
    const key = "i_" + crypto.randomUUID().replace(/-/g, "");
    try {
      await images.put(key, bytes, { expirationTtl: 7 * 24 * 3600 });
    } catch (e) {
      this.log("KV put image KO " + String(e));
      return;
    }
    const msg = {
      from: "client",
      kind: "image",
      image: "/chatimg/" + key,
      at: (/* @__PURE__ */ new Date()).toISOString(),
      seq: await this.nextSeq()
    };
    await this.appendMessage(msg);
    await this.broadcast(msg);
    await this.relayImageToAdmin(msg, bytes);
  }
  // Relais image client → admin (sendPhoto multipart + étiquette + bouton Reply).
  async relayImageToAdmin(msg, bytes) {
    const env = this.env;
    const token = env.TELEGRAM_BOT_TOKEN;
    const chatId = env.TELEGRAM_CHAT_ID;
    const meta = await this.getMeta() ?? {};
    const ref = meta.ref ? String(meta.ref) : this.ctx.id?.name ?? "";
    if (!token || !chatId || !ref) {
      this.log("secrets Telegram manquants c\xF4t\xE9 worker (image)");
      return;
    }
    const label = await this.adminLabel(ref, meta);
    const fd = new FormData();
    fd.set("chat_id", String(chatId));
    fd.set("caption", `\u{1F4F7} ${label}`);
    fd.set("photo", new Blob([bytes], { type: "image/jpeg" }), "photo.jpg");
    fd.set(
      "reply_markup",
      JSON.stringify({
        inline_keyboard: [[{ text: "\u21A9\uFE0F Reply", callback_data: ref }]]
      })
    );
    const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
      method: "POST",
      body: fd
    });
    if (res.status !== 200) {
      const t = await res.text().catch(() => "");
      this.log(`sendPhoto KO ${res.status} ${t.slice(0, 120)}`);
    } else {
      this.log(`image client relay\xE9e \xE0 l'admin (${label})`);
    }
  }
  get metaName() {
    return null;
  }
  json(body, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" }
    });
  }
  log(...a) {
    console.log("[ChatRoom]", this.ctx.name ?? "", ...a);
  }
};
var index_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" }
      });
    }
    if (url.pathname === "/chat-debug" && env.CHAT_ROOM) {
      const name = url.searchParams.get("name") ?? "debug";
      const id = env.CHAT_ROOM.idFromName(name);
      const stub = env.CHAT_ROOM.get(id);
      try {
        const res = await stub.fetch(new Request("https://x/history"));
        const body = await res.text();
        return new Response(`ChatRoom [${name}] r\xE9pond: ${body}`, { status: 200 });
      } catch (e) {
        return new Response("ChatRoom [${name}] erreur: " + String(e), { status: 500 });
      }
    }
    return new Response("vapespot-orders-do", { status: 200 });
  }
};
export {
  ChatRoom,
  OrderCounter,
  index_default as default
};
//# sourceMappingURL=index.js.map
