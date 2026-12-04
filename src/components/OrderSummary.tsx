import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { Send, ShieldAlert, Wallet, Landmark, Lock, Timer, Zap, Truck, MapPin, Bitcoin, Gift } from "lucide-react";
import { findProduct, formatPrice, onImageError, productCard } from "@/lib/data";
import { captureClickId, getRecentOrder, saveLastOrder, useMyList } from "@/lib/storage";
import { trackPopcashConversion } from "@/lib/conversion";
import type { Product } from "@/lib/types";
import {
  buildOrderLines,
  lineTotal,
  ordersTotal,
} from "@/lib/telegram";
import { CRYPTO_DISCOUNT_PERCENT } from "@/lib/packs";
import { MIN_ORDER_AUD, cryptoDiscounted } from "@/lib/checkout";
import { dispatchOrderPlaced, getClientId, getVisitorLabel } from "@/lib/chat";

export function OrderSummary() {
  const { items } = useMyList();
  const [products, setProducts] = useState<Product[]>([]);
  const [deliveryAddress, setDeliveryAddress] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [email, setEmail] = useState("");
  const [deliveryMethod, setDeliveryMethod] = useState<"courier" | "australia_post">("courier");
  // Numéro VS-XXXX renvoyé par le serveur après création (Étape 1)
  const [placedOrder, setPlacedOrder] = useState<null | string>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all(items.map((i) => findProduct(i.productId))).then((list) => {
      if (!cancelled) setProducts(list.filter((p): p is Product => p !== null));
    });
    return () => { cancelled = true; };
  }, [items]);

  // Un visiteur pub qui atteint le panier = micro-conversion (Conv. 1 PopCash)
  useEffect(() => {
    captureClickId();
    trackPopcashConversion(1);
  }, []);

  const lines = buildOrderLines(items, products);
  const total = ordersTotal(lines);
  const cryptoTotal = cryptoDiscounted(total);
  // Anti-doublon : si une commande a été passée il y a < 15 min (panier conservé),
  // on prévient le client avant qu'il ne valide une DEUXIÈME commande.
  const recentOrder = placedOrder ? null : getRecentOrder();
  // Anti-doublon frontend : `submittingRef` (synchrone, réagit à un double-clic dans
  // le même tick) bloque toute 2ᵉ soumission tant que la 1ʳᵉ est en vol. `submitting`
  // (state) sert seulement à griser le bouton. `tokenRef` fournit le token
  // d'idempotence serveur : STABLE pour cette tentative (un retry réseau renvoie le
  // même token → le serveur refait la même commande, pas de doublon) et réinitialisé
  // après succès pour que la prochaine commande ait un token neuf.
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const tokenRef = useRef<string | null>(null);
  const handlePlaceOrder = async () => {
    // Clic "Proceed to Checkout" = tentative de commande (Conv. 2 PopCash)
    if (submittingRef.current) return;
    trackPopcashConversion(2);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      toast.error("Please enter your email address — we'll send your confirmation there.");
      return;
    }
    // Token d'idempotence de cette tentative (voir commentaire au-dessus).
    if (!tokenRef.current) {
      tokenRef.current =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    }
    submittingRef.current = true;
    setSubmitting(true);
    // L'adresse de livraison ne bloque JAMAIS (règle 22/11) : peu importe ce
    // que le client tape — ou laisse vide — le clic avance. L'admin clarifie
    // par Telegram si besoin. On la transmet telle quelle au serveur.
    try {
      const res = await fetch("/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email,
          // Token d'idempotence anti-doublon (serveur) — voir plus haut.
          clientToken: tokenRef.current,
          // Identité du chat : clé opaque + label Visitor → le serveur pose le
          // bouton « ↩️ Reply » et la mention « Visitor NNNN » sur les notifs.
          clientId: getClientId(),
          visitorLabel: getVisitorLabel(),
          customerName,
          deliveryAddress,
          deliveryMethod,
          items: lines.map((l) => ({
            productId: String(l.product.id),
            name: l.product.name,
            quantity: l.quantity,
            // Prix unitaire EFFECTIF : le pack (packPrice) peut changer le prix
            // → on transmet le total de la ligne divisé par la quantité, pour que
            // le serveur recouvre exactement le même montant que le panier.
            priceAud: Math.round((lineTotal(l) / l.quantity) * 100) / 100,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "order_failed");
      setPlacedOrder(data.orderNumber);
      // Le panier n'est PAS vidé (décision 21/11) : le client vient de créer une
      // commande PENDING (paiement manuel en attente) et garde sa sélection pour
      // la modifier. Le champ recentOrder ci-dessous protège contre la commande
      // en double : tant qu'une commande de < 15 min existe, on avertit avant
      // tout nouveau "Proceed to Checkout".
      saveLastOrder(data.orderNumber);
      // Le chat s'ouvre et la commande y est injectée (o/e/amount) + salutation
      // préenregistrée servies par le DO. Le client reste SUR LE SITE : quand il
      // quitte le chat, le ChatWidget le renvoie vers la boutique (règle 28/11,
      // limiter Telegram au maximum — plus aucune porte Telegram après commande).
      dispatchOrderPlaced({
        order: data.orderNumber,
        email,
        amount: typeof data.totalAud === "number" ? String(data.totalAud) : "",
      });
      toast.success(`Order ${data.orderNumber} placed — reply in the chat to confirm it.`);
      // tentative réussie → le token ne doit plus servir (une future commande = nouveau token)
      tokenRef.current = null;
    } catch {
      // échec : le token RESTE → un retry renverra la même tentative, pas de doublon
      toast.error("We couldn't place your order right now. Please try again.");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  if (placedOrder) {
    return (
      <div className="px-4 py-12 md:py-16 text-center">
        <div
          className="max-w-[560px] mx-auto bg-[#F0EEFF] border-[3px] border-[#7C3AED] rounded-2xl px-5 py-8 md:px-8 md:py-10 space-y-5"
        >
          <p className="text-2xl md:text-3xl font-extrabold text-[#7C3AED]">
            Order {placedOrder} placed 🎉
          </p>
          <p className="text-lg md:text-xl font-bold text-[#0A0A0A] leading-snug">
            Your order is attached to the chat — it just opened at the bottom of this page.
          </p>
          <p className="text-[15px] md:text-[16px] text-[#4A4458] leading-snug">
            Reply in the chat and our team will confirm your order with the payment
            instructions — no need to leave the site. Your email{" "}
            <span className="font-bold">{email}</span> was registered with the order.
          </p>
          <div className="border-t-2 border-[#DDD6FF] pt-4 text-[14px] md:text-[15px] text-[#6E6E73] leading-snug">
            <span className="font-bold text-[#0A0A0A]">Your cart is still kept</span> — you can adjust
            it, but make sure not to place a double order.
          </div>
        </div>
        <div className="mt-6">
          <Link
            to="/"
            className="inline-flex items-center justify-center bg-black text-white rounded-xl px-6 py-4 text-[17px] font-bold hover:bg-[#1a1a1a] transition-colors"
          >
            Back to shop
          </Link>
        </div>
      </div>
    );
  }

  if (lines.length === 0) {
    return (
      <div className="px-4 py-16 text-center space-y-4">
        <p className="text-[#6E6E73]">Nothing to order yet.</p>
        <Link
          to="/"
          className="inline-flex items-center justify-center bg-black text-white rounded-none px-5 py-3 font-semibold"
        >
          Browse Products
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-3 px-4 pb-6">

      {/* ── Alerte anti-doublon (dernière commande < 15 min) ── */}
      {recentOrder && (
        <div className="bg-[#FEF6E7] border border-[#F5D9A8] p-4 flex items-start gap-3">
          <ShieldAlert className="h-5 w-5 text-[#B2680A] shrink-0 mt-0.5" />
          <div className="text-[13px] text-[#7A4A06] leading-snug">
            <p className="font-bold text-[#7A4A06]">
              You already placed order {recentOrder.id} a few minutes ago.
            </p>
            <p>
              This cart is still being kept for you. Please check your email
              for the payment instructions before placing a new order — a
              second order here would be a separate one.
            </p>
          </div>
        </div>
      )}

      {/* ── Your Products ── */}
      <div className="bg-white border border-[#E8E8E8] p-4">
        <div className="flex items-baseline gap-2 mb-3">
          <h2 className="font-bold text-black text-[15px]">Your Products</h2>
          <span className="text-xs text-[#9E9E9E]">({lines.length} {lines.length === 1 ? "item" : "items"})</span>
        </div>

        {/* Column headers */}
        <div className="grid grid-cols-[1fr_auto_auto_auto] gap-x-4 text-[11px] text-[#9E9E9E] uppercase tracking-wide pb-2 border-b border-[#F0F0F0]">
          <span>Product</span>
          <span className="text-right">Price</span>
          <span className="text-center">Qty</span>
          <span className="text-right">Total</span>
        </div>

        <ul>
          {lines.map((l, i) => {
            return (
              <li
                key={l.product.id}
                className={`grid grid-cols-[1fr_auto_auto_auto] gap-x-4 items-center py-3 ${
                  i < lines.length - 1 ? "border-b border-[#F0F0F0]" : ""
                }`}
              >
                {/* Product info */}
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-[52px] h-[52px] lg:w-[70px] lg:h-[70px] shrink-0">
                    <img
                      src={productCard(l.product)}
                      alt={l.product.name}
                      onError={onImageError}
                      className="w-full h-full object-contain"
                    />
                  </div>
                  <p className="text-[14px] lg:text-[16px] font-semibold text-black leading-tight line-clamp-2 min-w-0">
                    {l.product.name}
                  </p>
                </div>

                {/* Price */}
                <span translate="no" className="text-right text-[13px] lg:text-[15px] text-[#6E6E73] whitespace-nowrap">
                  {formatPrice(l.product.price_aud)}
                </span>

                {/* Qty */}
                <span className="text-center text-[13px] lg:text-[15px] text-[#6E6E73] whitespace-nowrap">
                  × {l.quantity}
                </span>

                {/* Line total */}
                <span translate="no" className="text-right text-[14px] lg:text-[15px] font-bold text-black whitespace-nowrap">
                  {formatPrice(lineTotal(l))}
                </span>
              </li>
            );
          })}
        </ul>
      </div>

      {/* ── Estimated Total ── */}
      <div className="bg-white border border-[#E8E8E8] p-4 flex items-center justify-between">
        <div>
          <p className="font-bold text-black text-[15px]">Estimated Total</p>
          <p className="text-xs text-[#6E6E73] mt-0.5">Including products only</p>
        </div>
        <p translate="no" className="text-[26px] font-extrabold text-black leading-none">
          {formatPrice(total)}
          <span className="ml-1.5 text-[14px] font-bold text-[#6E6E73]">AUD</span>
        </p>
      </div>
      <div className="flex items-center justify-between px-4 py-2.5 bg-[#F0EEFF] border border-[#E4DEFF]">
        <p className="text-[13px] font-bold text-[#5B3DF5]">Pay with Crypto or Gift Card</p>
        <p translate="no" className="text-[14px] font-extrabold text-[#5B3DF5]">
          {formatPrice(cryptoTotal)}
          <span className="ml-1 text-[11px] font-bold">(save {CRYPTO_DISCOUNT_PERCENT}%)</span>
        </p>
      </div>
      <p translate="no" className="text-[12px] text-[#1F1F1F] mt-1 text-center lg:text-left">
        Minimum order: {formatPrice(MIN_ORDER_AUD)}
      </p>

      {/* ── Payment notice ── */}
      <div className="bg-[#F0EEFF] p-5 md:p-7 lg:p-8 space-y-5 md:space-y-6">
        {/* Header */}
        <div className="flex items-start gap-3 md:gap-4 lg:gap-5">
          <ShieldAlert className="h-6 w-6 md:h-8 md:w-8 lg:h-9 lg:w-9 text-[#5B3DF5] shrink-0 mt-0.5" />
          <div>
            <p className="font-extrabold text-[#5B3DF5] text-[17px] md:text-[20px] lg:text-[22px] leading-tight">
              Payment is required before delivery.
            </p>
            <p className="text-[13px] md:text-[15px] lg:text-[16px] text-[#6E6E73] mt-1.5 leading-snug">
              Your order will be processed after payment confirmation.
            </p>
          </div>
        </div>

        {/* ── Delivery Method selector ── */}
        <div className="space-y-2">
          <p className="text-[13px] md:text-[15px] font-extrabold text-[#0A0A0A]">Choose delivery method</p>

          {/* Option 1 — Local courier */}
          <button
            type="button"
            onClick={() => setDeliveryMethod("courier")}
            className={`w-full text-left rounded-xl px-4 py-3.5 md:px-5 md:py-4 flex items-center gap-3 border-2 transition-colors ${
              deliveryMethod === "courier"
                ? "bg-[#F0EEFF] border-[#5B3DF5]"
                : "bg-[#F9F7FF] border-[#E4DEFF]"
            }`}
          >
            <div className={`shrink-0 h-10 w-10 rounded-full flex items-center justify-center ${
              deliveryMethod === "courier" ? "bg-[#5B3DF5]" : "bg-[#EDE9FF]"
            }`}>
              <Zap
                className={`h-5 w-5 ${deliveryMethod === "courier" ? "text-white" : "text-[#5B3DF5]"}`}
                fill={deliveryMethod === "courier" ? "white" : "#5B3DF5"}
                strokeWidth={0}
              />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-[13px] md:text-[15px] font-bold text-[#0A0A0A]">🛵 Local Courier</p>
              <p className="text-[11px] md:text-[13px] text-[#6E6E73]">Usually 30 min–2hrs, depending on your location</p>
            </div>
            <div className={`shrink-0 h-5 w-5 rounded-full border-2 flex items-center justify-center transition-colors ${
              deliveryMethod === "courier" ? "border-[#5B3DF5] bg-white" : "border-[#C4B8F0] bg-white"
            }`}>
              {deliveryMethod === "courier" && (
                <div className="h-2.5 w-2.5 rounded-full bg-[#5B3DF5]" />
              )}
            </div>
          </button>

          {/* Option 2 — Australia Post */}
          <button
            type="button"
            onClick={() => setDeliveryMethod("australia_post")}
            className={`w-full text-left rounded-xl px-4 py-3.5 md:px-5 md:py-4 flex items-center gap-3 border-2 transition-colors ${
              deliveryMethod === "australia_post"
                ? "bg-[#F0EEFF] border-[#5B3DF5]"
                : "bg-[#F9F7FF] border-[#E4DEFF]"
            }`}
          >
            <div className={`shrink-0 h-10 w-10 rounded-full flex items-center justify-center ${
              deliveryMethod === "australia_post" ? "bg-[#5B3DF5]" : "bg-[#EDE9FF]"
            }`}>
              <Truck
                className={`h-5 w-5 ${deliveryMethod === "australia_post" ? "text-white" : "text-[#5B3DF5]"}`}
                strokeWidth={1.75}
              />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-[13px] md:text-[15px] font-bold text-[#0A0A0A]">📮 Australia Post</p>
              <p className="text-[11px] md:text-[13px] text-[#6E6E73]">1–3 business days, depending on your location</p>
            </div>
            <div className={`shrink-0 h-5 w-5 rounded-full border-2 flex items-center justify-center transition-colors ${
              deliveryMethod === "australia_post" ? "border-[#5B3DF5] bg-white" : "border-[#C4B8F0] bg-white"
            }`}>
              {deliveryMethod === "australia_post" && (
                <div className="h-2.5 w-2.5 rounded-full bg-[#5B3DF5]" />
              )}
            </div>
          </button>
        </div>

        {/* ── Delivery address + email (email obligatoire — Étape 1 ; l'adresse
              ne bloque jamais, règle 22/11) ── */}
        <div className="bg-[#F9F7FF] border border-[#E4DEFF] rounded-xl px-4 py-3.5 md:px-6 md:py-5 space-y-3">
          <div className="flex items-center gap-3">
            <div className="shrink-0 h-10 w-10 rounded-full bg-[#EDE9FF] flex items-center justify-center">
              <MapPin className="h-5 w-5 text-[#5B3DF5]" strokeWidth={1.75} />
            </div>
            <p className="text-[14px] md:text-[16px] font-extrabold text-[#0A0A0A]">
              Delivery details
            </p>
          </div>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="Your email (required)"
            className="w-full text-[13px] md:text-[14px] border border-[#E4DEFF] bg-white rounded-lg px-3 py-2 text-black placeholder:text-[#C4B8F0] focus:outline-none focus:border-[#7C3AED]"
          />
          <textarea
            value={deliveryAddress}
            onChange={(e) => setDeliveryAddress(e.target.value)}
            placeholder="Street, City, State, Postcode (recommended)"
            rows={2}
            className="w-full text-[13px] md:text-[14px] border border-[#E4DEFF] bg-white rounded-lg px-3 py-2 text-black placeholder:text-[#C4B8F0] focus:outline-none focus:border-[#7C3AED] resize-none"
          />
        </div>

        {/* Divider */}
        <div className="border-t border-[#DDD6FF]" />

        {/* ── Processed immediately ── */}
        <div className="flex items-start gap-3 md:gap-4">
          <div className="shrink-0 h-10 w-10 md:h-12 md:w-12 rounded-full bg-[#EDE9FF] flex items-center justify-center">
            <Zap className="h-5 w-5 md:h-6 md:w-6 text-[#5B3DF5]" fill="#5B3DF5" strokeWidth={0} />
          </div>
          <p className="text-[13px] md:text-[15px] text-[#2D2D2D] leading-snug mt-2">
            Your order will be <span className="font-bold text-[#5B3DF5]">processed immediately</span> after payment confirmation.
          </p>
        </div>

        {/* Methods */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 md:gap-6 lg:gap-8">
          <div className="flex items-center gap-1.5 md:gap-4">
            <div className="h-9 w-9 md:h-16 md:w-16 lg:h-[72px] lg:w-[72px] rounded-full bg-[#DDD6FF] flex items-center justify-center text-[#5B3DF5] shrink-0">
              <Wallet className="h-4 w-4 md:h-8 md:w-8 lg:h-9 lg:w-9" />
            </div>
            <div>
              <p className="text-[12px] md:text-[17px] lg:text-[19px] font-bold text-black">PayID</p>
              <p className="text-[10px] md:text-[13px] lg:text-[14px] text-[#6E6E73]">Accepted</p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 md:gap-4">
            <div className="h-9 w-9 md:h-16 md:w-16 lg:h-[72px] lg:w-[72px] rounded-full bg-[#DDD6FF] flex items-center justify-center text-[#5B3DF5] shrink-0">
              <Landmark className="h-4 w-4 md:h-8 md:w-8 lg:h-9 lg:w-9" />
            </div>
            <div>
              <p className="text-[12px] md:text-[17px] lg:text-[19px] font-bold text-black">Bank Transfer</p>
              <p className="text-[10px] md:text-[13px] lg:text-[14px] text-[#6E6E73]">Accepted</p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 md:gap-4">
            <div className="h-9 w-9 md:h-16 md:w-16 lg:h-[72px] lg:w-[72px] rounded-full bg-[#DDD6FF] flex items-center justify-center text-[#5B3DF5] shrink-0">
              <Bitcoin className="h-4 w-4 md:h-8 md:w-8 lg:h-9 lg:w-9" />
            </div>
            <div>
              <p className="text-[12px] md:text-[17px] lg:text-[19px] font-bold text-black">Crypto</p>
              <p className="text-[10px] md:text-[13px] lg:text-[14px] text-[#6E6E73]">Accepted</p>
            </div>
          </div>
          {/* Gift Card payment method */}
          <div className="flex items-center gap-1.5 md:gap-4">
            <div className="h-9 w-9 md:h-16 md:w-16 lg:h-[72px] lg:w-[72px] rounded-full bg-[#DDD6FF] flex items-center justify-center text-[#5B3DF5] shrink-0">
              <Gift className="h-4 w-4 md:h-8 md:w-8 lg:h-9 lg:w-9" />
            </div>
            <div>
              <p className="text-[12px] md:text-[17px] lg:text-[19px] font-bold text-black">Gift Card</p>
              <p className="text-[10px] md:text-[13px] lg:text-[14px] text-[#6E6E73]">Accepted</p>
            </div>
          </div>
        </div>
      </div>

      {/* ── Checkout CTA (Étape 1 : POST serveur → email + bot) ── */}
      {total >= MIN_ORDER_AUD ? (
        <button
          type="button"
          onClick={handlePlaceOrder}
          disabled={submitting}
          className="flex items-center justify-center gap-2 w-full bg-black text-white py-4 text-[15px] font-semibold hover:bg-[#1a1a1a] transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
        >
          <Send className="h-4 w-4" />
          {submitting ? "Placing your order…" : "Proceed to Checkout"}
        </button>
      ) : (
        <div className="w-full">
          <button
            disabled
            className="flex items-center justify-center gap-2 w-full bg-[#E5E5E5] text-[#9E9E9E] py-4 text-[15px] font-semibold cursor-not-allowed"
          >
            <Send className="h-4 w-4" />
            Proceed to Checkout
          </button>
          <p className="text-center text-[13px] text-[#E53E3E] mt-2 font-bold">
            Minimum order not reached. Add <span translate="no">A${(MIN_ORDER_AUD - total).toFixed(2)}</span> more to place your order.
          </p>
        </div>
      )}

      <div className="flex items-center justify-center gap-1.5 text-xs text-[#9E9E9E]">
        <Lock className="h-3 w-3" />
        Your order is confirmed by email. Reply to it any time — a real person reads every reply.
      </div>
    </div>
  );
}
