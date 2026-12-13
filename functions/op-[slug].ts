// Étape 2 — Route admin secrète /op-<8chars> (noindex).
// Seul accès à l'URL+password ; cookie HMAC signé (COOKIE_SECRET).
// L'admin voit les commandes, saisit les comptes de paiement ROTATIFS
// (PayID / Bank / Crypto) et déclenche MANUELLEMENT le message ② d'instructions.
// Brevo suspendu depuis le 21/11 : AUCUN email client ne part plus — chaque
// action (②③④⑤⑥) envoie au bot Telegram INTERNE du shop (@vapespot_orders_bot)
// une version RICHE au DESIGN du preview (parse_mode=HTML Telegram : gras, code
// monospace, émoticônes — construite par _lib/tgMessages) ; l'admin la transmet
// à son client dans la conversation @vapespot_store. Pas de mention « message
// @vapespot_store » dans ces messages : le client est DÉJÀ dans cette
// conversation (règle utilisatrice 22/11). sendEmail reste codé dans brevo.ts
// (rien supprimé) et mail.html sert encore aux previews de l'admin.
// Règle validée (20/11) : TOUS les moyens remplis partent ENSEMBLE dans un
// seul message, le client choisit. Champ vide = moyen sauté.
// ⚠️ Jamais de $300 ici : le message ② n'en parle pas (règle validée, seul ④).
import { escapeHtml, fmtAud } from "./_lib/html";
import {
  loginAllowed, loginBump, loginReset,
  signCookie, verifyCookie, readCookie,
  adminCookieHeader, adminCookieSet,
  csrfToken, csrfValid, adminError,
} from "./_lib/auth";
import { getOrder, listOrders, putOrder, isExpiredOrder, deleteOrder } from "./_lib/orders";
import { emailPaymentInstructions, emailCongrats, emailDeparture, emailDelivered, emailCancelled, type PaymentOptions, type PayIdOptions, type BankOptions, type CryptoOptions } from "./_lib/emails";
import { tgPaymentInstructions, chatPaymentInstructions, chatPaymentInstructionsSelective, tgCongrats, tgDeparture, tgDelivered, tgCancelled, chatCancelled, METHOD_LABELS } from "./_lib/tgMessages";
import { sendTelegram, replyButtonMarkup } from "./_lib/telegram";
import type { Order } from "./_lib/types";
import { PAYMENT_WINDOW_MIN } from "./_lib/types";

/** Slug admin (8 chars) — partie de l'URL secrète. */
const ADMIN_SLUG = "kx9vq7wd";

function ctEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const json = (o: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(o), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });

// Phase 1 — pousse admin→client au ChatRoom (MÊME mécanisme que telegram-webhook.ts :
// route /push du DO). Réutilisé par toutes les actions du chat depuis la page admin.
async function pushToChat(
  env: any,
  clientId: string,
  payload: { text?: string; image?: string; typing?: boolean; replyTo?: number }
): Promise<{ ok: boolean; error?: string }> {
  if (!clientId) return { ok: false, error: "missing_client_id" };
  try {
    const id = env.CHAT_ROOM.idFromName("chat:" + clientId);
    const stub = env.CHAT_ROOM.get(id);
    const res = await stub.fetch("https://x/push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return { ok: false, error: "push_failed_" + res.status };
    return { ok: true };
  } catch {
    return { ok: false, error: "chat_unreachable" };
  }
}

// Phase 1 — stocke une photo (octets) dans KV CHAT_IMAGES → clé "/chatimg/..." qu'on
// pousse au DO. Miroir local de `storeAdminPhoto` (telegram-webhook.ts) pour l'upload
// d'une photo depuis la page admin (pas de chemin Telegram).
// 04/12 FIX : la Pages function écrit par le binding du WORKER (via le DO) et plus
// par son propre binding KV, car celui-ci atteint son quota quotidien (« KV put()
// limit exceeded for the day ») alors que le worker conserve du budget.
async function storePhotoBytes(env: any, cid: string, bytes: ArrayBuffer): Promise<string | null> {
  try {
    const chatId = env.CHAT_ROOM.idFromName("chat:" + String(cid).slice(0, 64));
    const stub = env.CHAT_ROOM.get(chatId);
    const res = await stub.fetch(
      new Request("https://x/store-image", { method: "POST", body: bytes })
    );
    const data = (await res.json().catch(() => null)) as { key?: string } | null;
    return data && typeof data.key === "string" ? data.key : null;
  } catch {
    return null;
  }
}

// 04/12 FIX quota KV : la Pages function écrit ses commandes (order:<id>) via ce DO
// (binding worker, budget dispo) au lieu de son propre binding KV, épuisé pour la
// journée (« KV put() limit exceeded for the day »). Même namespace que
// VAPESPOT_ORDERS (binding CHAT_INDEX côté worker). Retourne l'erreur exacte.
async function storeOrderViaWorker(env: any, order: Order): Promise<string | null> {
  try {
    const id = env.CHAT_ROOM.idFromName("chat:store");
    const stub = env.CHAT_ROOM.get(id);
    const res = await stub.fetch(
      new Request("https://x/store-order", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key: "order:" + order.id,
          value: JSON.stringify(order),
        }),
      })
    );
    const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string; detail?: string } | null;
    if (res.ok && data && data.ok) return null;
    return (data && (data.detail || data.error)) || "store_failed";
  } catch {
    return "store_unreachable";
  }
}

// ─────────────────────────── HTML ───────────────────────────
// ────────────────────────────────────────────────────────────────
// REFONTE ADMIN — Phase 4. Style épuré/aéré aligné sur le site public :
//   fond blanc-lavande, cartes blanches, accent violet #7C3AED,
//   sidebar 300–340px (comme l'accueil), header en haut, barre basse
//   à 3 boutons (Commandes · Chat · Telegram). Grille mobile-friendly.
// ────────────────────────────────────────────────────────────────
function sidebarHTML(section: "orders" | "chat", activeStatus: string, counts: Record<string, number>, chatCount: number): string {
  const item = (href: string, icon: string, label: string, on: boolean, badge?: number) =>
    `<a class="sb-item${on ? " on" : ""}" href="${href}"><span class="sb-ic">${icon}</span><span class="sb-lb">${escapeHtml(label)}</span>` +
    (badge !== undefined && badge > 0 ? `<span class="sb-badge">${badge}</span>` : "") +
    `</a>`;
  // « Tous » seul est dans la liste des statuts. Commandes affiche la pile
  // « non payées » par défaut (ce que l'admin doit traiter en premier).
  const statusItem = (f: { value: string; label: string; icon: string }) => {
    const n = counts[f.value] || 0;
    return `<a class="sb-item st${activeStatus === f.value ? " on" : ""}" href="${f.value ? "?status=" + encodeURIComponent(f.value) : "?"}">` +
      `<span class="sb-stdot" style="background:${statusColor(f.value)}"></span>` +
      `<span class="sb-lb">${escapeHtml(f.label)}</span>` +
      (n > 0 ? `<span class="sb-badge">${n}</span>` : "") +
      `</a>`;
  };
  return (
    `<aside class="sidebar" id="sidebar">` +
    `<div class="sb-brand"><span class="sb-dot"></span><span class="sb-name">Vape Spot</span><span class="sb-sub">Admin</span></div>` +
    `<nav class="sb-group">` +
    item("?", "🛍️", "Commandes", section === "orders" && activeStatus === "", undefined) +
    item("?view=chat", "💬", "Chat", section === "chat", chatCount) +
    `</nav>` +
    `<p class="sb-label">PAR STATUT</p>` +
    `<nav class="sb-group">` +
    STATUS_FILTERS.map(statusItem).join("") +
    `</nav>` +
    `<p class="sb-label">AUTRES</p>` +
    `<nav class="sb-group"><div class="sb-empty">À venir</div></nav>` +
    `<div class="sb-foot"><a class="sb-item" href="#" onclick="logout();return false"><span class="sb-ic">↪</span><span class="sb-lb">Déconnexion</span></a></div>` +
    `</aside>`
  );
}

// Header d'app partagé : burger (mobile) + marque « Vape Spot Admin » + titre de
// page + sous-titre. Utilisé par les pages Commandes et Chat pour un rendu constant.
function topHeader(pageTitle: string, sub: string): string {
  return (
    `<header class="topbar"><button class="burger" onclick="toggleSidebar()">☰</button>` +
    `<span class="tb-dot"></span>` +
    `<div class="tb-brand">Vape Spot&nbsp;Admin</div>` +
    `<div class="tb-sep"></div>` +
    `<div class="tb-titlewrap"><h1>${escapeHtml(pageTitle)}</h1><div class="sub">${sub}</div></div></header>`
  );
}

function bottomBar(section: "orders" | "chat"): string {
  const b = (href: string, label: string, icon: string, on: boolean) =>
    `<a class="bb-item${on ? " on" : ""}" href="${href}"><span class="bb-ic">${icon}</span><span class="bb-lb">${escapeHtml(label)}</span></a>`;
  return (
    `<nav class="bottombar">` +
    b("?view=orders", "Commandes", "🛍️", section === "orders") +
    b("?view=chat", "Chat", "💬", section === "chat") +
    `<a class="bb-item" href="https://t.me/vapespot_store" target="_blank" rel="noopener"><span class="bb-ic"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="#229ED9" d="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z"/></svg></span><span class="bb-lb">Telegram</span></a>` +
    `</nav>`
  );
}

function statusColor(v: string): string {
  switch (v) {
    case "pending_payment": return "#b45309";
    case "paid": return "#16a34a";
    case "at_warehouse": return "#0ea5e9";
    case "in_transit": return "#7C3AED";
    case "delivery_failed": return "#dc2626";
    case "delivered": return "#2563eb";
    case "cancelled": return "#9ca3af";
    default: return "#7C3AED";
  }
}

function pageShell(title: string, body: string, csrf: string): string {
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="robots" content="noindex,nofollow"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta http-equiv="Cache-Control" content="no-store">` +
    `<title>${escapeHtml(title)}</title><style>` +
    `:root{--bg:#f6f5fb;--card:#ffffff;--edge:#e7e5ef;--txt:#16151c;--mut:#6f6b85;--acc:#7C3AED;--acc-d:#5b21b6;--accx:#6d28d9;--onacc:#ffffff;--hover:#f4f1fd;--ok:#16a34a;--okbg:#e7f6ee;--warn:#b45309;--warnbg:#fdf3e6;--err:#dc2626;--errbg:#fdeeed}` +
    `*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--txt);min-height:100vh}` +
    `a{text-decoration:none;color:inherit}` +
    // Layout global : sidebar fixe à gauche + contenu à droite.
    `.app{display:flex;min-height:100vh}` +
    `.sidebar{width:300px;flex:0 0 300px;background:#fff;border-right:1px solid var(--edge);padding:22px 14px 18px;position:sticky;top:0;height:100vh;overflow-y:auto;display:flex;flex-direction:column;gap:2px}` +
    `.sb-brand{display:flex;align-items:center;gap:10px;padding:4px 10px 18px}` +
    `.sb-brand .sb-dot{width:10px;height:10px;border-radius:99px;background:var(--acc)}` +
    `.sb-brand .sb-name{font-size:16px;font-weight:800;letter-spacing:.2px}` +
    `.sb-brand .sb-sub{font-size:11px;color:var(--mut);font-weight:600;background:var(--hover);padding:2px 8px;border-radius:99px;margin-left:2px;text-transform:uppercase;letter-spacing:.4px}` +
    `.sb-label{font-size:11px;font-weight:600;letter-spacing:.12em;color:var(--acc);text-transform:uppercase;padding:16px 10px 6px;margin:0}` +
    `.sb-group{display:flex;flex-direction:column;gap:1px}` +
    `.sb-item{display:flex;align-items:center;gap:12px;padding:11px 12px;border-radius:11px;font-size:15px;font-weight:500;color:var(--txt);transition:background .12s}` +
    `.sb-item:hover{background:var(--hover)}` +
    `.sb-item.on{background:var(--hover);color:var(--acc);font-weight:700}` +
    `.sb-item .sb-ic{width:22px;text-align:center;font-size:16px}` +
    `.sb-item .sb-lb{flex:1;min-width:0}` +
    `.sb-item.st{padding:8px 12px;font-size:14px;font-weight:500;color:var(--txt)}` +
    `.sb-item.st.on{background:var(--hover);color:var(--acc);font-weight:700}` +
    `.sb-stdot{width:8px;height:8px;border-radius:99px;display:inline-block;flex:0 0 8px;margin-left:7px}` +
    `.sb-badge{min-width:20px;height:20px;padding:0 6px;border-radius:99px;background:var(--acc);color:#fff;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center}` +
    `.sb-empty{font-size:13px;color:var(--mut);padding:10px 12px;font-style:italic}` +
    `.sb-foot{margin-top:auto;padding-top:10px;border-top:1px solid var(--edge)}` +
    `.main{flex:1;min-width:0;display:flex;flex-direction:column;min-height:100vh}` +
    // Header d'app en haut : bandeau fixe, fond blanc, bordure basse, dot violet.
    `.topbar{position:sticky;top:0;z-index:40;display:flex;align-items:center;gap:12px;padding:14px 26px;background:rgba(255,255,255,.94);backdrop-filter:blur(6px);border-bottom:1px solid var(--edge)}` +
    `.topbar .tb-dot{width:11px;height:11px;border-radius:99px;background:var(--acc);flex:0 0 auto}` +
    `.topbar .tb-brand{font-size:13px;font-weight:800;letter-spacing:.1px;color:var(--acc);white-space:nowrap}` +
    `.topbar .tb-sep{width:1px;height:22px;background:var(--edge);flex:0 0 auto}` +
    `.topbar .tb-titlewrap{min-width:0}` +
    `.topbar h1{font-size:19px;margin:0;font-weight:800;letter-spacing:.2px;line-height:1.2}` +
    `.topbar .sub{color:var(--mut);font-size:12.5px;margin-top:2px;line-height:1.35}` +
    `.topbar .burger{display:none;background:transparent;border:1px solid var(--edge);border-radius:9px;width:38px;height:38px;font-size:18px;cursor:pointer;color:var(--txt);flex:0 0 auto}` +
    `.content{padding:12px 26px 92px;flex:1;max-width:1180px;width:100%}` +
    // Barre basse fixe à 3 boutons (Commandes · Chat · Telegram).
    `.bottombar{position:fixed;left:0;right:0;bottom:0;z-index:30;background:#fff;border-top:1px solid var(--edge);display:flex;justify-content:center;gap:6px;padding:8px;padding-bottom:calc(8px + env(safe-area-inset-bottom,0px))}` +
    `.bottombar .bb-item{display:flex;flex-direction:column;align-items:center;gap:2px;padding:7px 22px;border-radius:12px;font-size:11px;font-weight:600;color:var(--mut)}` +
    `.bottombar .bb-item.on{color:var(--acc)}` +
    `.bottombar .bb-item .bb-ic{font-size:18px}` +
    // Sur mobile : sidebar repliée, ouverte par le burger en overlay.
    `@media(max-width:860px){` +
    `.sidebar{position:fixed;left:0;top:0;bottom:0;z-index:60;transform:translateX(-105%);transition:transform .18s ease}` +
    `.sidebar.open{transform:translateX(0)}` +
    `.sb-backdrop{position:fixed;inset:0;background:rgba(20,17,30,.45);z-index:55;display:none}` +
    `.sb-backdrop.open{display:block}` +
    `.topbar .burger{display:block}` +
    `.content{padding:12px 14px 92px}` +
    `.bottombar{justify-content:space-between;gap:2px}` +
    `.bottombar .bb-item{padding:7px 8px;flex:1;max-width:120px}` +
    `` +
    `}` +
    // ── Composants existants conservés, repassés en thème clair ──
    `.btn{background:var(--acc);color:var(--onacc);border:0;border-radius:9px;padding:9px 15px;font-size:13px;font-weight:700;cursor:pointer;display:inline-block}` +
    `.btn.ghost{background:#fff;color:var(--txt);border:1px solid var(--edge)}` +
    `.btn.green{background:var(--ok);color:#fff}.btn.danger{background:var(--errbg);color:var(--err);border:1px solid #f3c1c1}` +
    `.btn.kill{background:var(--errbg);color:var(--err);border:1px solid #efb3b3}.btn.kill:hover{background:#fbd9d9}.btn:disabled{opacity:.45;cursor:not-allowed}` +
    `.card{background:var(--card);border:1px solid var(--edge);border-radius:14px;padding:16px 18px;margin-bottom:13px;box-shadow:0 1px 2px rgba(30,20,70,.04)}` +
    `.row{display:flex;flex-wrap:wrap;gap:8px 18px;align-items:center}` +
    `.mut{color:var(--mut);font-size:13px}.pill{display:inline-block;padding:2px 9px;border-radius:99px;font-size:11px;font-weight:700}` +
    `.pill.pending{background:var(--warnbg);color:var(--warn)}.pill.paid{background:var(--okbg);color:var(--ok)}` +
    `.pill.cancelled{background:var(--errbg);color:var(--err)}` +
    `.pill.other{background:var(--hover);color:var(--mut)}` +
    `label{display:block;font-size:12px;font-weight:700;color:var(--mut);margin:12px 0 5px;text-transform:uppercase;letter-spacing:.4px}` +
    `input,select,textarea{width:100%;background:#fff;border:1px solid var(--edge);border-radius:9px;color:var(--txt);padding:10px 12px;font-size:14px}` +
    `textarea{min-height:84px;resize:vertical;font-family:ui-monospace,Consolas,monospace;font-size:12px}` +
    `.grid{display:grid;grid-template-columns:1fr;gap:14px}.login-card{max-width:380px;margin:9vh auto 0}` +
    `details.pre{background:#faf9ff;border:1px solid var(--edge);border-radius:12px;margin-top:12px;padding:10px 12px}` +
    `details.pre summary{cursor:pointer;color:var(--acc);font-size:13px;font-weight:700}` +
    `iframe.mail{width:100%;height:460px;border:1px solid var(--edge);border-radius:9px;background:#fff;margin-top:10px}` +
    `.banner{padding:11px 15px;border-radius:10px;margin:0 0 14px;font-size:14px;display:none}` +
    `.banner.ok{background:var(--okbg);color:var(--ok);display:block}.banner.err{background:var(--errbg);color:var(--err);display:block}` +
    `.empty{color:var(--mut);text-align:center;padding:40px 0;font-size:14px}` +
    `table.mini{width:100%;border-collapse:collapse;font-size:13px;margin-top:6px}` +
    `table.mini th{text-align:left;color:var(--mut);font-size:11px;text-transform:uppercase;padding:4px 6px}` +
    `table.mini td{padding:5px 6px;border-top:1px solid #efeef7}` +
    `.mgroup{background:#f7f5ff;border:1px solid var(--edge);border-radius:10px;padding:12px 14px}` +
    `.mgroup+.mgroup{margin-top:10px}` +
    `.mhead{font-weight:800;font-size:12px;text-transform:uppercase;letter-spacing:.4px;color:var(--acc);margin-bottom:2px}` +
    `.f2{display:grid;grid-template-columns:1fr 1fr;gap:0 12px}` +
    `.pager{display:flex;gap:10px;align-items:center;justify-content:center;margin-top:18px;color:var(--mut);font-size:13px}` +
    `.pager .pg-btn{background:#fff;border:1px solid var(--edge);color:var(--txt);border-radius:99px;padding:7px 15px;font-size:12.5px;font-weight:700;cursor:pointer}` +
    `.pager .pg-btn:hover{background:var(--hover)}` +
    `@media(max-width:480px){.f2{grid-template-columns:1fr}}` +
    `@media(min-width:760px){.grid{grid-template-columns:1fr 1fr}}` +
    `.chat-ovl{position:fixed;inset:0;background:rgba(22,18,34,.5);display:flex;align-items:center;justify-content:center;z-index:50;padding:16px}` +
    `.chat-box{background:var(--card);border:1px solid var(--edge);border-radius:15px;width:100%;max-width:520px;max-height:86vh;display:flex;flex-direction:column;overflow:hidden}` +
    `.chat-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-bottom:1px solid var(--edge);font-size:13px;color:var(--mut);font-weight:700}` +
    `.chat-head .who{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}` +
    `.chat-head b{color:var(--txt)}` +
    `.chat-x{background:transparent;border:0;color:var(--mut);font-size:22px;cursor:pointer;line-height:1}` +
    `.chat-body{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:9px;background:#fbfaff}` +
    `.chatrow{max-width:80%;padding:8px 11px;border-radius:13px;font-size:13px;line-height:1.45;white-space:pre-wrap;word-break:break-word;position:relative}` +
    `.chatrow.me{align-self:flex-end;background:var(--acc);color:#fff}` +
    `.chatrow.them{align-self:flex-start;background:#f0edf9;color:var(--txt)}` +
    `.chatrow.sys{align-self:center;background:transparent;border:1px solid var(--edge);color:var(--mut);font-style:italic;text-align:center;max-width:92%}` +
    `.chatrow .ctime{display:block;font-size:10px;opacity:.8;margin-top:3px;text-align:right}` +
    `.chatrow .ci{max-width:210px;border-radius:9px;display:block}` +
    `.chat-empty{color:var(--mut);text-align:center;padding:28px 0;font-size:13px}` +
    // ── Chat façon WhatsApp : liste à gauche (colonne pleine) + fil à droite. ──
    // Sur mobile la liste est l'écran principal ; ouvrir un fil le remplace plein
    // écran (bouton retour). L'encart vide « Select a conversation » est supprimé.
    `.csplit{display:grid;grid-template-columns:340px 1fr;height:calc(100vh - 132px);min-height:420px;gap:0;overflow:hidden;background:var(--bg);border:1px solid var(--edge);border-radius:14px}` +
    `.clist{background:#fff;border-right:1px solid var(--edge);overflow-y:auto;padding:8px 6px;min-width:0}` +
    `.clist-title{position:sticky;top:0;z-index:2;background:#fff;font-size:11px;text-transform:uppercase;letter-spacing:.4px;color:var(--mut);font-weight:700;padding:8px 10px 6px}` +
    `.cthread-back{display:none}` +
    `@media(max-width:860px){` +
    `.csplit{grid-template-columns:1fr;height:calc(100vh - 118px)}` +
    `.clist{border-right:0}` +
    `.cthread{display:none}` +
    `.csplit.open .clist{display:none}` +
    `.csplit.open .cthread{display:flex}` +
    `.cthread-back{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:99px;border:1px solid var(--edge);background:#fff;color:var(--txt);font-size:16px;cursor:pointer;flex:0 0 auto}` +
    `}` +
    `.thread-item{display:flex;flex-direction:column;gap:3px;width:100%;text-align:left;background:transparent;border:0;border-bottom:1px solid #f0eef8;padding:11px 10px;cursor:pointer;color:var(--txt);font-family:inherit;border-radius:10px}` +
    `.thread-item:hover{background:var(--hover)}` +
    `.thread-item.active{background:var(--hover)}` +
    `.ti-top{display:flex;justify-content:space-between;gap:8px;align-items:center}` +
    `.ti-who{font-weight:700;font-size:14px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}` +
    `.ti-time{color:var(--mut);font-size:11px;white-space:nowrap}` +
    `.ti-last{font-size:12.5px;color:var(--mut);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;align-items:center;gap:8px}` +
    `.ti-unread{min-width:18px;height:18px;padding:0 5px;border-radius:99px;background:var(--acc);color:#fff;font-size:10.5px;font-weight:700;display:flex;align-items:center;justify-content:center;flex:0 0 auto}` +
    `.ti-flag{margin-top:3px;font-size:11px;color:var(--warn);font-weight:600;letter-spacing:.2px}` +
    `.cthread{display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--bg)}` +
    `.cthread-empty{display:flex;align-items:center;justify-content:center;height:100%;}` +
    // Bulles flottantes façon WhatsApp : zone de messages sur fond lavande pleine
    // hauteur (pas de carte qui les enserre), ombres portées douces.
    `.chat-body2{flex:1;overflow-y:auto;padding:18px 16px;display:flex;flex-direction:column;gap:10px;background:#ebe7f7;min-height:0;overscroll-behavior-x:none}` +
    `.chatrow{max-width:78%;padding:9px 12px;border-radius:16px;font-size:13.5px;line-height:1.45;white-space:pre-wrap;word-break:break-word;position:relative;box-shadow:0 1px 2px rgba(30,20,70,.06);touch-action:pan-y}` +
    `.chatrow.me{align-self:flex-end;background:var(--acc);color:#fff;border-bottom-right-radius:5px}` +
    `.chatrow.them{align-self:flex-start;background:#fff;color:var(--txt);border-bottom-left-radius:5px}` +
    `.chatrow .clink{color:inherit;text-decoration:underline;text-decoration-color:currentColor;word-break:break-all}` +
    `.chatrow.me .clink{color:#e6dcff}` +
    `.chatrow.them .clink{color:#5B3DF5}` +
    `.composer{border-top:1px solid var(--edge);padding:10px 12px 12px;display:flex;flex-direction:column;gap:9px;background:#fff}` +
    `.composer textarea{min-height:56px;resize:vertical}` +
    `.composer .tools{display:flex;gap:8px;align-items:center;justify-content:flex-end}` +
    `.cprev{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:7px;background:#f7f5ff;border:1px solid var(--edge);border-radius:10px}` +
    `.cprev-item{position:relative}` +
    `.cprev-item img{width:88px;height:88px;object-fit:cover;border-radius:7px;display:block}` +
    `.cprev-x{position:absolute;top:-8px;right:-8px;background:var(--errbg);color:var(--err);border:1px solid #efb3b3;border-radius:99px;width:20px;height:20px;line-height:1;cursor:pointer;font-size:13px;font-weight:700}` +
    `.rdel{position:absolute;top:3px;left:3px;background:#fff;color:var(--err);border:1px solid #efb3b3;border-radius:6px;width:22px;height:22px;line-height:1;cursor:pointer;font-size:12px;opacity:0;transition:opacity .12s;z-index:2}` +
    `.chatrow:hover .rdel{opacity:1}` +
    // 12/12 REPLY — miniature du message cité façon WhatsApp (`.cquote`) + barre
    // « Reply to » (`.replybar`). Sélection = gestes (swipe L/R, appui long), pas de bouton.
    `.cquote{margin-bottom:5px;padding:5px 8px;border-left:2px solid #9F7AEA;background:rgba(124,58,237,.06);border-radius:7px;font-size:12px;line-height:1.35;color:var(--mut)}` +
    `.cquote.qclick{cursor:pointer}.cquote.qclick:hover{background:rgba(124,58,237,.13)}` +
    `.cquote b{display:block;color:var(--acc-d);font-size:11.5px}` +
    `.chatrow.me .cquote{border-left-color:rgba(255,255,255,.55);background:rgba(255,255,255,.10);color:rgba(255,255,255,.92)}` +
    `.chatrow.me .cquote b{color:#fff}` +
    `.replybar{display:flex;align-items:center;gap:8px;padding:7px 10px;background:#F7F5FF;border:1px solid var(--edge);border-left:3px solid var(--acc);border-radius:9px;font-size:12.5px;color:var(--txt)}` +
    `.replybar[hidden]{display:none}` +
    `.rbl{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}` +
    `.rbar-x{background:transparent;border:0;color:var(--mut);font-size:15px;line-height:1;cursor:pointer;padding:2px 4px;flex:0 0 auto}` +
    `.rbar-x:hover{color:var(--err)}` +
    `</style></head><body><div class="app">` +
    `<div class="sb-backdrop" id="sbBackdrop" onclick="closeSidebar()"></div>` +
    `${body}` +
    `</div>` +
    `<script>` +
    `window.__csrf=${JSON.stringify(csrf)};` +
    `function toggleSidebar(){var s=document.getElementById('sidebar'),b=document.getElementById('sbBackdrop');if(!s)return;var o=s.classList.toggle('open');b.classList.toggle('open',o)}` +
    `function closeSidebar(){var s=document.getElementById('sidebar'),b=document.getElementById('sbBackdrop');if(s)s.classList.remove('open');if(b)b.classList.remove('open')}` +
    `async function logout(){await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'logout'})});location.href='?'+location.hash}` +
    `</script></body></html>`
  );
}

function loginPage(): string {
  return pageShell(
    "VapeSpot Admin",
    `<div class="main"><div class="content" style="max-width:460px;margin:0 auto;padding-top:8vh">` +
      `<div style="display:flex;align-items:center;gap:10px;margin-bottom:6px"><span style="width:10px;height:10px;border-radius:99px;background:var(--acc)"></span><b style="font-size:18px">Vape Spot Admin</b></div>` +
      `<div class="mut" style="margin-bottom:16px">Restricted access</div>` +
      `<div class="banner" id="banner"></div>` +
      `<div class="card login-card" style="margin:0"><form id="login">` +
      `<label>Password</label><input type="password" id="pw" autofocus autocomplete="current-password">` +
      `<div style="margin-top:14px"><button class="btn" type="submit" style="width:100%">Sign in</button></div>` +
      `</form></div>` +
      `</div></div><script>` +
      `document.getElementById('login').onsubmit=async ev=>{ev.preventDefault();` +
      `const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'login',password:document.getElementById('pw').value})});` +
      `const j=await r.json();const b=document.getElementById('banner');` +
      `if(j.ok){location.reload()}else{b.className='banner err';b.textContent=j.error||'Invalid password'}};` +
      `</script>`,
    ""
  );
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString("en-AU", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}
function timeAgo(iso: string): string {
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}

function orderCard(o: Order, csrf: string): string {
  const expired = isExpiredOrder(o);
  const statusPill =
    o.status === "pending_payment" ? `<span class="pill pending">${expired ? "EXPIRED" : "PENDING PAYMENT"}</span>`
    : o.status === "paid" ? `<span class="pill paid">PAID</span>`
    : o.status === "cancelled" ? `<span class="pill cancelled">CANCELLED</span>`
    : `<span class="pill other">${escapeHtml(o.status.replace(/_/g, " ").toUpperCase())}</span>`;
  const itemsTbl =
    `<table class="mini"><tr><th>Product</th><th style="text-align:right">Qty</th><th style="text-align:right">Total</th></tr>` +
    o.items
      .map(
        (it) =>
          `<tr><td>${escapeHtml(it.name)}</td><td style="text-align:right">×${it.quantity}</td>` +
          `<td style="text-align:right">A$${(it.priceAud * it.quantity).toFixed(2)}</td></tr>`
      )
      .join("") +
    `</table>`;

  const canSend = o.status === "pending_payment"; // fenêtre client dépassée ≠ bloquant : on peut renvoyer

  return (
    `<div class="card" data-id="${escapeHtml(o.id)}">` +
    `<div class="row" style="justify-content:space-between">` +
    `<div><b style="font-size:16px">${escapeHtml(o.id)}</b> · ${fmtAud(o.totalAud)} ${statusPill}</div>` +
    `<div class="mut">${escapeHtml(o.email)}<br>${escapeHtml(o.warehouseCity || "")} hub · ${timeAgo(o.createdAt)}</div>` +
    `</div>` +
    (o.surveyMethod
      ? `<div class="row" style="margin-top:8px;background:#EAF6EE;border:1px solid #BFE6CC;border-radius:10px;padding:8px 12px">` +
        `<b style="font-size:13px">🎯 Client chose: ${METHOD_LABELS[o.surveyMethod] ?? escapeHtml(o.surveyMethod)}</b>` +
        `<span class="mut"> — sending ② will only show this method (sur-mesure) if you fill it.</span></div>`
      : "") +
    (o.clientId
      ? `<div class="row" style="margin-top:10px"><button class="btn ghost" type="button" onclick="viewChat(this)">💬 View chat</button>` +
        `<span class="mut">${escapeHtml(o.visitorLabel ? "Visitor " + o.visitorLabel : "Chat")} · conversation history</span></div>`
      : "") +
    `<div class="mut" style="margin-top:6px">${escapeHtml(o.customerName)} — ${escapeHtml(o.deliveryAddress)}` +
    `${o.paymentInstructionsSentAt
              ? (expired
                  ? ` <b style="color:var(--err)">· client window CLOSED (${o.expireAt ? fmtDate(o.expireAt) : ""})</b>`
                  : ` · client window until ${o.expireAt ? fmtDate(o.expireAt) : ""}`)
              : ` · no window yet — payment instructions (②) not sent`}</div>` +
    itemsTbl +
    (o.driverLink ? `<div class="mut" style="margin-top:8px">🚚 Driver link: <a href="${escapeHtml(o.driverLink)}" target="_blank" rel="noopener" style="color:var(--acc)">${escapeHtml(o.driverLink)}</a></div>` : "") +
    (o.notes ? `<div class="mut" style="margin-top:8px;font-size:12px;white-space:pre-wrap">📝 ${escapeHtml(o.notes)}</div>` : "") +
    `<details class="pre"><summary>${canSend ? "Send payment instructions (Telegram ②)" : "Payment instructions unavailable"}</summary>` +
    (canSend
      ? `<div class="pay-form">` +
        `<input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">` +
        `<p class="mut" style="margin:12px 0 0"><b>Fill every method you offer — all filled ones go together</b> in one message, the customer picks. Leave a method empty to skip it. Since Brevo is suspended, the message is sent to the <b>shop Telegram bot</b> — forward it to the customer.</p>` +
        `<div class="mgroup"><div class="mhead">① PayID</div>` +
        `<label>Account name</label><input name="payid_name" placeholder="e.g. EMILY" autocomplete="off">` +
        `<label>PayID</label><input name="payid" placeholder="e.g. emily@gmail.com / 04xx xxx xxx" autocomplete="off">` +
        `</div>` +
        `<div class="mgroup"><div class="mhead">② Bank Transfer</div>` +
        `<div class="f2">` +
        `<div><label>BSB</label><input name="bank_bsb" placeholder="000-000" autocomplete="off"></div>` +
        `<div><label>Account</label><input name="bank_account" placeholder="1234 5678" autocomplete="off"></div>` +
        `</div>` +
        `<label>Account name</label><input name="bank_name" placeholder="e.g. EMILY SMITH" autocomplete="off">` +
        `</div>` +
        `<div class="mgroup"><div class="mhead">③ Crypto — Bitcoin (BTC)</div>` +
        `<div class="f2">` +
        `<div><label>Address</label><input name="btc_address" placeholder="bc1q…" autocomplete="off"></div>` +
        `<div><label>Network</label><input name="btc_network" placeholder="SegWit / BTC" autocomplete="off"></div>` +
        `</div></div>` +
        `<div class="mgroup"><div class="mhead">③ Crypto — USDT</div>` +
        `<div class="f2">` +
        `<div><label>Address</label><input name="usdt_address" placeholder="TX…" autocomplete="off"></div>` +
        `<div><label>Network</label><input name="usdt_network" placeholder="TRC-20" autocomplete="off"></div>` +
        `</div></div>` +
        `<div class="row" style="margin-top:12px">` +
        `<button class="btn ghost" type="button" onclick="previewPay(this)">Preview</button>` +
        `<button class="btn green" type="button" onclick="sendPay(this)">Send payment instructions (Telegram)</button>` +
        `</div>` +
        `</div>`
      : ``) +
    `</details>` +
    statusActionsHTML(o, csrf, canSend) +
    `</div>`
  );
}

/**
 * Chaîne de boutons Étape 4 (validée 20/11) : chaque changement de statut
 * déclenche l'email correspondant. La barre d'actions suit le statut courant :
 *   pending_payment → "Payment confirmed" (③) [canSend]
 *   paid           → "In our warehouse" (aucun email : le statut passe à
 *                    at_warehouse, la frise cliente avance)
 *   at_warehouse   → formulaire email ④ (départ + caution A$300, MÊMES comptes
 *                    rotatifs que ② + lien coursier optionnel) → in_transit
 *   in_transit     → "Delivered" (⑤) · "Delivery failed"
 *   delivery_failed→ "Retry (back in transit)"
 *   expired        → rien (bloqué)
 * Tous les statuts actifs (sauf delivered/expired/cancelled) proposent un
 * bouton discret "✕ Cancel order" (email ⑥) — dernière ligne de secours si la
 * commande ne doit plus partir. cancelled = bouton de réouverture (retour au
 * statut pending_payment, sans email — anti-fausse-manipulation).
 */
function statusActionsHTML(o: Order, csrf: string, canSend: boolean): string {
  const cancelRow =
    `<div class="row" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--edge)"><button class="btn danger" type="button" onclick="cancelOrder(this)">✕ Cancel order</button>` +
    `<span class="mut">Stops the order and notifies the customer (⑥).</span></div>`;
  // Suppression DÉFINITIVE et manuelle — l'admin décide seule quand une commande
  // ne sert plus (tests, junk). Aucun compte à rebours, aucun TTL : que son clic.
  const deleteRow =
    `<div class="row" style="margin-top:10px;padding-top:10px;border-top:1px dashed var(--edge)"><button class="btn kill" type="button" onclick="deleteOrder(this)">🗑 Delete permanently</button>` +
    `<span class="mut">Removes the order from the store NOW — no message sent, cannot be undone. For test/junk orders only.</span></div>`;

  if (o.status === "pending_payment") {
    if (!o.paymentInstructionsSentAt) {
      // ② pas encore envoyé → le bouton ③ ne doit PAS exister : l'admin doit
      // d'abord envoyer les instructions de paiement (sinon le clic avorte en 400).
      return (
        `<div class="row" style="margin-top:12px;background:#FEF0E4;border:1px solid #F5D9A8;border-radius:10px;padding:10px 12px">` +
        `<b style="color:var(--err)">⛔ Not payable yet — send payment instructions (②) first.</b>` +
        `<div class="mut">Fill the form above and click <b>Send payment instructions</b>. The "Payment confirmed" button only appears once the customer has a payment window.</div>` +
        `</div>` + cancelRow + deleteRow
      );
    }
    return (
      `<div class="row" style="margin-top:12px">` +
      `<button class="btn green" type="button" onclick="confirmPay(this)">✓ Payment confirmed — send message ③</button>` +
      `<span class="mut">Set order to PAID and send the tracking link (message ③).</span>` +
      `</div>` + cancelRow + deleteRow
    );
  }
  if (o.status === "paid") {
    return (
      `<div class="row" style="margin-top:12px">` +
      `<button class="btn" type="button" onclick="markInWarehouse(this)">📦 In our warehouse</button>` +
      `<span class="mut">Move the order to "In our warehouse" — no message goes out (client sees the timeline move).</span>` +
      `</div>` + cancelRow + deleteRow
    );
  }
  if (o.status === "at_warehouse") {
    return (
      `<details class="pre"><summary>🚚 Send departure message (④) + move to "On the way"</summary>` +
      `<div class="pay-form">` +
      `<input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">` +
      `<p class="mut" style="margin:12px 0 0"><b>Message ④ = departure + A$300 courier deposit.</b>` +
      ` Fill the <b>same rotating accounts as ②</b> (this is generated manually each time) and an optional courier tracking link.</p>` +
      `<label>Courier tracking link (optional)</label>` +
      `<input name="driver_link" placeholder="https://…" autocomplete="off">` +
      `<div class="mgroup"><div class="mhead">① PayID</div>` +
      `<label>Account name</label><input name="dep_payid_name" placeholder="e.g. EMILY" autocomplete="off">` +
      `<label>PayID</label><input name="dep_payid" placeholder="e.g. emily@gmail.com / 04xx xxx xxx" autocomplete="off">` +
      `</div>` +
      `<div class="mgroup"><div class="mhead">② Bank Transfer</div>` +
      `<div class="f2">` +
      `<div><label>BSB</label><input name="dep_bank_bsb" placeholder="000-000" autocomplete="off"></div>` +
      `<div><label>Account</label><input name="dep_bank_account" placeholder="1234 5678" autocomplete="off"></div>` +
      `</div>` +
      `<label>Account name</label><input name="dep_bank_name" placeholder="e.g. EMILY SMITH" autocomplete="off">` +
      `</div>` +
      `<div class="mgroup"><div class="mhead">③ Crypto — Bitcoin (BTC)</div>` +
      `<div class="f2">` +
      `<div><label>Address</label><input name="dep_btc_address" placeholder="bc1q…" autocomplete="off"></div>` +
      `<div><label>Network</label><input name="dep_btc_network" placeholder="SegWit / BTC" autocomplete="off"></div>` +
      `</div></div>` +
      `<div class="mgroup"><div class="mhead">③ Crypto — USDT</div>` +
      `<div class="f2">` +
      `<div><label>Address</label><input name="dep_usdt_address" placeholder="TX…" autocomplete="off"></div>` +
      `<div><label>Network</label><input name="dep_usdt_network" placeholder="TRC-20" autocomplete="off"></div>` +
      `</div></div>` +
      `<div class="row" style="margin-top:12px">` +
      `<button class="btn ghost" type="button" onclick="previewDeparture(this)">Preview</button>` +
      `<button class="btn green" type="button" onclick="sendDeparture(this)">Send departure message (④) + mark "On the way"</button>` +
      `</div>` +
      `</div></details>` + cancelRow + deleteRow
    );
  }
  if (o.status === "in_transit") {
    return (
      `<div class="row" style="margin-top:12px">` +
      `<button class="btn green" type="button" onclick="markDelivered(this)">✅ Delivered — send message ⑤</button>` +
      `<button class="btn ghost" type="button" onclick="markFailed(this)">⚠️ Delivery failed</button>` +
      `</div>` + cancelRow + deleteRow
    );
  }
  if (o.status === "delivery_failed") {
    return (
      `<div class="row" style="margin-top:12px">` +
      `<button class="btn" type="button" onclick="retryDelivery(this)">↩️ Retry — back in transit</button>` +
      `<span class="mut">The customer keeps their timeline; a retry sends them back to "On the way".</span>` +
      `</div>` + cancelRow + deleteRow
    );
  }
  if (o.status === "cancelled") {
    return (
      `<div class="row" style="margin-top:12px">` +
      `<button class="btn ghost" type="button" onclick="reopenOrder(this)">↩️ Re-open (back to pending)</button>` +
      `<span class="mut">Restore the order to "Payment pending" — no message goes out (in case of a mistaken cancel).</span>` +
      `</div>` + deleteRow
    );
  }
  if (o.status === "delivered") {
    return (
      `<div class="row" style="margin-top:12px">` +
      `<span class="mut">🎉 Delivered — message ⑤ sent. Nothing to do.</span>` +
      `</div>` + deleteRow
    );
  }
  return ``; // expired / autres
}

/** Filtres de statut (barre en haut de l'admin) — labels lisibles pour l'admin. */
type StatusFilter = { value: string; label: string; icon: string };
const STATUS_FILTERS: StatusFilter[] = [
  { value: "all", label: "All orders", icon: "◉" },
  { value: "pending_payment", label: "Pending payment", icon: "⏳" },
  { value: "paid", label: "Paid", icon: "✓" },
  { value: "at_warehouse", label: "In warehouse", icon: "📦" },
  { value: "in_transit", label: "On the way", icon: "🚚" },
  { value: "delivery_failed", label: "Delivery failed", icon: "⚠️" },
  { value: "delivered", label: "Delivered", icon: "🏁" },
  { value: "cancelled", label: "Cancelled", icon: "✕" },
];

// Vue « Commandes » par défaut : l'admin ne voit QUE les commandes qui n'ont PAS
// encore été marquées « paid » (la pile à traiter en priorité). Pour voir une
// autre tranche (paid, delivered, cancelled…), elle va dans le sidebar et
// choisit l'option qui convient. « All orders » = tout.
const DEFAULT_STATUSES = new Set(["pending_payment"]);

const PAGE_SIZE = 20;

function pager(page: number, pages: number, status: string): string {
  if (pages <= 1) return "";
  const s = status === "" ? "all" : status;
  const link = (n: number, label: string, disabled: boolean) =>
    disabled
      ? `<span class="pg-btn" style="opacity:.4">${label}</span>`
      : `<a class="pg-btn" href="?status=${encodeURIComponent(s)}&page=${n}" style="text-decoration:none">${label}</a>`;
  return (
    `<div class="pager">` +
    link(page - 1, "‹ Prev", page <= 1) +
    `<span>Page ${page} / ${pages}</span>` +
    link(page + 1, "Next ›", page >= pages) +
    `</div>`
  );
}

// JS client du modal de chat, PARTAGÉ entre la vue commandes et la vue
// conversations (les deux pages peuvent ouvrir un fil). `readCsrf`/`orderId` ne
// sont référencés qu'au moment d'appeler viewChat (défini seulement côté
// commandes) → inoffensif ici. `bell` est défini dans le script de chaque page.
function chatClientJs(): string {
  return (
    `function escChat(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}` +
    `function closeChatModal(){var o=document.getElementById('chat-ovl');if(o)o.remove()}` +
    `async function viewChat(btn){` +
    `const body={action:'view-chat',orderId:orderId(btn),_csrf:readCsrf(btn)};` +
    `try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();` +
    `if(!j.ok){bell(false,(j&&j.error)||'Request failed');return}` +
    `if(!j.messages||!j.messages.length){bell(true,'No messages in this chat yet — the client has not written here.');return}` +
    `openChatModal(j);` +
    `}catch(e){bell(false,'Network error — request failed')}}` +
    `async function openChatById(cid){` +
    `const body={action:'view-chat',clientId:cid,_csrf:window.__csrf};` +
    `try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();` +
    `if(!j.ok){bell(false,(j&&j.error)||'Request failed');return}` +
    `openChatModal(j);` +
    `}catch(e){bell(false,'Network error — request failed')}}` +
    `function openChatModal(j){` +
    `closeChatModal();` +
    `const who=(j.visitor?('Visitor '+j.visitor+' · '):'')+(j.orderNumber?(''+j.orderNumber):'');` +
    `let rows='';` +
    `for(let i=0;i<j.messages.length;i++){` +
    `const m=j.messages[i];` +
    `const when=m.at?new Date(m.at).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}):'';` +
    `const cls=m.from==='client'?'me':(m.from==='admin'?'them':'sys');` +
    `let box;` +
    `if(m.kind==='image'){let src=String(m.image||'');if(src&&src.charAt(0)!=='/')src='/chatimg/'+src;box='<img class="ci" src="'+escChat(src)+'" alt="photo">'+(m.text?'<div class="ctext">'+escChat(m.text)+'</div>':'')}else{box='<div class="ctext">'+escChat(m.text||'')+'</div>'}` +
    `rows+='<div class="chatrow '+cls+'">'+box+'<span class="ctime">'+escChat(when)+'</span></div>';` +
    `}` +
    `const ovl=document.createElement('div');ovl.id='chat-ovl';ovl.className='chat-ovl';` +
    `ovl.innerHTML='<div class="chat-box"><div class="chat-head"><div class="who">💬 <b>'+escChat(who)+'</b></div><button class="chat-x" onclick="closeChatModal()">×</button></div><div class="chat-body">'+rows+'</div></div>';` +
    `ovl.addEventListener('click',function(e){if(e.target===ovl)closeChatModal()});` +
    `document.body.appendChild(ovl);` +
    `}` +
    `` // sentinel: maintenir la chaîne bien fermée
  );
}

// Liste TOUTES les conversations (page admin « 💬 Conversations »), y compris les
// visiteurs qui écrivent SANS avoir passé commande. On lit l'index `chat-index:`
// que le ChatRoom DO écrit au fil de l'eau (voir do-worker/src/index.ts),
// trié de la plus récente à la plus ancienne. Durable Objects ne s'énumèrent
// pas globalement → c'est ce KV qui fait office de registre.
async function listConversations(env: any): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await env.VAPESPOT_ORDERS.list({ prefix: "chat-index:", cursor, limit: 1000 });
    for (const k of page.keys) {
      const raw = await env.VAPESPOT_ORDERS.get(k.name, "json");
      if (raw) out.push(raw);
    }
    if (page.list_complete) break;
    cursor = page.cursor;
    if (!cursor) break;
  }
  out.sort((a: any, b: any) =>
    String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""))
  );
  return out;
}

// Vue « all conversations » : un thread par ligne (identité + dernière activité),
// bouton Open ouvrant le même modal que côté commandes, via openChatById.
function chatAdminPage(convs: any[], csrf: string, chatCount: number): string {
  const threadRows = convs.length
    ? convs
        .map((c: any) => {
          const when = c.updatedAt ? timeAgo(c.updatedAt) : "";
          const label =
            (c.label ? `Visitor ${String(c.label)}` : "Visitor") +
            (c.orderNumber ? ` · ${c.orderNumber}` : "") +
            (c.email ? ` · ${c.email}` : "");
          const last = c.lastText ? String(c.lastText).replace(/\s+/g, " ").slice(0, 40) : "";
          const lastLabel = c.lastFrom === "admin" ? `You: ${last}` : last;
          return (
            `<button class="thread-item" data-cid="${escapeHtml(String(c.clientId ?? ""))}" onclick="openThread(this.dataset.cid)">` +
            `<div class="ti-top"><span class="ti-who">${escapeHtml(label)}</span><span class="ti-time">${escapeHtml(when)}</span></div>` +
            `<div class="ti-last"><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis">${escapeHtml(lastLabel) || "—"}</span>` +
            (c.unread ? `<span class="ti-unread">${Math.min(Number(c.unread) || 0, 99)}</span>` : ``) +
            `</div>` +
            (c.returning ? `<div class="ti-flag">🔄 Previous customer — had a purged chat</div>` : ``) +
            `</button>`
          );
        })
        .join("")
    : `<div class="empty" style="padding:22px 8px">No conversations yet — when a visitor opens the chat or sends a message, it appears here (even without an order).</div>`;

  const counts: Record<string, number> = {}; // sidebar : aucun statut pertinent en vue chat
  const script =
    `const bell=(ok,txt)=>{const n=document.getElementById('banner');n.className='banner '+(ok?'ok':'err');n.textContent=(txt!==undefined)?txt:''};` +
    `function escChat(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}` +
    `function linkify(t){return escChat(t).replace(/(https?:[/][^\\s<>"']+|www[.][^\\s<>"']+)/g,'<a class="clink" href="$1" target="_blank" rel="noopener noreferrer">$1</a>')}` +
    `function timeAgo(iso){const s=Math.max(0,Math.floor((Date.now()-new Date(iso).getTime())/1000));if(s<60)return s+'s';if(s<3600)return Math.floor(s/60)+'m';if(s<86400)return Math.floor(s/3600)+'h';return Math.floor(s/86400)+'d'}` +
    `let activeCid=null,pollTimer=null,pendingPhotos=[],replySeq=null,lastMsgs=[];` +
    `const gst={seq:-1,x:0,y:0,t:0,moved:false,lpT:null};` +
    `function quotedOf(seq){return (lastMsgs||[]).find(function(x){return x.seq===seq})}` +
    `function scrollToQuoted(seq){const body=document.getElementById('chatbody');if(!body)return;const t=body.querySelector('[data-seq="'+Number(seq)+'"]');if(!t)return;try{t.scrollIntoView({behavior:'smooth',block:'center'})}catch(e){t.scrollIntoView()}}` +
    `function nearBottom(el){return el&&el.scrollTop+el.clientHeight>=el.scrollHeight-40}` +
    `async function fetchThread(cid){const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'view-chat',clientId:cid,_csrf:window.__csrf})});return r.json()}` +
    `function msgHTML(m){const when=m.at?new Date(m.at).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}):'';const cls=m.from==='client'?'them':(m.from==='admin'?'me':'sys');const del='<button class="rdel" type="button" onclick="delMessage('+escChat(m.seq)+')" title="Delete message">🗑</button>';` +
    `let quote='';` +
    `if(m.replyTo!=null){const q=quotedOf(m.replyTo);const qWho=q?(q.from==='client'?'You':'VapeSpot'):'a previous message';const qText=q?(q.kind==='image'?'📷 Photo':(String(q.text||'').replace(/\s+/g,' ').trim().slice(0,80)||'Message')):'';quote='<div class="cquote qclick" role="button" title="Jump to the quoted message" onclick="scrollToQuoted('+Number(m.replyTo)+')"><b>'+escChat(qWho)+'</b><div class="cqtext">'+escChat(qText||'⌀ replied to a message that was removed')+'</div></div>'}` +
    `let box;if(m.kind==='image'){let src=String(m.image||'');if(src&&src.charAt(0)!=='/')src='/chatimg/'+src;box='<img class="ci" src="'+escChat(src)+'" alt="photo">'+quote+(m.text?'<div class="ctext">'+linkify(m.text)+'</div>':'')}else{box=quote+'<div class="ctext">'+linkify(m.text||'')+'</div>'}return '<div class="chatrow '+cls+'" data-seq="'+escChat(m.seq)+'">'+del+box+'<span class="ctime">'+escChat(when)+'</span></div>'}` +
    `function paintMessages(j,autoScroll){const el=document.getElementById('chatbody');if(!el)return;const msgs=Array.isArray(j.messages)?j.messages:[];lastMsgs=msgs;let rows=msgs.map(msgHTML).join('');if(j.clientTyping)rows+='<div class="chatrow sys">'+escChat('Client is typing…')+'</div>';el.innerHTML=rows||'<div class="chat-empty">No messages yet.</div>';if(autoScroll)el.scrollTop=el.scrollHeight}` +
    `function buildThreadFrame(j){const who=(j.visitor?('Visitor '+j.visitor+' · '):'')+(j.orderNumber?(''+j.orderNumber):'');const flag=(j.returning?'<span class="ti-flag" style="margin-left:8px;display:inline-block">🔄 Previous customer</span>':'');const pane=document.getElementById('cthread');replySeq=null;lastMsgs=[];pane.innerHTML='<div class="chat-head"><div class="who"><button class="cthread-back" type="button" onclick="closeThread()" title="Back to conversations" aria-label="Back">‹</button><span style="margin-left:2px">💬</span> <b>'+escChat(who)+'</b>'+flag+'</div><button class="btn ghost" type="button" style="font-size:12px;padding:4px 10px" onclick="purgeChat()" title="Purge this entire conversation (delete all messages)">🗑 Purge</button></div><div id="chatbody" class="chat-body2"></div><div class="composer"><div id="replybar" class="replybar" hidden></div><div id="cprev" class="cprev" hidden></div><textarea id="cmsg" placeholder="Reply to the customer…" onfocus="adminTyping()" onkeydown="if(event.keyCode===13&&!event.shiftKey){event.preventDefault();sendMsg()}"></textarea><div class="tools"><label class="btn ghost" style="font-size:12px;cursor:pointer;margin:0">📷 Add photos<input type="file" id="cphoto" accept="image/*" multiple hidden onchange="stagePhotos(this)"></label><button class="btn" type="button" id="csend" onclick="sendMsg()">Send</button></div></div>';paintMessages(j,true);bindGestures()}` +
    `function bindGestures(){const el=document.getElementById('chatbody');if(!el||el.__g)return;el.__g=1;el.addEventListener('pointerdown',gestureStart);el.addEventListener('pointermove',gestureMove);el.addEventListener('pointerup',gestureEnd);el.addEventListener('pointercancel',gestureEnd)}` +
    `function renderReplyBar(){const bar=document.getElementById('replybar');if(!bar)return;const q=replySeq!=null?quotedOf(replySeq):null;if(!q){bar.hidden=true;bar.innerHTML='';return}const qName=q.from==='client'?'You':'VapeSpot';const qText=q.kind==='image'?'📷 Photo':(String(q.text||'').replace(/\s+/g,' ').trim().slice(0,60)||'Message');bar.hidden=false;bar.innerHTML='<span class="rbl">↩️ Reply to <b>'+escChat(qName)+'</b>: '+escChat(qText)+'</span><button class="rbar-x" type="button" onclick="clearReply()" title="Cancel reply">✕</button>'}` +
    // 12/12 REPLY — sélection d'un message à citer PAR GESTE, comme le chat du site :
    // swipe à GAUCHE / DROITE (dx>35px, dx>dy) ou APPUI LONG 500ms. Toggle.
    `function toggleReply(seq){seq=Number(seq);if(!(seq>0))return;replySeq=(replySeq===seq)?null:seq;renderReplyBar();if(replySeq!=null){const ta=document.getElementById('cmsg');if(ta)ta.focus()}}` +
    `function gestureStart(e){const row=e.target?e.target.closest?e.target.closest('.chatrow'):null:null;if(!row)return;if(row.classList.contains('sys'))return;const seq=Number(row.getAttribute('data-seq'));if(!(seq>0))return;gst.seq=seq;gst.x=e.clientX;gst.y=e.clientY;gst.t=Date.now();gst.moved=false;if(gst.lpT)clearTimeout(gst.lpT);gst.lpT=setTimeout(function(){if(gst.seq===seq&&!gst.moved){gst.moved=true;toggleReply(seq)}},500)}` +
    `function gestureMove(e){if(gst.seq<0)return;const dx=e.clientX-gst.x;const dy=e.clientY-gst.y;if(Math.abs(dx)>35&&Math.abs(dx)>Math.abs(dy)){gst.moved=true;if(gst.lpT){clearTimeout(gst.lpT);gst.lpT=null}toggleReply(gst.seq);gst.seq=-1}}` +
    `function gestureEnd(){if(gst.lpT){clearTimeout(gst.lpT);gst.lpT=null}if(gst.seq>=0)gst.seq=-1}` +
    `function clearReply(){replySeq=null;const bar=document.getElementById('replybar');if(bar){bar.hidden=true;bar.innerHTML=''}}` +
    `function markActive(cid){document.querySelectorAll('.thread-item').forEach(el=>el.classList.toggle('active',el.dataset.cid===cid))}` +
    `function openSplit(){const sp=document.getElementById('split');if(sp)sp.classList.add('open')}` +
    `function closeThread(){if(pollTimer)clearInterval(pollTimer);pollTimer=null;activeCid=null;const sp=document.getElementById('split');if(sp)sp.classList.remove('open')}` +
    `async function openThread(cid){openSplit();activeCid=cid;pendingPhotos=[];markActive(cid);const pane=document.getElementById('cthread');pane.innerHTML='<div class="cthread-empty">Loading…</div>';const j=await fetchThread(cid).catch(()=>({ok:false}));if(!j.ok){bell(false,(j&&j.error)||'Request failed');pane.innerHTML='';closeThread();return}buildThreadFrame(j);if(pollTimer)clearInterval(pollTimer);pollTimer=setInterval(async()=>{if(!activeCid)return;const nb=document.getElementById('chatbody');const stay=nearBottom(nb);const p=await fetchThread(activeCid).catch(()=>({ok:false}));if(p.ok)paintMessages(p,stay)},3000)}` +
    `async function adminTyping(){if(!activeCid)return;try{await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'chat-typing',clientId:activeCid,_csrf:window.__csrf})})}catch(e){}}` +
    `async function fetchThreadAndPaint(cid,autoScroll){const p=await fetchThread(cid).catch(()=>({ok:false}));if(p.ok)paintMessages(p,autoScroll)}` +
    `function renderPending(){const prev=document.getElementById('cprev');if(!prev)return;if(!pendingPhotos.length){prev.innerHTML='';prev.hidden=true;return}let items='';for(let i=0;i<pendingPhotos.length;i++){items+='<div class="cprev-item"><img src="'+pendingPhotos[i].url+'" alt="photo"><button class="cprev-x" type="button" onclick="removePhoto('+i+')" title="Remove photo">×</button></div>'}prev.innerHTML=items+'<div class="mut" style="font-size:11px;align-self:center;max-width:150px">'+pendingPhotos.length+' photo(s) — sent when you click Send (text above becomes the caption of the first photo).</div>';prev.hidden=false}` +
    `function stagePhotos(input){const files=input.files;if(!files||!files.length||!activeCid)return;for(let k=0;k<files.length;k++){const f=files[k];if(f.type&&f.type.indexOf('image/')!==0)continue;pendingPhotos.push({file:f,url:URL.createObjectURL(f)})}input.value='';renderPending()}` +
    `function removePhoto(i){if(pendingPhotos[i]&&pendingPhotos[i].url){try{URL.revokeObjectURL(pendingPhotos[i].url)}catch(e){}}pendingPhotos.splice(i,1);renderPending()}` +
    `async function sendMsg(){const ta=document.getElementById('cmsg');const text=ta?ta.value.trim():'';if(!activeCid)return;if(!pendingPhotos.length&&!text)return;const replyTo=replySeq>0?replySeq:undefined;const btn=document.getElementById('csend');const old=btn.textContent;btn.textContent='Sending…';btn.disabled=true;let failed='';try{if(!pendingPhotos.length){if(text){const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'send-chat-message',clientId:activeCid,text,replyTo:replyTo||undefined,_csrf:window.__csrf})});const j=await r.json();if(!j.ok)failed=(j&&j.error)||'Request failed'}}else{for(let k=0;k<pendingPhotos.length;k++){const fd=new FormData();fd.append('action','send-chat-photo');fd.append('clientId',activeCid);fd.append('_csrf',window.__csrf);if(replyTo!=null)fd.append('replyTo',String(replyTo));fd.append('photo',pendingPhotos[k].file);if(k===0&&text)fd.append('text',text);const r=await fetch(location.pathname,{method:'POST',body:fd});const j=await r.json();if(!j.ok){failed=(j&&j.error)||'Request failed';break}}}if(failed){bell(false,failed)}else{if(ta)ta.value='';for(let k=0;k<pendingPhotos.length;k++){if(pendingPhotos[k].url){try{URL.revokeObjectURL(pendingPhotos[k].url)}catch(e){}}}pendingPhotos=[];clearReply();renderPending();bell(true,'✓ Sent');await fetchThreadAndPaint(activeCid,true)}}catch(e){bell(false,'Network error')}btn.textContent=old;btn.disabled=false}` +
    `async function delMessage(seq){if(!activeCid||!seq)return;if(!confirm("Delete this message? It will disappear from the customer's screen and from the history."))return;const body={action:'delete-message',clientId:activeCid,seq,_csrf:window.__csrf};try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();if(j.ok){bell(true,'✓ Message deleted');await fetchThreadAndPaint(activeCid,false)}else{bell(false,(j&&j.error)||'Request failed')}}catch(e){bell(false,'Network error')}}` +
    `async function purgeChat(){const cid=activeCid;if(!cid)return;if(!confirm("PURGE this entire conversation?\\n\\nThis permanently deletes ALL messages (client + support), empties the chat on the customer's screen, and removes this thread from the list. This cannot be undone."))return;const body={action:'purge-chat',clientId:cid,_csrf:window.__csrf};try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();if(j.ok){const item=document.querySelector('.thread-item[data-cid="'+cid+'"]');if(item)item.remove();if(pollTimer)clearInterval(pollTimer);pollTimer=null;closeThread();bell(true,'✓ Conversation purged')}else{bell(false,(j&&j.error)||'Request failed')}}catch(e){bell(false,'Network error')}}` +
    `(function(){try{window.__csrf=${JSON.stringify(csrf)};var p=JSON.parse(sessionStorage.getItem('__prefill')||'null');if(!p||!p.cid)return;sessionStorage.removeItem('__prefill');openThread(String(p.cid)).then(function(){var ta=document.getElementById('cmsg');if(ta){ta.value=p.text||'';ta.focus()}})}catch(e){}})();` +
    ``;

  return (
    pageShell(
      "VapeSpot Admin",
      sidebarHTML("chat", "", counts, chatCount) +
        `<div class="main">` +
        topHeader("Chat", `${convs.length} conversation(s) · newest first · pick a thread, then reply from the page`) +
        `<div class="content">` +
        `<div class="banner" id="banner"></div>` +
        `<div id="split" class="csplit">` +
        `<div class="clist"><div><div class="clist-title">Conversations</div><div id="threads">${threadRows}</div></div></div>` +
        `<div class="cthread" id="cthread"></div>` +
        `</div>` +
        `</div>` +
        bottomBar("chat") +
        `</div>` +
        `<script>${script}</script>`,
      csrf
    ) + ``
  );
}

function adminPage(orders: Order[], csrf: string, status: string, page: number, chatCount: number): string {
  // status: ""  → pile par défaut (non payées) ; "all" → tout ; sinon un statut précis.
  const filtered =
    status === "all" ? orders
    : status === "" ? orders.filter((o) => DEFAULT_STATUSES.has(o.status))
    : orders.filter((o) => o.status === status);
  const total = filtered.length;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const cur = Math.min(Math.max(1, page), pages);
  const slice = filtered.slice((cur - 1) * PAGE_SIZE, cur * PAGE_SIZE);
  const cards = slice.length
    ? slice.map((o) => orderCard(o, csrf)).join("")
    : `<div class="empty">No orders in this view yet.</div>`;
  const sub =
    status === "all" ? `${orders.length} orders total`
    : status === "" ? `${total} to treat — not paid yet`
    : `${total} × ${status.replace(/_/g, " ")}`;
  const counts: Record<string, number> = {};
  for (const o of orders) counts[o.status] = (counts[o.status] || 0) + 1;
  return (
    pageShell(
      "VapeSpot Admin",
      sidebarHTML("orders", status, counts, chatCount) +
        `<div class="main">` +
        topHeader("Commandes", `${escapeHtml(sub)} · ${PAGE_SIZE} per page`) +
        `<div class="content">` +
        `<div class="banner" id="banner"></div>` +
        `<div id="cards">${cards}</div>` +
        pager(cur, pages, status) +
        `</div>` +
        bottomBar("orders") +
        `</div>` +
        `<script>` +
        `const bell=(ok,txt)=>{const n=document.getElementById('banner');n.className='banner '+(ok?'ok':'err');n.textContent=(txt!==undefined)?txt:''};` +
        `const orderId=el=>{for(let n=el;n;n=n.parentElement)if(n.dataset&&n.dataset.id)return n.dataset.id};` +
        `const readCsrf=el=>{const h=el.closest('.pay-form')&&el.closest('.pay-form').querySelector('input[name=_csrf]');return h?h.value:window.__csrf};` +
        `const gv=(f,n)=>{const el=f.querySelector('input[name="'+n+'"]');return el?(el.value||'').trim():''};` +
        `const payFields=f=>{const o={};` +
        `const pn=gv(f,'payid_name'),pid=gv(f,'payid');if(pn||pid){const p={};if(pn)p.name=pn;if(pid)p.payid=pid;o.payid=p}` +
        `const bb=gv(f,'bank_bsb'),ba=gv(f,'bank_account'),bn=gv(f,'bank_name');if(bb||ba||bn){const b={};if(bb)b.bsb=bb;if(ba)b.account=ba;if(bn)b.name=bn;o.bank=b}` +
        `const btca=gv(f,'btc_address'),btcn=gv(f,'btc_network');if(btca||btcn){const c={};if(btca)c.address=btca;if(btcn)c.network=btcn;o.btc=c}` +
        `const udta=gv(f,'usdt_address'),udtn=gv(f,'usdt_network');if(udta||udtn){const c={};if(udta)c.address=udta;if(udtn)c.network=udtn;o.usdt=c}` +
        `return o};` +
        `async function serve(btn,preview){` +
        `if(!preview&&!confirm('Send the payment instructions to your shop Telegram now (to forward to the customer)?'))return;` +
        `const f=btn.closest('.pay-form');const det=btn.closest('details.pre');` +
        `const pf=payFields(f);` +
        `if(!Object.keys(pf).length){alert('Fill at least one payment method before sending.');return}` +
        `const body={action:preview?'preview':'send-payment',orderId:orderId(btn),_csrf:readCsrf(btn),...pf};` +
        `const old=btn.textContent;btn.textContent=preview?'Loading…':'Sending…';btn.disabled=true;` +
        `try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();` +
        `if(preview){let ifr=f.querySelector('iframe.mail');if(!ifr){ifr=document.createElement('iframe');ifr.className='mail';det.appendChild(ifr)}ifr.srcdoc=typeof j.html==='string'?j.html:'⚠️ Preview error: '+(j.error||'no HTML returned');` +
        `const sum=det.querySelector('summary');sum.textContent='✉️ Preview — '+body.orderId;bell(true,'Preview ready — check the message below');btn.textContent=old;btn.disabled=false}` +
        `else if(j.ok){bell(true,'✓ Done');const cid=j.clientId||'';if(cid&&j.prefillText){try{sessionStorage.setItem('__prefill',JSON.stringify({cid:cid,text:j.prefillText}))}catch(e){}}` +
        `if(cid){setTimeout(()=>{location.href=location.pathname+'?view=chat'},600)}else{setTimeout(()=>location.reload(),1400)}}` +
        `else{bell(false,(j&&j.error)||'Request failed');btn.textContent=old;btn.disabled=false}}` +
        `catch(e){bell(false,'Network error — request failed: '+(e&&e.message?e.message:String(e)));console.error('send-payment',e);btn.textContent=old;btn.disabled=false}}` +
        `function previewPay(btn){serve(btn,true)}` +
        `function sendPay(btn){serve(btn,false)}` +
        `async function confirmPay(btn){` +
        `if(!confirm('Confirm the payment for this order and send the tracking message (③) to your shop Telegram now?'))return;` +
        `const body={action:'mark-paid',orderId:orderId(btn),_csrf:readCsrf(btn)};` +
        `const old=btn.textContent;btn.textContent='Sending…';btn.disabled=true;` +
        `try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();` +
        `if(j.ok){bell(true,'✓ Done');setTimeout(()=>location.reload(),1400)}` +
        `else{bell(false,(j&&j.error)||'Request failed');btn.textContent=old;btn.disabled=false}}` +
        `catch(e){bell(false,'Network error — request failed');btn.textContent=old;btn.disabled=false}}` +
        `async function markInWarehouse(btn){` +
        `if(!confirm('Move this order to "In our warehouse"? No message goes out.'))return;` +
        `const body={action:'mark-in-warehouse',orderId:orderId(btn),_csrf:readCsrf(btn)};` +
        `const old=btn.textContent;btn.textContent='Updating…';btn.disabled=true;` +
        `try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();` +
        `if(j.ok){bell(true,'✓ Done');setTimeout(()=>location.reload(),1400)}` +
        `else{bell(false,(j&&j.error)||'Request failed');btn.textContent=old;btn.disabled=false}}` +
        `catch(e){bell(false,'Network error — request failed');btn.textContent=old;btn.disabled=false}}` +
        `const depFields=f=>{const o={};` +
        `const pn=gv(f,'dep_payid_name'),pid=gv(f,'dep_payid');if(pn||pid){const p={};if(pn)p.name=pn;if(pid)p.payid=pid;o.payid=p}` +
        `const bb=gv(f,'dep_bank_bsb'),ba=gv(f,'dep_bank_account'),bn=gv(f,'dep_bank_name');if(bb||ba||bn){const b={};if(bb)b.bsb=bb;if(ba)b.account=ba;if(bn)b.name=bn;o.bank=b}` +
        `const btca=gv(f,'dep_btc_address'),btcn=gv(f,'dep_btc_network');if(btca||btcn){const c={};if(btca)c.address=btca;if(btcn)c.network=btcn;o.btc=c}` +
        `const udta=gv(f,'dep_usdt_address'),udtn=gv(f,'dep_usdt_network');if(udta||udtn){const c={};if(udta)c.address=udta;if(udtn)c.network=udtn;o.usdt=c}` +
        `return o};` +
        `async function serveDeparture(btn,preview){` +
        `if(!preview&&!confirm('Send the departure message (④) with the A$300 deposit details to your shop Telegram and move this order to "On the way"?'))return;` +
        `const f=btn.closest('.pay-form');const det=btn.closest('details.pre');` +
        `const pf=depFields(f);` +
        `if(!Object.keys(pf).length){alert('Fill at least one payment account for the deposit before sending.');return}` +
        `const driverLink=(gv(f,'driver_link')||'').trim();` +
        `const body={action:preview?'preview-departure':'send-departure',orderId:orderId(btn),_csrf:readCsrf(btn),driverLink,...pf};` +
        `const old=btn.textContent;btn.textContent=preview?'Loading…':'Sending…';btn.disabled=true;` +
        `try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();` +
        `if(preview){let ifr=f.querySelector('iframe.mail');if(!ifr){ifr=document.createElement('iframe');ifr.className='mail';det.appendChild(ifr)}ifr.srcdoc=typeof j.html==='string'?j.html:'⚠️ Preview error: '+(j.error||'no HTML returned');` +
        `const sum=det.querySelector('summary');sum.textContent='✉️ Preview — '+body.orderId;bell(true,'Preview ready — check the message below');btn.textContent=old;btn.disabled=false}` +
        `else if(j.ok){bell(true,'✓ Done');setTimeout(()=>location.reload(),1400)}` +
        `else{bell(false,(j&&j.error)||'Request failed');btn.textContent=old;btn.disabled=false}}` +
        `catch(e){bell(false,'Network error — request failed');btn.textContent=old;btn.disabled=false}}` +
        `function previewDeparture(btn){serveDeparture(btn,true)}` +
        `function sendDeparture(btn){serveDeparture(btn,false)}` +
        `async function markDelivered(btn){` +
        `if(!confirm('Mark this order as DELIVERED and send the delivery message (⑤) to your shop Telegram now?'))return;` +
        `const body={action:'mark-delivered',orderId:orderId(btn),_csrf:readCsrf(btn)};` +
        `const old=btn.textContent;btn.textContent='Sending…';btn.disabled=true;` +
        `try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();` +
        `if(j.ok){bell(true,'✓ Done');setTimeout(()=>location.reload(),1400)}` +
        `else{bell(false,(j&&j.error)||'Request failed');btn.textContent=old;btn.disabled=false}}` +
        `catch(e){bell(false,'Network error — request failed');btn.textContent=old;btn.disabled=false}}` +
        `async function markFailed(btn){` +
        `if(!confirm('Mark this delivery as FAILED? The courier will retry shortly (no message to client).'))return;` +
        `const body={action:'mark-failed',orderId:orderId(btn),_csrf:readCsrf(btn)};` +
        `const old=btn.textContent;btn.textContent='Updating…';btn.disabled=true;` +
        `try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();` +
        `if(j.ok){bell(true,'✓ Done');setTimeout(()=>location.reload(),1400)}` +
        `else{bell(false,(j&&j.error)||'Request failed');btn.textContent=old;btn.disabled=false}}` +
        `catch(e){bell(false,'Network error — request failed');btn.textContent=old;btn.disabled=false}}` +
        `async function retryDelivery(btn){` +
        `if(!confirm('Send this failed delivery back to "On the way" for a courier retry?'))return;` +
        `const body={action:'retry-delivery',orderId:orderId(btn),_csrf:readCsrf(btn)};` +
        `const old=btn.textContent;btn.textContent='Updating…';btn.disabled=true;` +
        `try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();` +
        `if(j.ok){bell(true,'✓ Done');setTimeout(()=>location.reload(),1400)}` +
        `else{bell(false,(j&&j.error)||'Request failed');btn.textContent=old;btn.disabled=false}}` +
        `catch(e){bell(false,'Network error — request failed');btn.textContent=old;btn.disabled=false}}` +
        `async function cancelOrder(btn){` +
        `if(!confirm('Cancel this order and send the cancellation message (⑥) to your shop Telegram (to forward to the customer)? This cannot be undone from the client side.'))return;` +
        `const body={action:'cancel-order',orderId:orderId(btn),_csrf:readCsrf(btn)};` +
        `const old=btn.textContent;btn.textContent='Cancelling…';btn.disabled=true;` +
        `try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();` +
        `if(j.ok){bell(true,'✓ Done');const cid=j.clientId||'';if(cid&&j.prefillText){try{sessionStorage.setItem('__prefill',JSON.stringify({cid:cid,text:j.prefillText}))}catch(e){}}` +
        `if(cid){setTimeout(()=>{location.href=location.pathname+'?view=chat'},600)}else{setTimeout(()=>location.reload(),1400)}}` +
        `else{bell(false,(j&&j.error)||'Request failed');btn.textContent=old;btn.disabled=false}}` +
        `catch(e){bell(false,'Network error — request failed');btn.textContent=old;btn.disabled=false}}` +
        `async function reopenOrder(btn){` +
        `if(!confirm('Re-open this cancelled order (back to "Payment pending")? No message goes out.'))return;` +
        `const body={action:'reopen-order',orderId:orderId(btn),_csrf:readCsrf(btn)};` +
        `const old=btn.textContent;btn.textContent='Re-opening…';btn.disabled=true;` +
        `try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();` +
        `if(j.ok){bell(true,'✓ Done');setTimeout(()=>location.reload(),1400)}` +
        `else{bell(false,(j&&j.error)||'Request failed');btn.textContent=old;btn.disabled=false}}` +
        `catch(e){bell(false,'Network error — request failed');btn.textContent=old;btn.disabled=false}}` +
        `async function deleteOrder(btn){` +
        `if(!confirm('Permanently DELETE this order from the store? There is NO undo and NO message is sent to the customer. Only for test/junk orders that must disappear. Continue?'))return;` +
        `const body={action:'delete-order',orderId:orderId(btn),_csrf:readCsrf(btn)};` +
        `const old=btn.textContent;btn.textContent='Deleting…';btn.disabled=true;` +
        `try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();` +
        `if(j.ok){bell(true,'✓ '+body.orderId+' permanently deleted');setTimeout(()=>location.reload(),1400)}` +
        `else{bell(false,(j&&j.error)||'Request failed');btn.textContent=old;btn.disabled=false}}` +
        `catch(e){bell(false,'Network error — request failed');btn.textContent=old;btn.disabled=false}}` +
        chatClientJs() +
        `</script>`,
      csrf
    ) + ``
  );
}

// ─────────────────────────── GET ───────────────────────────
export async function onRequestGet(context: any): Promise<Response> {
  const { params, env } = context;
  if (params.slug !== ADMIN_SLUG) {
    return new Response("Not Found", { status: 404 });
  }
  const cookie = readCookie(context.request);
  const authed = cookie ? await verifyCookie(env.COOKIE_SECRET, cookie) : false;
  if (!authed) return new Response(loginPage(), { headers: { "content-type": "text/html; charset=utf-8" } });

  const csrf = cookie ? await csrfToken(env.COOKIE_SECRET, cookie) : "";
  const url0 = new URL(context.request.url);
  const convsCount = (await listConversations(env)).length;
  if (String(url0.searchParams.get("view") ?? "") === "chat") {
    // Vue « chat » : TOUS les fils, y compris visiteurs sans commande, répondables.
    const convs = await listConversations(env);
    return new Response(chatAdminPage(convs, csrf, convsCount), {
      headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex", "cache-control": "no-store" },
    });
  }
  const orders = (await listOrders(env)).filter((o) => o.status !== "expired");
  const url = new URL(context.request.url);
  const status = String(url.searchParams.get("status") ?? "");
  const statusOk = status === "" || STATUS_FILTERS.some((f) => f.value === status);
  const page = Math.max(1, parseInt(String(url.searchParams.get("page") ?? "1"), 10) || 1);
  return new Response(adminPage(orders, csrf, statusOk ? status : "", page, convsCount), {
    headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex", "cache-control": "no-store" },
  });
}

// ─────────────────────────── POST ───────────────────────────
export async function onRequestPost(context: any): Promise<Response> {
  const { params, env } = context;
  if (params.slug !== ADMIN_SLUG) return new Response("Not Found", { status: 404 });

  // Phase 1 : l'admin peut envoyer une PHOTO via le chat → certains POST arrivent
  // en multipart/form-data (et non JSON). On lit le corps selon le content-type.
  const contentType = context.request.headers.get("content-type") || "";
  const isMultipart = contentType.includes("multipart/form-data");
  let body: any = {};
  let form: FormData | null = null;
  try {
    if (isMultipart) {
      form = await context.request.formData();
    } else {
      body = await context.request.json();
    }
  } catch {
    return json({ ok: false, error: "invalid_body" }, 400);
  }
  // Lecture « agnostique » d'un champ (JSON ou form-data) — utilisée pour les
  // champs communs (action/_csrf/clientId/text) ; les handlers commandes restent
  // sur body.* (toujours JSON).
  const field = (k: string): string => {
    if (isMultipart) {
      const v = form?.get(k);
      return typeof v === "string" ? v.trim() : "";
    }
    const v = body?.[k];
    return typeof v === "string" ? v.trim() : "";
  };
  const action = field("action");
  const cookie = readCookie(context.request);
  const ip = context.request.headers.get("CF-Connecting-IP") ?? "unknown";

  if (action === "login") {
    if (!(await loginAllowed(env, ip))) {
      return json({ ok: false, error: "Too many attempts — try again later." }, 429);
    }
    const given = String(body.password ?? "");
    if (!ctEq(given, env.ADMIN_PASSWORD)) {
      await loginBump(env, ip);
      return json({ ok: false, error: "Invalid password." }, 401);
    }
    await loginReset(env, ip);
    const value = await signCookie(env.COOKIE_SECRET);
    return json({ ok: true }, 200, { "set-cookie": adminCookieHeader(value) });
  }

  if (action === "logout") {
    return json({ ok: true }, 200, { "set-cookie": adminCookieSet });
  }

  // Toutes les autres actions exigent l'auth + CSRF
  if (!cookie || !(await verifyCookie(env.COOKIE_SECRET, cookie))) {
    return json({ ok: false, error: "auth_required" }, 401);
  }
  if (!(await csrfValid(env.COOKIE_SECRET, cookie, field("_csrf")))) {
    return json({ ok: false, error: "bad_csrf" }, 403);
  }
  // ── Vue historique du chat — par orderId (commande attachée) OU par clientId
  // direct (visiteur qui écrit SANS avoir commandé). Toujours admin + CSRF. ──
  if (action === "view-chat") {
    let cid = field("clientId").slice(0, 64);
    let visitor: string | null = null;
    let orderNumber: string | null = null;
    if (!cid && body.orderId) {
      const o = await getOrder(env, field("orderId"));
      if (!o) return json({ ok: false, error: "order_not_found" }, 404);
      cid = o.clientId || "";
      visitor = o.visitorLabel || null;
      orderNumber = o.id;
    }
    if (!cid) return json({ ok: true, messages: [], meta: null, clientId: null });
    let messages: unknown[] = [];
    let meta: unknown = null;
    let clientTyping = false;
    let returning = false;
    try {
      const chatId = env.CHAT_ROOM.idFromName("chat:" + cid);
      const stub = env.CHAT_ROOM.get(chatId);
      const res = await stub.fetch(new Request("https://x/history"));
      const data = await res.json().catch(() => null);
      messages = data && Array.isArray((data as any).messages) ? (data as any).messages : [];
      meta = data ? (data as any).meta ?? null : null;
      clientTyping = data ? !!((data as any).clientTyping) : false;
      returning = data ? !!((data as any).returning) : false;
    } catch {
      return json({ ok: false, error: "chat_unreachable" }, 200);
    }
    return json({ ok: true, messages, meta, clientId: cid, visitor, orderNumber, clientTyping, returning });
  }

  // ── Actions du CHAT (Phase 1) : répondre texte/photo + typing, depuis la page. ──
  // Parle au MÊME ChatRoom que le webhook Telegram (route /push du DO) — donc aucune
  // commande requise : un visiteur qui passe simplement par le chat est réponse.
  // Protégées admin + CSRF (vérifiés plus haut) comme n'importe quelle autre action.
  if (action === "chat-typing") {
    const cid = field("clientId");
    const r = await pushToChat(env, cid, { typing: true });
    if (!r.ok) return json({ ok: false, error: r.error }, 200);
    return json({ ok: true });
  }
  if (action === "send-chat-message") {
    const cid = field("clientId");
    const text = field("text");
    // 12/12 REPLY : seq d'un message cité (nombre). field() ne garde que les strings
    // → on lit la valeur brute depuis body (nombre en JSON).
    const rawReply = isMultipart ? field("replyTo") : body?.replyTo;
    const replyTo = Number.isFinite(Number(rawReply)) && Number(rawReply) > 0 ? Number(rawReply) : undefined;
    if (!cid) return json({ ok: false, error: "missing_client_id" }, 400);
    if (!text) return json({ ok: false, error: "missing_text" }, 400);
    const r = await pushToChat(env, cid, { text, replyTo });
    if (!r.ok) return json({ ok: false, error: r.error }, 200);
    return json({ ok: true, msg: "Message sent to the customer." });
  }
  if (action === "send-chat-photo") {
    const cid = field("clientId");
    const text = field("text");
    const rawReply = isMultipart ? field("replyTo") : body?.replyTo;
    const replyTo = Number.isFinite(Number(rawReply)) && Number(rawReply) > 0 ? Number(rawReply) : undefined;
    const file = isMultipart ? form?.get("photo") : null;
    if (!cid) return json({ ok: false, error: "missing_client_id" }, 400);
    if (!file || typeof file === "string")
      return json({ ok: false, error: "missing_photo" }, 400);
    let bytes: ArrayBuffer;
    try {
      bytes = await (file as File).arrayBuffer();
    } catch {
      return json({ ok: false, error: "read_photo_failed" }, 400);
    }
    if (!bytes.byteLength) return json({ ok: false, error: "empty_photo" }, 400);
    const key = await storePhotoBytes(env, cid, bytes);
    if (!key) return json({ ok: false, error: "photo_store_failed" }, 500);
    const r = await pushToChat(env, cid, { image: "/chatimg/" + key, text: text || undefined, replyTo });
    if (!r.ok) return json({ ok: false, error: r.error }, 200);
    return json({ ok: true, msg: "Photo sent to the customer." });
  }
  if (action === "delete-message") {
    const cid = field("clientId");
    // ⚠️ delete-message arrive TOUJOURS en JSON et `seq` est un NOMBRE (pas une
    // string) → `field()` (qui ne garde que les valeurs string) le perdrait → 0.
    // On lit donc la valeur brute depuis `body` (nombre en JSON, string si multipart).
    const rawSeq = isMultipart ? field("seq") : body?.seq;
    const seq = Number(rawSeq);
    if (!cid) return json({ ok: false, error: "missing_client_id" }, 400);
    if (!Number.isFinite(seq)) return json({ ok: false, error: "bad_seq" }, 400);
    try {
      const id = env.CHAT_ROOM.idFromName("chat:" + cid);
      const stub = env.CHAT_ROOM.get(id);
      const res = await stub.fetch("https://x/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ seq }),
      });
      if (!res.ok) return json({ ok: false, error: "delete_failed_" + res.status }, 200);
      return json({ ok: true, msg: "Message deleted — gone from the history and the customer's screen." });
    } catch {
      return json({ ok: false, error: "chat_unreachable" }, 200);
    }
  }
  // Phase 3 — purge une conversation entière via le DO (/purge).
  if (action === "purge-chat") {
    const cid = field("clientId");
    if (!cid) return json({ ok: false, error: "missing_client_id" }, 400);
    try {
      const id = env.CHAT_ROOM.idFromName("chat:" + cid);
      const stub = env.CHAT_ROOM.get(id);
      const res = await stub.fetch("https://x/purge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      if (!res.ok) return json({ ok: false, error: "purge_failed_" + res.status }, 200);
      return json({ ok: true, msg: "Conversation purgée — le client voit un chat vide ; fil retiré de la liste." });
    } catch {
      return json({ ok: false, error: "chat_unreachable" }, 200);
    }
  }

  const orderId = String(body.orderId ?? "");
  const order = orderId ? await getOrder(env, orderId) : null;
  if (!order) return json({ ok: false, error: "order_not_found" }, 404);

  const s = (v: unknown) => String(v ?? "").trim();

  // ── Convertisseur de champs admin → PaymentOptions (structure {payid:{…}, bank:{…}, btc:{…}, usdt:{…}}) ──
  const toCrypto = (v: unknown): CryptoOptions | undefined => {
    const obj = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    const address = s(obj.address), network = s(obj.network);
    if (!address && !network) return undefined;
    const c: CryptoOptions = {};
    if (address) c.address = address;
    if (network) c.network = network;
    return c;
  };

  // ── Étape 3 : confirmation de paiement par l'admin → email ③ + statut PAID ──
  // Envoyé AVANT le parse des moyens de paiement : cette action n'en a pas besoin.
  if (action === "mark-paid") {
    if (order.status !== "pending_payment") {
      return json({ ok: false, error: "Order is not awaiting payment anymore." }, 400);
    }
    // Garde logique : on ne confirme un paiement que si le client a reçu les
    // instructions (②). Une commande fraîche ne peut pas avoir été payée.
    if (!order.paymentInstructionsSentAt) {
      return json({ ok: false, error: "Send payment instructions (②) first — this order has no payment window yet." }, 400);
    }
    // Brevo suspendu (22/11) : message ③ au DESIGN du preview (version RICHE
    // HTML Telegram) part sur le bot INTERNE du shop → l'admin le transmet.
    const sent = await sendTelegram(env, tgCongrats(order), "HTML", replyButtonMarkup(order?.clientId));
    if (!sent.ok) {
      return json({ ok: false, error: `Message ③ failed (${sent.status}) — check the shop Telegram bot` }, 502);
    }
    const nowIso = new Date().toISOString();
    order.status = "paid";
    order.updatedAt = nowIso;
    order.notes = `${order.notes ? order.notes + "\n" : ""}[${fmtDate(nowIso)}] payment confirmed by admin — message ③ (tracking link) sent to shop Telegram`;
    await putOrder(env, order);
    return json({ ok: true, msg: `Message ③ (tracking link) sent to the shop Telegram (${order.id}) — order marked as PAID. Forward it to the customer.` });
  }

  // ── Étape 4a : paid → at_warehouse (aucun message : la frise cliente avance) ──
  if (action === "mark-in-warehouse") {
    if (order.status !== "paid") {
      return json({ ok: false, error: "Order must be PAID (message ③ sent) before moving to the warehouse." }, 400);
    }
    const nowIso = new Date().toISOString();
    order.status = "at_warehouse";
    order.updatedAt = nowIso;
    order.notes = `${order.notes ? order.notes + "\n" : ""}[${fmtDate(nowIso)}] moved to "In our warehouse" (no message — client sees the timeline move)`;
    await putOrder(env, order);
    await sendTelegram(env, `📦 ${order.id} AT THE WAREHOUSE (${fmtAud(order.totalAud)})`, undefined, replyButtonMarkup(order?.clientId));
    return json({ ok: true, msg: `${order.id} moved to "In our warehouse".` });
  }

  // ── Étape 4b : at_warehouse → in_transit (message ④ départ + caution A$300) ──
  if (action === "preview-departure" || action === "send-departure") {
    if (order.status !== "at_warehouse") {
      return json({ ok: false, error: 'Order must be "In our warehouse" before the departure message (④).' }, 400);
    }
    const payidObj = body.payid && typeof body.payid === "object" ? (body.payid as Record<string, unknown>) : {};
    const bankObj = body.bank && typeof body.bank === "object" ? (body.bank as Record<string, unknown>) : {};
    const payOptions: PaymentOptions = {};
    const payidName = s(payidObj.name), payid = s(payidObj.payid);
    if (payidName || payid) {
      const p: PayIdOptions = {};
      if (payidName) p.name = payidName;
      if (payid) p.payid = payid;
      payOptions.payid = p;
    }
    const bsb = s(bankObj.bsb), account = s(bankObj.account), bankName = s(bankObj.name);
    if (bsb || account || bankName) {
      const b: BankOptions = {};
      if (bsb) b.bsb = bsb;
      if (account) b.account = account;
      if (bankName) b.name = bankName;
      payOptions.bank = b;
    }
    const btc = toCrypto(body.btc), usdt = toCrypto(body.usdt);
    if (btc) payOptions.btc = btc;
    if (usdt) payOptions.usdt = usdt;
    if (!payOptions.payid && !payOptions.bank && !payOptions.btc && !payOptions.usdt) {
      return json({ ok: false, error: "Fill at least one payment account for the A$300 deposit (PayID, bank, BTC or USDT)." }, 400);
    }
    const driverLink = s(body.driverLink) || null;
    const mail = emailDeparture(order, payOptions, driverLink);

    if (action === "preview-departure") {
      return json({ ok: true, html: mail.html });
    }
    // Brevo suspendu (22/11) : message ④ au DESIGN du preview (version RICHE
    // HTML Telegram) part sur le bot INTERNE du shop → l'admin le transmet.
    const sent = await sendTelegram(env, tgDeparture(order, payOptions, driverLink), "HTML", replyButtonMarkup(order?.clientId));
    if (!sent.ok) {
      return json({ ok: false, error: `Message ④ failed (${sent.status}) — check the shop Telegram bot` }, 502);
    }
    const nowIso = new Date().toISOString();
    order.status = "in_transit";
    order.driverLink = driverLink;
    order.updatedAt = nowIso;
    order.notes = `${order.notes ? order.notes + "\n" : ""}[${fmtDate(nowIso)}] departure message (④) sent to shop Telegram — order ON ITS WAY${driverLink ? ` — driver link ${driverLink}` : ""}`;
    await putOrder(env, order);
    return json({ ok: true, msg: `Message ④ (departure + A$300 deposit) sent to the shop Telegram (${order.id}) — order marked as "On the way". Forward it to the customer.` });
  }

  // ── Étape 4c : in_transit → delivered (message ⑤) ──
  if (action === "mark-delivered") {
    if (order.status !== "in_transit") {
      return json({ ok: false, error: 'Order must be "On the way" before marking it delivered.' }, 400);
    }
    // Brevo suspendu (22/11) : message ⑤ au DESIGN du preview (version RICHE
    // HTML Telegram) part sur le bot INTERNE du shop → l'admin le transmet.
    const sent = await sendTelegram(env, tgDelivered(order), "HTML", replyButtonMarkup(order?.clientId));
    if (!sent.ok) {
      return json({ ok: false, error: `Message ⑤ failed (${sent.status}) — check the shop Telegram bot` }, 502);
    }
    const nowIso = new Date().toISOString();
    order.status = "delivered";
    order.updatedAt = nowIso;
    order.notes = `${order.notes ? order.notes + "\n" : ""}[${fmtDate(nowIso)}] delivered — message ⑤ sent to shop Telegram (courier refunded A$300 cash at the door)`;
    await putOrder(env, order);
    return json({ ok: true, msg: `Message ⑤ (delivered) sent to the shop Telegram (${order.id}) — order marked as DELIVERED. Forward it to the customer.` });
  }

  // ── Étape 4d : in_transit → delivery_failed (aucun message : le coursier re-essaye) ──
  if (action === "mark-failed") {
    if (order.status !== "in_transit") {
      return json({ ok: false, error: 'Only an order "On the way" can be marked as delivery failed.' }, 400);
    }
    const nowIso = new Date().toISOString();
    order.status = "delivery_failed";
    order.updatedAt = nowIso;
    order.notes = `${order.notes ? order.notes + "\n" : ""}[${fmtDate(nowIso)}] delivery failed — courier will retry shortly (no message sent)`;
    await putOrder(env, order);
    await sendTelegram(env, `⚠️ ${order.id} DELIVERY FAILED — another attempt is planned\n${order.id} → ${fmtAud(order.totalAud)}`, undefined, replyButtonMarkup(order?.clientId));
    return json({ ok: true, msg: `${order.id} marked as delivery failed — a courier will retry shortly.` });
  }

  // ── Étape 4e : delivery_failed → in_transit (retry, aucun message) ──
  if (action === "retry-delivery") {
    if (order.status !== "delivery_failed") {
      return json({ ok: false, error: "Only a failed delivery can be sent back in transit." }, 400);
    }
    const nowIso = new Date().toISOString();
    order.status = "in_transit";
    order.updatedAt = nowIso;
    order.notes = `${order.notes ? order.notes + "\n" : ""}[${fmtDate(nowIso)}] retry — back in transit (no message sent)`;
    await putOrder(env, order);
    await sendTelegram(env, `↩️ ${order.id} RETRY — back ON THE WAY (${fmtAud(order.totalAud)})`, undefined, replyButtonMarkup(order?.clientId));
    return json({ ok: true, msg: `${order.id} sent back to "On the way" for a courier retry.` });
  }

  // ── Étape 4f : ANNULATION (message ⑥) — tous les statuts actifs sauf delivered/expired ──
  if (action === "cancel-order") {
    if (order.status === "delivered" || order.status === "expired" || order.status === "cancelled") {
      return json({ ok: false, error: "This order cannot be cancelled (already delivered, expired or cancelled)." }, 400);
    }
    // Brevo suspendu (22/11) : message ⑥ au DESIGN du preview (version RICHE
    // HTML Telegram) part sur le bot INTERNE du shop → l'admin le transmet.
    const sent = await sendTelegram(env, tgCancelled(order), "HTML", replyButtonMarkup(order?.clientId));
    if (!sent.ok) {
      return json({ ok: false, error: `Message ⑥ failed (${sent.status}) — check the shop Telegram bot` }, 502);
    }
    const nowIso = new Date().toISOString();
    // Prérempli calculé AVANT mutation du statut : chatCancelled lit `paid` sur
    // le statut actuel, sinon une commande qu'on vient de passer à "cancelled"
    // ressemblerait à une commande jamais payée (bloc 💳 YOUR PAYMENT absent).
    const cancelPrefill = chatCancelled(order);
    order.status = "cancelled";
    order.updatedAt = nowIso;
    order.notes = `${order.notes ? order.notes + "\n" : ""}[${fmtDate(nowIso)}] CANCELLED by admin — message ⑥ sent to shop Telegram`;
    await putOrder(env, order);
    // Même comportement que send-payment : ouvre le chat admin (#cmsg) avec le
    // message ⑥ déjà pré-rempli (texte plain) prêt à être transmis au client.
    return json({
      ok: true,
      msg: `Message ⑥ (cancellation) sent to the shop Telegram (${order.id}) — order CANCELLED. Forward it to the customer.`,
      prefillText: cancelPrefill,
      clientId: order.clientId || "",
    });
  }

  // ── Étape 4g : réouverture (cancelled → pending_payment) — anti-fausse-manipulation, sans message ──
  if (action === "reopen-order") {
    if (order.status !== "cancelled") {
      return json({ ok: false, error: "Only a cancelled order can be re-opened." }, 400);
    }
    const nowIso = new Date().toISOString();
    order.status = "pending_payment";
    order.updatedAt = nowIso;
    order.notes = `${order.notes ? order.notes + "\n" : ""}[${fmtDate(nowIso)}] re-opened by admin — back to payment pending (no message sent)`;
    await putOrder(env, order);
    await sendTelegram(env, `↩️ ${order.id} RE-OPENED (back to payment pending)`, undefined, replyButtonMarkup(order?.clientId));
    return json({ ok: true, msg: `${order.id} re-opened — back to "Payment pending".` });
  }

  // ── Suppression DÉFINITIVE (bouton "Delete permanently" de l'admin) ──
  // Irréversible, AUCUN email : l'admin supprime MANUELLEMENT quand une commande
  // ne sert plus (test, junk). Pas de TTL, pas de compte à rebours — que son clic.
  // Aucune restriction de statut : l'admin peut nettoyer n'importe quelle commande.
  if (action === "delete-order") {
    const id = order.id;
    await deleteOrder(env, id);
    await sendTelegram(env, `🗑️ ${id} DELETED PERMANENTLY (manual admin action)`);
    return json({ ok: true, msg: `${id} permanently deleted from the store.` });
  }

  // ── Étape 2 : instructions de paiement (email ②) — uniquement pending_payment ──
  {
    if (order.status !== "pending_payment") {
      return json({ ok: false, error: "Order is not awaiting payment anymore." }, 400);
    }
    const payOptions: PaymentOptions = {};
    // ⚠️ Le JS admin envoie des OBJETS STRUCTURÉS via `...payFields(f)` :
    //   payid: {name, payid} · bank: {bsb, account, name} · btc/usdt: {address, network}
    // Le parse lit CE format exact — sinon String(Objet) = "[object Object]" brouillé.
    const o = (v: unknown): Record<string, unknown> =>
      v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    const payidObj = o(body.payid);
    const payidName = s(payidObj.name), payid = s(payidObj.payid);
    if (payidName || payid) {
      const p: PayIdOptions = {};
      if (payidName) p.name = payidName;
      if (payid) p.payid = payid;
      payOptions.payid = p;
    }
    const bankObj = o(body.bank);
    const bsb = s(bankObj.bsb), account = s(bankObj.account), bankName = s(bankObj.name);
    if (bsb || account || bankName) {
      const b: BankOptions = {};
      if (bsb) b.bsb = bsb;
      if (account) b.account = account;
      if (bankName) b.name = bankName;
      payOptions.bank = b;
    }
    const btc = toCrypto(body.btc), usdt = toCrypto(body.usdt);
    if (btc) payOptions.btc = btc;
    if (usdt) payOptions.usdt = usdt;
    // ── ② SUR-MESURE (parcours post-commande) : si le client a choisi UNE méthode
    // et que l'admin l'a remplie → on n'envoie QUE celle-là (sans « choisissez »).
    // Sinon → toutes les méthodes (repli / option B). `gift` n'a pas de coordonnées :
    // si le client a choisi la carte cadeau, aucun compte n'est requis à l'envoi.
    const clientChoice = String(order.surveyMethod ?? "").trim();
    const chosenFilled =
      (clientChoice === "payid" && !!payOptions.payid) ||
      (clientChoice === "bank" && !!payOptions.bank) ||
      (clientChoice === "crypto" && !!(payOptions.btc || payOptions.usdt)) ||
      clientChoice === "gift";
    const onlyKey: string | undefined = chosenFilled ? clientChoice : undefined;

    if (!onlyKey && !payOptions.payid && !payOptions.bank && !payOptions.btc && !payOptions.usdt) {
      return json({ ok: false, error: "Fill at least one payment method (PayID, bank, BTC or USDT)." }, 400);
    }

    const mail = emailPaymentInstructions(order, payOptions);

    if (action === "preview") {
      return json({ ok: true, html: mail.html });
    }

    if (action === "send-payment") {
      // Libellé humain des moyens envoyés (journal admin / note de commande).
      const given = onlyKey
        ? (METHOD_LABELS[onlyKey] ?? onlyKey)
        : [payOptions.payid && "PayID", payOptions.bank && "Bank", payOptions.btc && "BTC", payOptions.usdt && "USDT"]
            .filter(Boolean)
            .join(" + ");

      // ② au DESIGN du preview (version RICHE HTML Telegram) part sur le bot
      // INTERNE du shop → l'admin le transmet. En sur-mesure (onlyKey) on envoie
      // le texte PROPRE (plain) — la chronologie complète est conservée, seule la
      // liste de méthodes est réduite à UNE (règle validée : « choisissez » absent).
      const prior = onlyKey
        ? chatPaymentInstructionsSelective(order, payOptions, onlyKey)
        : tgPaymentInstructions(order, payOptions);
      const sent = await sendTelegram(env, prior, onlyKey ? undefined : "HTML", replyButtonMarkup(order?.clientId));
      if (!sent.ok) {
        return json({ ok: false, error: `Message ② failed (${sent.status}) — check the shop Telegram bot` }, 502);
      }
      const nowIso = new Date().toISOString();
      order.paymentMethod = given.toLowerCase();
      // ⚠️ La fenêtre de paiement 30 min ne démarre QUE maintenant : le client a
      // reçu ses instructions, la réservation court pendant 30 min à partir de là.
      order.paymentInstructionsSentAt = nowIso;
      order.expireAt = new Date(new Date(nowIso).getTime() + PAYMENT_WINDOW_MIN * 60_000).toISOString();
      order.notes = `${order.notes ? order.notes + "\n" : ""}[${fmtDate(nowIso)}] payment instructions (②) sent to shop Telegram — ${given} (client window 30 min starts now)`;
      order.updatedAt = nowIso;
      // 04/12 FIX quota KV : écriture par le worker (budget dispo) et non par le
      // binding Pages (épuisé) — voir storeOrderViaWorker. Erreur exacte remontée.
      const storeErr = await storeOrderViaWorker(env, order);
      if (storeErr) {
        return json({ ok: false, error: `store_failed: ${storeErr}` }, 500);
      }
      // clientId + texte ② (structure du message Telegram, en texte propre pour
      // le chat) renvoyés pour que le JS admin ouvre le chat du client avec le
      // message déjà pré-rempli, prêt à envoyer — SANS balises <b>/<i>/<code>
      // car le widget chat client rend m.text en texte React (pas d'innerHTML).
      // En sur-mesure, le prérempli = MÊME texte sélectif que le bot (cohérence).
      return json({
        ok: true,
        msg: `Message ② (payment instructions) sent to the shop Telegram (${order.id}) — ${given}. Forward it to the customer.`,
        prefillText: onlyKey ? prior : chatPaymentInstructions(order, payOptions),
        clientId: order.clientId || "",
      });
    }
  }

  return json({ ok: false, error: "unknown_action" }, 400);
}