import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MessageCircle, Send, X, Paperclip, Check, CheckCheck, Wallet, Landmark, Bitcoin, Gift } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import {
  CHAT_ORDER_EVENT,
  CHAT_OPEN_EVENT,
  getClientId,
  getOrderStamp,
  getVisitorLabel,
  isChatEngaged,
  markChatEngaged,
  saveOrderStamp,
} from "@/lib/chat";
import {
  ensurePushSubscription,
  type PushState,
} from "@/lib/push";

// ── types du protocole (miroir du DO) ──
type ChatMsg = {
  from: string; // "client" | "admin" | "system"
  kind: string; // "text" | "image"
  text?: string;
  image?: string;
  at: string;
  seq: number;
  replyTo?: number; // 12/12 REPLY : seq du message cité au-dessus de cette réponse
};
type ServerFrame =
  | { type: "history"; messages: ChatMsg[] }
  | { type: "message"; message: ChatMsg }
  | { type: "typing"; active: boolean }
  | { type: "read"; upto: number }
  | { type: "delete"; seq: number }
  // Parcours post-commande : le DO diffuse l'étape active + les réponses possibles
  // (chips). step:"done" = quiz terminé normalement ; step:"cart" = le client a
  // demandé à retourner au panier (on navigue).
  | {
      type: "survey";
      step: string;
      options?: { key: string; label: string; value?: string }[];
      address?: string;
    };

// Réponse possible à une étape (miroir des options du DO).
type SurveyOption = { key: string; label: string; value?: string };

// Icônes des moyens de paiement, IDENTIQUES à la section « Payment required »
// d'OrderSummary (Wallet=PayID, Landmark=Bank, Bitcoin=Crypto, Gift=Gift card) —
// pastille ronde violette #DDD6FF/#5B3DF5. La Step B du quiz les réutilise au lieu
// des emoji (💠🏦🪙🎁) que le DO plaçait dans les labels.
const METHOD_ICONS: Record<string, { Icon: typeof Wallet; label: string }> = {
  payid: { Icon: Wallet, label: "PayID" },
  bank: { Icon: Landmark, label: "Bank Transfer" },
  crypto: { Icon: Bitcoin, label: "Crypto −15%" },
  gift: { Icon: Gift, label: "Gift Card" },
};

// État local du parcours : l'étape active + ses chips + l'adresse connue (pour
// pré-remplir le formulaire). `delay` = nb de secondes écoulées (rappel doux).
type SurveyState = {
  step: string;
  options: SurveyOption[];
  address: string;
  since: number; // timestamp (ms) de début de l'étape
};

type Status = "idle" | "connecting" | "open" | "reconnecting" | "offline";

// Un message de PAIEMENT (Step ②, transmis par l'admin dans le chat) contient les
// coordonnées que le client DOIT copier (PayID/BSB/Account/Reference/Address crypto,
// carte cadeau, etc.). Ces bulles restent copiables/sélectionnables alors que le
// reste du chat est verrouillé (anti-capture). Détection par motifs de contenu —
// robuste car ces libellés viennent du DO (tgMessages), pas de l'admin libre.
function isPaymentMessage(m: ChatMsg): boolean {
  if (m.from !== "admin" || m.kind !== "text" || !m.text) return false;
  return /💳 Pay for your order|① PAYID|② BANK TRANSFER|③ CRYPTO|🎁 GIFT CARD|PayID:|BSB:|Account name:|Account:|Bitcoin \(BTC\)|USDT \(TRC-20\)|Address:/.test(
    m.text,
  );
}

export function ChatWidget() {
  const clientId = useMemo(() => getClientId(), []);
  const visitorLabel = useMemo(() => getVisitorLabel(), []);
  // Navigation client-side (TanStack) : retour à la boutique SANS recharge de page
  // → aucun flash de l'ancienne fenêtre au moment de quitter le chat après commande.
  const navigate = useNavigate();

  const [open, setOpen] = useState(false);
  // Ref synchrone de `open` — les closures de la WS (openWs, créée une fois, stable)
  // ont besoin de savoir si le chat est ouvert pour le badge non-lus en direct.
  const openRef = useRef(false);
  const [status, setStatus] = useState<Status>("idle");
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  // BADGE non-lus (12/12/2026) : combien de messages admin le client n'a PAS vus.
  // Mis à jour par un GET /chat/unread léger quand le chat est FERMÉ (le client
  // navigue sur le site, ou revient après absence). 0 dès que le chat s'ouvre.
  const [unreadCount, setUnreadCount] = useState(0);
  const [input, setInput] = useState("");
  // 12/12 REPLY (WhatsApp-like) : seq du message actuellement sélectionné pour
  // répondre (swipe gauche/droite ou appui long). null = pas de reply en cours.
  // La réponse part avec ce `replyTo` ; la barre « Reply to <extrait> » s'affiche
  // au-dessus de la saisie et se ferme sur ✕.
  const [replyToSeq, setReplyToSeq] = useState<number | null>(null);
  // ÉTAPE 4 : photo(s) en 2 temps — les images choisies sont étagées en aperçu
  // (vignettes + ✕), PAS envoyées; elles partent quand le client tape Envoyer,
  // avec une légende optionnelle (appliquée à la 1re image).
  const [stagedImages, setStagedImages] = useState<{ url: string; file: File }[]>([]);
  const [adminTyping, setAdminTyping] = useState(false);
  // Étape 2 — réception : jusqu'à quel seq le message client est confirmé reçu
  // chez l'admin (seuil → ses messages passent à la double coche).
  const [readUpto, setReadUpto] = useState(0);
  // ÉTAPE 6 — état de la permission de notification (pour la bannière d'explication).
  const [pushState, setPushState] = useState<PushState>(
    typeof window !== "undefined" && "Notification" in window
      ? Notification.permission
      : "unsupported",
  );
  // ÉTAPE 6 — vrai/faux pour l'écran d'autorisation pleine écran (immanquable).
  const [showPushPrompt, setShowPushPrompt] = useState(false);

  // ── Parcours post-commande (quiz A→G) ──
  const [survey, setSurvey] = useState<SurveyState | null>(null);
  // Saisie : formulaire adresse (Step D) / téléphone (Step E) ouvert → le chrono
  // se fige tant que le client n'a pas validé (✕ Cancel / ✓ Confirm).
  const [addrOpen, setAddrOpen] = useState(false);
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [aStreet, setAStreet] = useState("");
  const [aCity, setACity] = useState("");
  const [aPostcode, setAPostcode] = useState("");
  const [addrErr, setAddrErr] = useState<string | null>(null);
  const [phoneVal, setPhoneVal] = useState("");
  const [phoneErr, setPhoneErr] = useState<string | null>(null);
  // Chrono : temps restant (s) pour l'étape en cours ; 0 + non saisi → rappel doux
  // puis avance-auto. null si aucune étape active.
  const [stepMs, setStepMs] = useState<number | null>(null);
  // Le chrono est FIGÉ quand un formulaire (adresse/téléphone) est ouvert.
  const [surveyPaused, setSurveyPaused] = useState(false);
  const startedRef = useRef<string | null>(null); // étape pour laquelle le chrono tourne
  const autoFiredRef = useRef<string | null>(null); // rappel-auto déjà envoyé pour cette étape

  const wsRef = useRef<WebSocket | null>(null);
  const shouldConnectRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const orderRef = useRef("");
  const emailRef = useRef("");
  const amountRef = useRef("");
  const listRef = useRef<HTMLDivElement | null>(null);
  // 12/12 REPLY — état du geste en cours sur une bulle (swipe gauche/droite ou
  // appui long) pour la sélection du message à citer. Empêché de sélectionner un
  // texte dans une bulle de paiement copiable.
  const gestureRef = useRef<{
    seq: number;
    x: number;
    y: number;
    t: number;
    moved: boolean;
    lpT?: ReturnType<typeof setTimeout> | null;
  }>({ seq: -1, x: 0, y: 0, t: 0, moved: false, lpT: null });
  const fileRef = useRef<HTMLInputElement | null>(null);
  // Statut de frappe côté client → signal léger sur la WS (le DO l'envoie à
  // l'admin en "typing…" via sendChatAction). Throttlé côté DO.
  const typingSentRef = useRef(false);
  const typingStopRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Étape 1 (Option B) : « Support is typing… » côté client quand l'admin appuie
  // sur ↩️ Reply — auto-effacement après 2 min (ou dès qu'une réponse arrive).
  // ⚠️ On garde une DEADLINE (horodatage) plutôt qu'un simple booléen pour que le
  // statut SURVIVE à la fermeture/réouverture du chat : à la reconnexion (frame
  // "history") on RESTAURE "Support is typing…" tant que la fenêtre des 2 min n'est
  // pas écoulée, au lieu de l'effacer aveuglément.
  const typingClearRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingUntilRef = useRef(0); // timestamp (ms) de fin de la fenêtre de frappe

  const scheduleTypingClear = useCallback(() => {
    if (typingClearRef.current) clearTimeout(typingClearRef.current);
    const remaining = typingUntilRef.current - Date.now();
    if (remaining <= 0) {
      setAdminTyping(false);
      typingClearRef.current = null;
    } else {
      const apply = () => scheduleTypingClearRef.current();
      typingClearRef.current = setTimeout(apply, remaining);
    }
  }, []);
  const scheduleTypingClearRef = useRef(scheduleTypingClear);
  scheduleTypingClearRef.current = scheduleTypingClear;
  // Règle 28/11 : le chat s'est ouvert parce que le client vient de passer une
  // commande → en le quittant, il est renvoyé vers la boutique (plus de popup
  // Telegram qui survit, Telegram minimisé au maximum).
  const justPlacedRef = useRef(false);
  // ÉTAPE 6 (déclenchement au BON moment) : le popup d'autorisation n'apparaît PLUS à
  // l'ouverture du chat, mais juste après le 1er message du client (ou après le message
  // auto « Order placed… » quand il a commandé sans écrire). On ne l'offre qu'une fois
  // par chargement de page.
  const pushPromptShownRef = useRef(false);
  const clientMsgsRef = useRef(0); // messages RÉELS du client reçus CETTE session (remis à 0 à chaque history)
  const clientTypedRef = useRef(false); // le client a-t-il tapé un vrai message CETTE session ?

  // ── ouverture de la WebSocket (stable : lit les refs, jamais de closure périmée) ──
  const openWs = useCallback(() => {
    const ws = wsRef.current;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    const proto = location.protocol === "https:" ? "wss://" : "ws://";
    const params = new URLSearchParams();
    params.set("u", visitorLabel);
    if (orderRef.current && emailRef.current) {
      params.set("o", orderRef.current);
      params.set("e", emailRef.current);
      if (amountRef.current) params.set("amount", amountRef.current);
    }
    setStatus("connecting");
    const next = new WebSocket(
      `${proto}${location.host}/chat/${clientId}?${params.toString()}`,
    );
    wsRef.current = next;
    next.onopen = () => setStatus("open");
    next.onmessage = (e) => {
      try {
        const d = JSON.parse(String(e.data)) as ServerFrame;
        if (d.type === "typing" && d.active) {
          typingUntilRef.current = Date.now() + 120000;
          setAdminTyping(true);
          scheduleTypingClearRef.current();
        } else if (d.type === "read") {
          setReadUpto((u) => Math.max(u, d.upto));
        } else if (d.type === "delete") {
          // ÉTAPE 7 (Phase 2) : l'admin a supprimé ce message → il disparaît à l'écran
          // (et n'est plus dans l'historique au prochain reconnect). On filtre par seq.
          setMessages((m) => m.filter((x) => x.seq !== d.seq));
        } else if (d.type === "survey") {
          // Parcours post-commande : nouvelle étape (chips) / fin de quiz / retour panier.
          if (d.step === "done") {
            setSurvey(null);
          } else if (d.step === "cart") {
            // Le client a demandé à revenir au panier (Step C « I need a change »).
            // On ferme le chat et on le ramène au panier en navigation client-side.
            setSurvey(null);
            setOpen(false);
            shouldConnectRef.current = false;
            try {
              wsRef.current?.close();
            } catch {
              /* ignoré */
            }
            wsRef.current = null;
            justPlacedRef.current = false;
            navigate({ to: "/my-list" });
          } else {
            setSurvey({
              step: d.step,
              options: d.options || [],
              address: d.address || "",
              since: Date.now(),
            });
          }
        } else if (d.type === "history") {
          const msgs = d.messages || [];
          setMessages(msgs);
          clientMsgsRef.current = 0; // nouveaux messages de CETTE session depuis le chargement
          clientTypedRef.current = false;
          // Réouverture du chat : on RESTAURE "Support is typing…" si la fenêtre
          // des 2 min n'est pas finie (au lieu de l'effacer aveuglément au reconnect).
          if (Date.now() >= typingUntilRef.current) setAdminTyping(false);
          else setAdminTyping(true);
          scheduleTypingClearRef.current();
          // ÉTAPE 6 — cas commande SANS écrire (messages déjà dans l'historique) :
          // on offre le popup si l'historique contient la rassurance de Step A
          // (from:"system", « ✅ Order placed — ») et AUCUN vrai message tapé par
          // le client (les seuls from:"client" = le auto « 🛒 Order … has been placed »).
          if (!pushPromptShownRef.current && justPlacedRef.current) {
            const hasStepA = msgs.some(
              (mm) =>
                mm.from === "system" && /✅ Order placed/.test(mm.text || ""),
            );
            const typedByClient = msgs.some(
              (mm) =>
                mm.from === "client" && !/\bhas been placed\b/.test(mm.text || ""),
            );
            if (hasStepA && !typedByClient) offerPushAfterClientMsgRef.current();
          }
        } else if (d.type === "message" && d.message) {
          setMessages((m) => [...m, d.message]);
          // BADGE non-lus (12/12/2026) : message admin reçu DIRECTEMENT (socket
          // arrière-plan ouverte, chat FERMÉ) → badge affiché instantanément, sans
          // attendre de poll. Si le chat est ouvert, tout est déjà vu → rien.
          if (
            d.message.from === "admin" &&
            !openRef.current
          ) {
            setUnreadCount((c) => c + 1);
          }
          // Une vraie réponse de l'admin met fin à "typing". Les messages du client
          // (écho de ses propres envois) ne l'interrompent pas.
          if (d.message.from === "admin") {
            typingUntilRef.current = 0;
            setAdminTyping(false);
            if (typingClearRef.current) {
              clearTimeout(typingClearRef.current);
              typingClearRef.current = null;
            }
            // ÉTAPE 6 — (RASSURANCE ADMIN SUPPRIMÉE 12/12 : l'ancien « has been
            // received » n'existe plus — Step A gère la rassurance). Le popup push
            // est donc offert sur le message SYSTÈME de Step A juste après la commande,
            // et uniquement si le client n'a pas tapé de message avant.
          }
          if (
            d.message.from === "system" &&
            d.message.kind === "text" &&
            /✅ Order placed/.test(d.message.text || "")
          ) {
            offerPushAfterClientMsgRef.current();
          }
          // ÉTAPE 6 — message RÉEL tapé par le client (écho) → on offre le popup après
          // son 1er message. Le message auto « 🛒 Order … has been placed » (client sans
          // écriture) n'est PAS un vrai message tapé : il ne déclenche pas ici.
          if (d.message.from === "client") {
            const autoOrder =
              d.message.kind === "text" &&
              /\bhas been placed\b/.test(d.message.text || "");
            if (!autoOrder) {
              clientTypedRef.current = true;
              clientMsgsRef.current += 1;
              if (clientMsgsRef.current === 1) offerPushAfterClientMsgRef.current();
            }
          }
        }
      } catch {
        /* frame inconnue ignorée */
      }
    };
    next.onclose = () => {
      setStatus("offline");
      scheduleReconnectRef.current();
    };
    next.onerror = () => {
      /* onclose suit */
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId, visitorLabel]);

  // ── reconnexion à backoff exponentiel (via ref pour briser le cycle openWs↔schedule) ──
  const scheduleReconnect = useCallback(() => {
    if (!shouldConnectRef.current) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    const n = Math.min(reconnectAttemptRef.current++, 6);
    const delay = Math.min(1000 * Math.pow(2, n), 30000);
    setStatus("reconnecting");
    timerRef.current = setTimeout(() => {
      reconnectAttemptRef.current = 0;
      openWsRef.current();
    }, delay);
  }, []);

  const openWsRef = useRef(openWs);
  openWsRef.current = openWs;
  const scheduleReconnectRef = useRef(scheduleReconnect);
  scheduleReconnectRef.current = scheduleReconnect;

  // ── BADGE non-lus (12/12/2026) — INSTANTANÉ via WebSocket arrière-plan ──
  // Deux canaux :
  //   • Chat OUVERT → tout est vu → badge à 0, + on ouvre la socket (live).
  //   • Chat FERMÉ + client « engagé » (a déjà chatté/commandé) → on GARDE la WS
  //     ouverte en arrière-plan : chaque message admin reçu en direct incrémente le
  //     badge SANS délai (instantané). Un visiteur jamais engagé n'ouvre pas de
  //     socket permanente (zéro coût DO).
  //   • Filet : un GET /chat/unread au (re)chargement récupère le compteur serveur
  //     si le client vient de revenir après absence (compteur accumulé hors-ligne).
  useEffect(() => {
    openRef.current = open;
    if (open) {
      // Le chat est ouvert → tout est lu → ras le badge. (Le DO remet aussi son
      // compteur à zéro à l'upgrade.) On repart à 0 immédiatement.
      setUnreadCount(0);
      // Client « engagé » : on garantit une socket ouverte (même si le panneau a
      // été ouvert depuis un bouton) → le badge restera à 0 tant qu'on est dedans.
      if (isChatEngaged()) {
        shouldConnectRef.current = true;
        openWsRef.current();
      }
      return;
    }
    // Chat FERMÉ — si le client est engagé, on garde ou on (r)ouvre la WS en
    // arrière-plan pour recevoir les messages admin en direct (badge instantané).
    if (isChatEngaged()) {
      shouldConnectRef.current = true;
      openWsRef.current();
    }
    // Filet : au tout début, on synchronise quand même depuis le serveur (retour
    // d'absence / premier rendu) pour ne pas dépendre du seul live.
    const probe = async () => {
      try {
        const res = await fetch(`/chat/unread?c=${encodeURIComponent(clientId)}`);
        if (res.ok) {
          const data = (await res.json()) as { ok?: boolean; unread?: number };
          if (typeof data.unread === "number") setUnreadCount(data.unread);
        }
      } catch {
        /* hors-ligne / réseau : le badge ne se met simplement pas à jour ce tour */
      }
    };
    const t = setTimeout(probe, 600);
    return () => clearTimeout(t);
  }, [open, clientId]);

  // ANTI-CAPTURE dans le chat (12/12) : pendant que le panneau est OUVERT, on
  // neutralise la sélection, la copie/coupe et le menu contextuel SI la cible est
  // DANS le chat. Le reste du site reste intact (mêmes actions hors du panneau).
  // NB : ne bloque pas la capture d'écran système (PrintScreen/Snip) — l'OS garde
  // le contrôle — mais empêche de sélectionner/copier/extraire proprement le
  // contenu, ce qui rend la capture inexploitable et dissuade.
  useEffect(() => {
    if (!open) return;
    const chatRoot = () => document.querySelector('[data-chat-panel]');
    const insideChat = (t: EventTarget | null): boolean => {
      const root = chatRoot();
      return !!root && t instanceof Node && root.contains(t);
    };
    // Une bulle de PAIEMENT (data-copyable) reste sélectionnable/copiable : on
    // laisse passer les actions qui la ciblent (directement ou sur un descendant).
    const inCopyable = (t: EventTarget | null): boolean => {
      if (!t || !(t instanceof Node)) return false;
      const n = t instanceof Element ? t : t.parentElement; // copie déclenchée hors élément
      return !!n?.closest?.('[data-copyable]');
    };
    const blockCopy = (e: ClipboardEvent) => {
      if (insideChat(e.target) && !inCopyable(e.target)) e.preventDefault();
    };
    const blockCtx = (e: MouseEvent) => {
      if (insideChat(e.target) && !inCopyable(e.target)) e.preventDefault();
    };
    const blockSel = (e: Event) => {
      if (insideChat(e.target) && !inCopyable(e.target)) e.preventDefault();
    };
    document.addEventListener("copy", blockCopy, true);
    document.addEventListener("cut", blockCopy, true);
    document.addEventListener("contextmenu", blockCtx, true);
    document.addEventListener("selectstart", blockSel, true);
    return () => {
      document.removeEventListener("copy", blockCopy, true);
      document.removeEventListener("cut", blockCopy, true);
      document.removeEventListener("contextmenu", blockCtx, true);
      document.removeEventListener("selectstart", blockSel, true);
    };
  }, [open]);

  // ÉTAPE 6 — écran d'autorisation visible : au lieu du popup natif (discret, le
  // navigateur le place où il veut), on montre NOS modal pleine écran, centré et
  // immanquable, avec un bouton « Activer ». Le clic déclenche le popup natif.
  // Ne s'affiche que si l'autorisation est encore "default" ET pas refusée cette
  // session (sessionStorage, pour ne pas harceler).
  const shouldAskPush = () => {
    if (typeof window === "undefined" || !("Notification" in window)) return false;
    if (Notification.permission !== "default") return false;
    try {
      return sessionStorage.getItem("vape:pushdismiss") !== "1";
    } catch {
      return true;
    }
  };
  // À chaque ouverture du chat : si l'autorisation est à décider, on montre le modal.
  const maybePromptPush = useCallback(() => {
    if (shouldAskPush()) setShowPushPrompt(true);
  }, []);

  // « Activer les notifications » cliqué → demande native du navigateur (le popup
  // à 2 choix suit immédiatement), puis on archive la souscription si accordée.
  const turnOnPush = useCallback(() => {
    setShowPushPrompt(false);
    void ensurePushSubscription(clientId, emailRef.current || undefined).then(
      (s) => setPushState((prev) => (prev === "granted" ? prev : s)),
    );
  }, [clientId]);

  // « Plus tard » cliqué → on ferme et on ne re-demandera plus cette session.
  const notNowPush = useCallback(() => {
    setShowPushPrompt(false);
    try {
      sessionStorage.setItem("vape:pushdismiss", "1");
    } catch {
      /* ignoré */
    }
  }, []);

  // ÉTAPE 6 : après le 1er message client (ou le « Order placed… » auto), on OFFRE le
  // popup d'autorisation — jamais avant, et une seule fois par chargement de page.
  const offerPushAfterClientMsg = useCallback(() => {
    if (pushPromptShownRef.current) return;
    pushPromptShownRef.current = true;
    maybePromptPush();
  }, [maybePromptPush]);
  const offerPushAfterClientMsgRef = useRef(offerPushAfterClientMsg);
  offerPushAfterClientMsgRef.current = offerPushAfterClientMsg;

  const openPanel = useCallback(() => {
    markChatEngaged(); // ce client a ouvert le chat → éligible au badge arrière-plan
    setOpen(true);
    shouldConnectRef.current = true;
    openWsRef.current();
  }, []);

  const closePanel = useCallback(() => {
    setOpen(false);
    // ÉTAPE 4 : libère les aperçus photos si on ferme le chat (évite une fuite mémoire).
    setStagedImages((s) => {
      s.forEach((x) => URL.revokeObjectURL(x.url));
      return [];
    });
    // BADGE non-lus (12/12/2026) : pour un client ENGAGÉ on GARDE la WebSocket en
    // arrière-plan après fermeture → le badge se mettra à jour en direct quand
    // l'admin écrira, sans rouvrir le chat ni poller. Un visiteur jamais engagé
    // ferme bien la socket (pas de coût persistant pour lui).
    const engaged = isChatEngaged();
    if (!engaged) {
      shouldConnectRef.current = false;
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    if (typingClearRef.current) {
      clearTimeout(typingClearRef.current);
      typingClearRef.current = null;
    }
    if (!engaged) {
      try {
        wsRef.current?.close();
      } catch {
        /* ignoré */
      }
      wsRef.current = null;
    }
    // Après une commande : fermeture du chat → retour à la boutique (règle 28/11),
    // en navigation client-side (pas de rechargement → pas de flash du popup).
    if (justPlacedRef.current) {
      justPlacedRef.current = false;
      navigate({ to: "/" });
    }
  }, [navigate]);

  // Moment (b) : commande passée → ouvre + réépingle (o/e) + salutation serveur.
  useEffect(() => {
    const stamp = getOrderStamp();
    if (stamp) {
      orderRef.current = stamp.order;
      emailRef.current = stamp.email;
      amountRef.current = stamp.amount;
    }
    const h = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (!d) return;
      markChatEngaged(); // une commande = client engagé → badge arrière-plan
      orderRef.current = d.order;
      emailRef.current = d.email;
      amountRef.current = d.amount || "";
      saveOrderStamp({ order: d.order, email: d.email, amount: d.amount || "" });
      reconnectAttemptRef.current = 0;
      setOpen(true);
      justPlacedRef.current = true; // le chat s'ouvre après une commande
      shouldConnectRef.current = true;
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {
          /* ignoré */
        }
      }
      openWsRef.current();
    };
    window.addEventListener(CHAT_ORDER_EVENT, h);
    // 28/11 : boutons « Chat » du site (Header/Hero/Sidebar/barre du bas) →
    // ouvrent le widget directement, sans ancrer de commande.
    const openH = () => {
      markChatEngaged(); // bouton « Chat » du site → client engagé
      reconnectAttemptRef.current = 0;
      setOpen(true);
      shouldConnectRef.current = true;
      openWsRef.current();
    };
    window.addEventListener(CHAT_OPEN_EVENT, openH);
    // ÉTAPE 6 : une notification cliquée (« ?openChat=1 ») rouvre le site → quand
    // le widget se monte, s'il y a ce paramètre, on ouvre DIRECTEMENT le chat.
    const params = new URLSearchParams(location.search);
    if (params.has("openChat")) {
      try {
        history.replaceState(history.state, "", location.pathname + location.search.replace(/[?&]openChat(=[^&]*)?/, ""));
      } catch {
        /* ignoré */
      }
      reconnectAttemptRef.current = 0;
      setOpen(true);
      shouldConnectRef.current = true;
      openWsRef.current();
    }
    return () => {
      window.removeEventListener(CHAT_ORDER_EVENT, h);
      window.removeEventListener(CHAT_OPEN_EVENT, openH);
      if (timerRef.current) clearTimeout(timerRef.current);
      try {
        wsRef.current?.close();
      } catch {
        /* ignoré */
      }
    };
  }, []);

  // auto-scroll vers le bas
  useEffect(() => {
    listRef.current?.scrollTo({
      top: listRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [messages, status, open, adminTyping]);

  // Signal « le client écrit » → le DO envoie la pastille "typing…" à l'admin.
  // On ne renvoie le démarrage qu'une fois par séquence (pas à chaque frappe) ;
  // l'arrêt est déclenché après ~2,5 s d'inactivité (ou à l'envoi).
  const notifyTyping = (active: boolean) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== 1) return;
    if (typingStopRef.current) {
      clearTimeout(typingStopRef.current);
      typingStopRef.current = null;
    }
    if (active) {
      if (!typingSentRef.current) {
        typingSentRef.current = true;
        try {
          ws.send(JSON.stringify({ kind: "typing", active: true }));
        } catch {
          /* ignoré */
        }
      }
      typingStopRef.current = setTimeout(() => notifyTyping(false), 2500);
    } else if (typingSentRef.current) {
      typingSentRef.current = false;
      try {
        ws.send(JSON.stringify({ kind: "typing", active: false }));
      } catch {
        /* ignoré */
      }
    }
  };

  const send = () => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== 1) {
      setStatus("offline");
      openWsRef.current();
      return; // on garde le contenu, l'utilisateur peut renvoyer
    }
    // Coupe la frappe avant d'envoyer (sinon la pastille continuerait après le message).
    if (typingStopRef.current) {
      clearTimeout(typingStopRef.current);
      typingStopRef.current = null;
    }
    if (typingSentRef.current) {
      typingSentRef.current = false;
      try {
        ws.send(JSON.stringify({ kind: "typing", active: false }));
      } catch {
        /* ignoré */
      }
    }
    // ÉTAPE 4 : photo(s) en 2 temps — envoie les images étagées. La légende saisie
    // (si présente) accompagne CHAQUE photo : quel que soit le nombre choisi,
    // le texte part bien (corrigé : avant, il ne partait que sur la 1re).
    if (stagedImages.length > 0) {
      const caption = input.trim();
      const urls = stagedImages.map((s) => s.url);
      Promise.all(stagedImages.map((s) => s.file.arrayBuffer()))
        .then((bufs) => {
          stagedImages.forEach((img, i) => {
            try {
              ws.send(JSON.stringify({ kind: "imageText", text: caption }));
            } catch {
              /* ignoré */
            }
            try {
              ws.send(bufs[i]);
            } catch {
              /* ignoré */
            }
          });
        })
        .catch(() => {
          /* lecture fichier impossible — ignoré */
        });
      urls.forEach((u) => URL.revokeObjectURL(u));
      setStagedImages([]);
      setInput("");
      return;
    }
    const text = input.trim();
    if (!text) return;
    ws.send(JSON.stringify({ kind: "text", text, replyTo: replyToSeq ?? undefined }));
    setInput("");
    setReplyToSeq(null); // la réponse a été envoyée → on ferme la barre de reply
  };

  const onImage = async (e: React.ChangeEvent<HTMLInputElement>) => {
    // ÉTAPE 4 : envoi en 2 temps — on n'envoie PAS les photos à la sélection, on les
    // étage en aperçu (plusieurs possibles). L'envoi part quand le client tape
    // Envoyer, avec une légende optionnelle.
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (!files.length) return;
    const next = files.map((f) => ({ url: URL.createObjectURL(f), file: f }));
    setStagedImages((s) => [...s, ...next]);
  };

  const cancelImage = (i: number) => {
    const img = stagedImages[i];
    if (img) URL.revokeObjectURL(img.url);
    setStagedImages((s) => s.filter((_, idx) => idx !== i));
  };

  // ── 12/12 REPLY — clic sur la miniature citée → on fait défiler jusqu'au message
  // original (jump-to-quote, comme WhatsApp). scrollIntoView centre la bulle cible
  // dans le fil ; si le message n'est plus dans l'historique → rien (silencieux).
  const scrollToMessage = (seq: number) => {
    const list = listRef.current;
    if (!list) return;
    const target = list.querySelector(`[data-seq="${seq}"]`);
    if (!target) return;
    try {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
    } catch {
      target.scrollIntoView();
    }
  };

  // ── 12/12 REPLY — sélection d'un message à citer par geste ──
  // Trois gestes acceptés (habitudes AU mélangées) : swipe à GAUCHE, swipe à
  // DROITE, ou APPUI LONG. Tous sélectionnent le message → la barre « Reply to »
  // s'affiche. Les bulles de paiement copiables sont exemptées (inCopyable → on
  // ne vole pas la sélection de texte pour copier les coordonnées).
  const gesture = {
    start(e: React.PointerEvent, m: ChatMsg) {
      if (m.from === "client" && isPaymentMessage(m)) {
        gestureRef.current = { seq: -1, x: 0, y: 0, t: 0, moved: false, lpT: null };
        return;
      }
      const g = gestureRef.current;
      g.seq = m.seq;
      g.x = e.clientX;
      g.y = e.clientY;
      g.t = Date.now();
      g.moved = false;
      if (g.lpT) clearTimeout(g.lpT);
      // Appui long = sélection après 500 ms (même si on n'a pas bougé).
      g.lpT = setTimeout(() => {
        const cur = gestureRef.current;
        if (cur.seq === m.seq && !cur.moved) {
          cur.moved = true;
          setReplyToSeq((curSeq) => (curSeq === m.seq ? null : m.seq)); // toggle
        }
      }, 500);
    },
    move(e: React.PointerEvent, m: ChatMsg) {
      const g = gestureRef.current;
      if (g.seq !== m.seq) return;
      const dx = e.clientX - g.x;
      const dy = e.clientY - g.y;
      // Seuil de glissement : horizontal > 35px, plus grand que la verticale
      // (évite de déclencher sur un scroll vertical du fil).
      if (Math.abs(dx) > 35 && Math.abs(dx) > Math.abs(dy)) {
        g.moved = true;
        if (g.lpT) { clearTimeout(g.lpT); g.lpT = null; }
        setReplyToSeq((curSeq) => (curSeq === m.seq ? null : m.seq));
        g.seq = -1; // déclenché une fois
      }
    },
    end(m: ChatMsg) {
      const g = gestureRef.current;
      if (g.lpT) { clearTimeout(g.lpT); g.lpT = null; }
      // Appui long sans mouvement → déjà déclenché dans le timeout ; rien à faire ici.
      if (g.seq === m.seq) g.seq = -1;
    },
  };

  // ── Parcours post-commande : réponses + chrono + formulaires ──

  // Envoie la réponse du client à l'étape active au DO ({kind:"step"}).
  const sendStep = (pick: string, value?: string) => {
    const st = survey;
    const ws = wsRef.current;
    if (!st || !ws || ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify({ kind: "step", step: st.step, pick, value }));
    } catch {
      /* ignoré */
    }
  };

  // Clic sur une chip d'étape. Pour Step D « Change address » / Step E « Add my
  // number », on ouvre le formulaire (et on fige le chrono) au lieu d'envoyer :
  // la réponse part seulement à la validation.
  const onAnswer = (opt: SurveyOption) => {
    const st = survey;
    if (!st) return;
    if (st.step === "D" && opt.key === "change" && opt.value === "form") {
      setSurveyPaused(true);
      setAddrOpen(true);
      return;
    }
    if (st.step === "E" && opt.key === "phone" && opt.value === "type") {
      setSurveyPaused(true);
      setPhoneOpen(true);
      return;
    }
    // ⚠️ On transmet opt.value : le DO au Step B exige `pick==="method" && value`
    // (sinon le clic n'entre dans aucune branche → bouton « figé », rien n'avance).
    sendStep(opt.key, opt.value);
  };

  // Découpe "21 Marina Drive, Ascot WA" en street / city / postcode pour pré-remplir
  // le formulaire d'adresse du Step D.
  const splitAddr = (addr: string) => {
    const parts = addr.split(",").map((s) => s.trim());
    let street = parts[0] || "";
    let city = "";
    let postcode = "";
    if (parts.length >= 2) {
      const seg = parts.slice(1).join(" ").trim().split(/\s+/);
      if (seg.length && /^\d{4}$/.test(seg[seg.length - 1])) postcode = seg.pop()!;
      city = seg.join(" ") || "";
    }
    return { street, city, postcode };
  };

  const confirmAddr = () => {
    const street = aStreet.trim();
    const city = aCity.trim();
    const postcode = aPostcode.trim();
    // Validation « raisonnable » — DANS le chat uniquement (le site reste inchangé).
    if (street.length < 5 || !/\d/.test(street)) {
      setAddrErr("Please check: street name with a number (e.g. 21 Marina Dr)");
      return;
    }
    if (city.replace(/[^A-Za-z]/g, "").length < 2) {
      setAddrErr("Please check the city / suburb");
      return;
    }
    if (postcode && !/^\d{4}$/.test(postcode)) {
      setAddrErr("Postcode (optional) must be 4 digits");
      return;
    }
    const formatted = postcode ? `${street}, ${city} ${postcode}` : `${street}, ${city}`;
    setAddrErr(null);
    setSurveyPaused(false);
    setAddrOpen(false);
    sendStep("change", formatted); // nouvelle adresse → récap + notif TG
  };
  const cancelAddr = () => {
    setSurveyPaused(false);
    setAddrOpen(false);
    setAddrErr(null);
  };

  const confirmPhone = () => {
    const p = phoneVal.trim();
    const digits = p.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 12) {
      setPhoneErr("Please enter a valid phone number (e.g. 04XX XXX XXX)");
      return;
    }
    setPhoneErr(null);
    setSurveyPaused(false);
    setPhoneOpen(false);
    sendStep("phone", p);
  };
  const cancelPhone = () => {
    setSurveyPaused(false);
    setPhoneOpen(false);
    setPhoneErr(null);
  };

  // Rappel doux : après 60 s sans réponse, on avance avec un défaut (¯\_(ツ)_/¯
  // l'étape ne bloque jamais, conformément au cahier des charges). Le DO ignore
  // toute réponse périmée, donc un double envoi est sans risque.
  const autoAdvance = (step: string) => {
    if (step === "B") sendStep("none");
    else if (step === "C") sendStep("confirm");
    else if (step === "D") sendStep("confirm");
    else if (step === "E") sendStep("skip");
  };

  // Chrono de chaque étape : 60 s, progrès affiché en barre. Figé quand un
  // formulaire est ouvert. À 0 → rappel doux puis avance-auto une seule fois.
  useEffect(() => {
    if (!survey) {
      setStepMs(null);
      startedRef.current = null;
      autoFiredRef.current = null;
      setSurveyPaused(false);
      return;
    }
    if (startedRef.current !== survey.step) {
      startedRef.current = survey.step;
      autoFiredRef.current = null;
      setSurveyPaused(false);
      setAddrOpen(false);
      setPhoneOpen(false);
      setAddrErr(null);
      setPhoneErr(null);
      if (survey.step === "D") {
        const { street, city, postcode } = splitAddr(survey.address);
        setAStreet(street);
        setACity(city);
        setAPostcode(postcode);
      }
      setStepMs(60000);
      return;
    }
    if (surveyPaused) return; // formulaire ouvert → chrono figé
    if (stepMs === null) return;
    if (stepMs <= 0) {
      if (autoFiredRef.current !== survey.step) {
        autoFiredRef.current = survey.step; // une seule fois par étape
        autoAdvance(survey.step);
      }
      return;
    }
    const t = setTimeout(() => setStepMs((s) => (s === null ? null : s - 1000)), 1000);
    return () => clearTimeout(t);
  }, [survey, stepMs, surveyPaused]);

  // Remise à zéro du chrono si l'utilisateur ferme le chat.
  useEffect(() => {
    if (!open) {
      setSurvey(null);
      setAddrOpen(false);
      setPhoneOpen(false);
      setSurveyPaused(false);
    }
  }, [open]);

  return (
    <>
      <style>{`
        @keyframes typingBounce { 0%,60%,100%{transform:translateY(0)} 30%{transform:translateY(-4px)} }
        .typing-dot{ width:6px;height:6px;border-radius:9999px;background:#7C3AED;opacity:.55;display:inline-block;animation:typingBounce 1.2s infinite ease-in-out; }
      `}</style>
      {!open && (
        <button
          type="button"
          aria-label="Open live chat"
          onClick={openPanel}
          className="fixed bottom-24 right-5 md:bottom-28 md:right-6 z-[1000] h-14 w-14 rounded-full bg-[#7C3AED] text-white shadow-xl hover:bg-[#6d28d9] transition-colors flex items-center justify-center"
        >
          <MessageCircle className="h-6 w-6" />
          {/* BADGE non-lus (12/12/2026) : petit compteur rouge en haut à droite du
             bouton — le client voit D'UN SEUL COUP qu'on lui a écrit sans ouvrir
             le chat, même au retour après absence. */}
          {unreadCount > 0 && (
            <span className="absolute -right-0.5 -top-0.5 min-w-[20px] h-5 px-1 rounded-full bg-[#DC2626] text-white text-[11px] font-bold flex items-center justify-center border-2 border-[#7C3AED]">
              {unreadCount > 99 ? "99+" : unreadCount}
            </span>
          )}
        </button>
      )}

      {open && (
        <div
          data-chat-panel
          className="fixed left-0 right-0 top-0 bottom-0 z-[1000] flex flex-col bg-white border border-[#E8E8E8] md:left-auto md:right-5 md:bottom-24 md:top-auto md:h-[560px] md:w-[380px] md:rounded-2xl md:shadow-2xl select-none [-webkit-touch-callout:none] [user-select:none]"
        >
          <div className="flex items-center gap-3 bg-[#7C3AED] px-4 py-3 text-white md:rounded-t-2xl">
            <div className="flex items-center justify-center rounded-full bg-white/15 h-9 w-9">
              <MessageCircle className="h-5 w-5" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="font-bold text-[15px] leading-tight">Vape Spot — live chat</p>
              <p className="flex items-center gap-1.5 text-[12px] text-white/85 leading-tight mt-0.5">
                {adminTyping ? (
                  <>
                    <span className="h-2 w-2 rounded-full bg-green-300 animate-pulse" />
                    Support is typing…
                  </>
                ) : (
                  <>
                    <span className="h-2 w-2 rounded-full bg-green-500" />
                    Support online — a real person replies
                  </>
                )}
              </p>
            </div>
            <button
              type="button"
              aria-label="Close chat"
              onClick={closePanel}
              className="shrink-0 rounded-full p-1 hover:bg-white/15 text-white"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          {/* ÉTAPE 6 — navigateur qui bloque les notifications : message court et humain,
             sans instructions techniques. Le popup natif a déjà été proposé. */}
          {pushState === "denied" && (
            <div className="px-3 py-2 bg-[#FFF7ED] border-b border-[#FEE2C4] text-[11.5px] text-[#7C2D12] leading-snug">
              Browser notifications are off — so we can&apos;t ping you when you leave the site. You&apos;ll
              still see our replies here when you come back.
            </div>
          )}

          {/* ÉTAPE 6 — écran d'autorisation pleine ÉCRAN, centré, immanquable. Le popup
             natif (2 choix) suit au clic sur « Activer ». Ne s'affiche que si
             l'autorisation est à décider et pas refusée cette session. */}
          {showPushPrompt && (
            <div className="fixed inset-0 z-[2000] flex items-center justify-center bg-black/60 px-6">
              <div className="w-full max-w-sm rounded-2xl bg-white p-6 text-center shadow-2xl">
                <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-[#F0EEFF]">
                  <MessageCircle className="h-7 w-7 text-[#7C3AED]" />
                </div>
                <h3 className="mt-3 text-[17px] font-bold text-black">
                  Get notified when we reply
                </h3>
                <p className="mt-1.5 text-[13px] text-[#6E6E73] leading-snug">
                  Turn on notifications so you don&apos;t miss our reply — even if you
                  leave the site.
                </p>
                <p className="mt-2 text-[11.5px] text-[#9E9E9E] leading-snug">
                  One more step: your browser will ask for permission at the top of the
                  page — tap Allow there.
                </p>
                <button
                  type="button"
                  onClick={turnOnPush}
                  className="mt-5 w-full rounded-xl bg-[#7C3AED] py-3 text-[15px] font-semibold text-white hover:bg-[#6d28d9]"
                >
                  Continue
                </button>
                <button
                  type="button"
                  onClick={notNowPush}
                  className="mt-2 w-full rounded-xl py-2 text-[13.5px] text-[#6E6E73] hover:bg-[#F5F5F7]"
                >
                  Not now
                </button>
              </div>
            </div>
          )}

          <div ref={listRef} className="flex-1 overflow-y-auto bg-[#FAFAFA] px-3 py-4 space-y-3">
            {messages.length === 0 && (
              <div className="text-center text-[13px] text-[#6E6E73] mt-6 px-6 leading-snug">
                Ask us anything — delivery, payment, a recommendation. A real person
                answers you here, usually within a couple of minutes.
              </div>
            )}
            {messages.map((m) => {
              if (m.from === "system") {
                return (
                  <div key={m.seq} className="flex justify-center">
                    <div className="max-w-[90%] min-w-0 text-center rounded-xl bg-[#EFEBFF] border border-[#E2DAFF] px-3 py-2 text-[12.5px] text-[#4A3F7A] leading-snug whitespace-pre-line break-words [overflow-wrap:anywhere]">
                      {m.text}
                    </div>
                  </div>
                );
              }
              const mine = m.from === "client";
              // Étape 2 : l'accusé (✓ / ✓✓) est collé au bout du message, à droite,
              // comme les messageries (WhatsApp). Sur les messages du client.
              const receipt = mine ? (
                m.seq <= readUpto ? (
                  <CheckCheck className="h-3 w-3 shrink-0 text-[#B7F0C8]" />
                ) : (
                  <Check className="h-3 w-3 shrink-0 text-white/70" />
                )
              ) : null;
              // Heure du client (fuseau local du navigateur → heure du client).
              const timeStr = new Date(m.at).toLocaleTimeString("en-AU", {
                hour: "2-digit",
                minute: "2-digit",
              });
              return (
                <div key={m.seq} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                  <div
                    data-seq={m.seq}
                    data-copyable={isPaymentMessage(m) ? "" : undefined}
                    onPointerDown={(e) => gesture.start(e, m)}
                    onPointerMove={(e) => gesture.move(e, m)}
                    onPointerUp={() => gesture.end(m)}
                    onPointerCancel={() => gesture.end(m)}
                    className={`min-w-0 max-w-[82%] rounded-2xl px-3 py-2 text-[13.5px] leading-snug whitespace-pre-line break-words touch-pan-y ${
                      mine
                        ? "bg-[#7C3AED] text-white rounded-br-sm"
                        : "bg-white border border-[#E8E8E8] text-black rounded-bl-sm"
                    } ${isPaymentMessage(m) ? "select-text [user-select:text] [-webkit-user-select:text]" : ""}`}
                  >
                    {/** 12/12 REPLY — miniature du message cité au-dessus de la
                       réponse (pattern WhatsApp). Résolu depuis l'historique par seq ;
                       si introuvable (supprimé/purgé/hors MAX_HISTORY) → libellé neutre. */}
                    {m.replyTo != null && (() => {
                      const quoted = messages.find((mm) => mm.seq === m.replyTo);
                      const qWho = quoted ? (quoted.from === "client" ? "You" : "VapeSpot") : "a previous message";
                      const qText = quoted
                        ? quoted.kind === "image"
                          ? "📷 Photo"
                          : (quoted.text || "").replace(/\s+/g, " ").trim().slice(0, 80) || "Message"
                        : null;
                      return (
                        <div
                          data-reply-quote
                          role="button"
                          tabIndex={0}
                          onClick={() => scrollToMessage(m.replyTo as number)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              scrollToMessage(m.replyTo as number);
                            }
                          }}
                          title={qText ? "Jump to the quoted message" : undefined}
                          className={`group mb-1.5 rounded-lg border-l-2 px-2 py-1 text-[11.5px] leading-snug cursor-pointer transition hover:bg-[#F0EBFF] ${
                            mine
                              ? "border-[#E2DAFF] bg-[#FFFFFF]/15 text-white/90 hover:bg-[#FFFFFF]/25"
                              : "border-[#9F7AEA] bg-[#F6F3FF] text-[#6E6E73]"
                          }`}
                        >
                          <p className={`font-semibold ${mine ? "text-white/95" : "text-[#5B3DF5]"}`}>
                            {qWho}
                          </p>
                          <p className="truncate">{qText ?? "⌀ replied to a message that was removed"}</p>
                        </div>
                      );
                    })()}
                    {m.kind === "image" && m.image ? (
                      <>
                        <img
                          src={m.image}
                          alt="Shared photo"
                          loading="lazy"
                          className="max-h-64 w-full rounded-lg object-contain bg-black"
                        />
                        {m.text ? (
                          <>
                            <p className="mt-1.5 text-[13px] whitespace-pre-line break-words break-all">
                              {m.text}
                            </p>
                            <div
                              className={`mt-0.5 flex items-center justify-end gap-1 text-[10px] leading-none ${
                                mine ? "text-white/70" : "text-[#9E9E9E]"
                              }`}
                            >
                              {timeStr}
                              {receipt}
                            </div>
                          </>
                        ) : (
                          <div
                            className={`mt-1 flex items-center justify-end gap-1 text-[10px] leading-none ${
                              mine ? "text-white/70" : "text-[#9E9E9E]"
                            }`}
                          >
                            {timeStr}
                            {receipt}
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="flex items-end gap-1.5 min-w-0">
                        <span className="whitespace-pre-line break-words [overflow-wrap:anywhere] min-w-0 flex-1">
                          {m.text}
                        </span>
                        <span
                          className={`shrink-0 text-[10px] leading-none ${
                            mine ? "text-white/70" : "text-[#9E9E9E]"
                          }`}
                        >
                          {timeStr}
                        </span>
                        {receipt}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* ── « Support is typing… » TOUJOURS visible (12/12) ──
             Placé HORS de la liste scrollable ci-dessus (dans listRef) : il ne se
             perd plus en bas du fil quand le client fait défiler. Épinglé juste
             sous les messages, au-dessus du formulaire / de l'input, donc visible
             sans aucun défilement. */}
          {adminTyping && (
            <div className="px-3 pb-1.5 bg-[#FAFAFA]">
              <div className="flex justify-start">
                <div className="inline-flex rounded-2xl px-3 py-2 bg-white border border-[#E8E8E8] text-black rounded-bl-sm items-center gap-1.5">
                  <span className="typing-dot" />
                  <span className="typing-dot" style={{ animationDelay: "150ms" }} />
                  <span className="typing-dot" style={{ animationDelay: "300ms" }} />
                  <span className="ml-1.5 text-[12px] text-[#9E9E9E]">Support is typing…</span>
                </div>
              </div>
            </div>
          )}

          {/* ── Parcours post-commande : étape active (chips) / formulaires ── */}
          {survey && addrOpen && (
            <div className="border-t border-[#EEE] bg-[#FAFAFA] px-3 py-2.5">
              <p className="mb-2 text-[11px] text-[#6E6E73]">
                ⏸ Countdown paused — take your time. Update your delivery address:
              </p>
              <div className="space-y-2">
                <input
                  value={aStreet}
                  onChange={(e) => setAStreet(e.target.value)}
                  placeholder="Street &amp; number"
                  className={`w-full rounded-lg border bg-white px-2.5 py-1.5 text-[13px] text-black placeholder:text-[#9E9E9E] focus:outline-none focus:border-[#7C3AED] ${
                    addrErr ? "border-[#DC2626]" : "border-[#E8E8E8]"
                  }`}
                />
                <div className="grid grid-cols-2 gap-2">
                  <input
                    value={aCity}
                    onChange={(e) => setACity(e.target.value)}
                    placeholder="City / suburb"
                    className="w-full rounded-lg border border-[#E8E8E8] bg-white px-2.5 py-1.5 text-[13px] text-black placeholder:text-[#9E9E9E] focus:outline-none focus:border-[#7C3AED]"
                  />
                  <input
                    value={aPostcode}
                    onChange={(e) => setAPostcode(e.target.value)}
                    placeholder="Postcode (optional)"
                    className="w-full rounded-lg border border-[#E8E8E8] bg-white px-2.5 py-1.5 text-[13px] text-black placeholder:text-[#9E9E9E] focus:outline-none focus:border-[#7C3AED]"
                  />
                </div>
                {addrErr && (
                  <p className="text-[11.5px] text-[#DC2626]">{addrErr}</p>
                )}
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={cancelAddr}
                    className="flex-1 rounded-lg border border-[#E8E8E8] bg-white px-3 py-2 text-[13px] text-[#6E6E73] hover:bg-[#F5F5F7]"
                  >
                    ✕ Cancel
                  </button>
                  <button
                    type="button"
                    onClick={confirmAddr}
                    className="flex-1 rounded-lg bg-[#7C3AED] px-3 py-2 text-[13px] font-semibold text-white hover:bg-[#6d28d9]"
                  >
                    ✓ Confirm
                  </button>
                </div>
              </div>
            </div>
          )}

          {survey && phoneOpen && (
            <div className="border-t border-[#EEE] bg-[#FAFAFA] px-3 py-2.5">
              <p className="mb-2 text-[11px] text-[#6E6E73]">
                ⏸ Countdown paused — take your time. Your phone number (in case the courier needs you):
              </p>
              <input
                value={phoneVal}
                onChange={(e) => setPhoneVal(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && confirmPhone()}
                placeholder="04XX XXX XXX"
                inputMode="tel"
                className={`w-full rounded-lg border bg-white px-2.5 py-1.5 text-[13px] text-black placeholder:text-[#9E9E9E] focus:outline-none focus:border-[#7C3AED] ${
                  phoneErr ? "border-[#DC2626]" : "border-[#E8E8E8]"
                }`}
              />
              {phoneErr && <p className="mt-1 text-[11.5px] text-[#DC2626]">{phoneErr}</p>}
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  onClick={cancelPhone}
                  className="flex-1 rounded-lg border border-[#E8E8E8] bg-white px-3 py-2 text-[13px] text-[#6E6E73] hover:bg-[#F5F5F7]"
                >
                  ✕ Cancel
                </button>
                <button
                  type="button"
                  onClick={confirmPhone}
                  className="flex-1 rounded-lg bg-[#7C3AED] px-3 py-2 text-[13px] font-semibold text-white hover:bg-[#6d28d9]"
                >
                  ✓ Confirm
                </button>
              </div>
            </div>
          )}

          {survey && !addrOpen && !phoneOpen && (
            <div className="border-t border-[#EEE] bg-white px-3 py-2.5">
              <div className="mb-2 flex items-center gap-2">
                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#F0EEFF]">
                  <div
                    className="h-full rounded-full bg-[#7C3AED] transition-all duration-1000 ease-linear"
                    style={{
                      width: `${
                        surveyPaused ? 100 : Math.max(0, ((stepMs ?? 0) / 60000) * 100)
                      }%`,
                    }}
                  />
                </div>
                {stepMs != null && stepMs <= 30000 && !surveyPaused ? (
                  <span className="whitespace-nowrap text-[10.5px] text-[#9E9E9E]">
                    Still here — tap an option when you&apos;re ready
                  </span>
                ) : (
                  <span className="whitespace-nowrap text-[10.5px] text-[#C4B5FD]">
                    {surveyPaused ? "⏸ Paused" : `${Math.ceil((stepMs ?? 0) / 1000)}s`}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2">
                {survey.options.map((opt, i) => {
                  // Step B = choix de méthode → on affiche l'icône en pastille ronde,
                  // façon « Payment required » d'OrderSummary, au lieu des emoji du DO.
                  const method = survey.step === "B" ? METHOD_ICONS[opt.value || ""] : null;
                  const isMethod = Boolean(method);
                  return (
                    <button
                      key={i}
                      type="button"
                      onClick={() => onAnswer(opt)}
                      className={`rounded-lg border px-3 py-2.5 text-center text-[13px] font-medium transition-colors ${
                        survey.options.length > 2
                          ? "border-[#E8E8E8] bg-white text-[#333] hover:border-[#7C3AED] hover:bg-[#F7F4FF]"
                          : "border-[#7C3AED]/30 bg-[#F7F4FF] text-[#6D28D9] hover:bg-[#EDE7FF]"
                      } ${isMethod ? "flex items-center justify-center gap-2 py-2.5" : ""}`}
                    >
                      {method ? (
                        <>
                          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#DDD6FF] text-[#5B3DF5]">
                            <method.Icon className="h-4 w-4" />
                          </span>
                          <span className="text-left">{method.label}</span>
                        </>
                      ) : (
                        opt.label
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="border-t border-[#E8E8E8] bg-white px-3 py-2.5 md:rounded-b-2xl">
            {/* ÉTAPE 4 : aperçus des photos étagées, PAS encore envoyées */}
            {stagedImages.length > 0 && (
              <div className="mb-2 flex items-center gap-2.5">
                {stagedImages.length > 1 ? (
                  <div className="flex gap-1.5">
                    {stagedImages.map((img, i) => (
                      <div key={i} className="relative shrink-0">
                        <img
                          src={img.url}
                          alt={`Photo preview ${i + 1}`}
                          className="h-12 w-12 rounded-lg border border-[#E8E8E8] object-cover"
                        />
                        <button
                          type="button"
                          aria-label="Remove photo"
                          onClick={() => cancelImage(i)}
                          className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-[#7C3AED] text-white"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="relative shrink-0">
                    <img
                      src={stagedImages[0].url}
                      alt="Photo preview"
                      className="h-12 w-12 rounded-lg border border-[#E8E8E8] object-cover"
                    />
                    <button
                      type="button"
                      aria-label="Remove photo"
                      onClick={() => cancelImage(0)}
                      className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-[#7C3AED] text-white"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                )}
                <span className="flex-1 text-[12px] text-[#6E6E73]">
                  {stagedImages.length === 1
                    ? "Photo ready — tap send to share it"
                    : `${stagedImages.length} photos ready — tap send to share them`}
                </span>
              </div>
            )}
            {/* 12/12 REPLY — barre « Reply to » au-dessus de la saisie : montre le
               message sélectionné (seq) et un ✕ pour annuler. */}
            {replyToSeq != null && (() => {
              const quoted = messages.find((mm) => mm.seq === replyToSeq);
              if (!quoted) return null;
              const who = quoted.from === "client" ? "You" : "VapeSpot";
              const preview = quoted.kind === "image"
                ? "📷 Photo"
                : (quoted.text || "").replace(/\s+/g, " ").trim().slice(0, 60) || "Message";
              return (
                <div className="mb-1.5 flex items-center gap-2 rounded-xl border border-[#E2DAFF] bg-[#EFEBFF] px-2.5 py-1.5">
                  <MessageCircle className="h-3.5 w-3.5 shrink-0 text-[#7C3AED]" />
                  <div className="min-w-0 flex-1 leading-tight">
                    <p className="text-[10.5px] font-semibold text-[#5B3DF5]">Reply to {who}</p>
                    <p className="truncate text-[11.5px] text-[#4A3F7A]">{preview}</p>
                  </div>
                  <button
                    type="button"
                    aria-label="Cancel reply"
                    onClick={() => setReplyToSeq(null)}
                    className="shrink-0 rounded-full p-1 text-[#7C3AED] hover:bg-[#E2DAFF]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })()}
            <div className="flex items-end gap-2">
              <input
                type="file"
                accept="image/*"
                multiple
                ref={fileRef}
                className="hidden"
                onChange={onImage}
              />
              <button
                type="button"
                aria-label="Send photo"
                onClick={() => fileRef.current?.click()}
                className="shrink-0 rounded-full p-2 text-[#7C3AED] hover:bg-[#F0EEFF]"
              >
                <Paperclip className="h-5 w-5" />
              </button>
              <textarea
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  notifyTyping(e.target.value.trim().length > 0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    send();
                  }
                }}
                rows={1}
                placeholder={stagedImages.length > 0 ? "Add a caption…" : "Type a message…"}
                className="flex-1 resize-none rounded-xl border border-[#E8E8E8] bg-[#FAFAFA] px-3 py-2 text-[13.5px] text-black placeholder:text-[#9E9E9E] focus:outline-none focus:border-[#7C3AED]"
              />
              <button
                type="button"
                aria-label="Send"
                onClick={send}
                disabled={!input.trim() && stagedImages.length === 0}
                className={`shrink-0 rounded-full p-2.5 transition-colors ${
                  input.trim() || stagedImages.length > 0
                    ? "bg-[#7C3AED] text-white hover:bg-[#6d28d9]"
                    : "bg-[#E8E8E8] text-[#9E9E9E] cursor-not-allowed"
                }`}
              >
                <Send className="h-5 w-5" />
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}