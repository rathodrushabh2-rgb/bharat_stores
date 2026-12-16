"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { createBill, getLastRates, type BillInput, type LastRates, type Pack } from "@/app/actions/bills";
import { quickAddProduct } from "@/app/actions/products";
import { toHindi } from "@/lib/hindi";
import { money, qty as fmtQty } from "@/lib/format";
import { lineQty, pname, qtyUnit, SMALL_UNIT, translator, unitLabel, UNITS, type Lang } from "@/lib/i18n";
import { Icon } from "./Icon";
import { lineAmount, qtyForAmount, rateKey, smallQtyExtra, type SmallQtyRule } from "@/lib/pricing";

type Product = {
  id: number;
  name: string;
  name_hi: string | null;
  unit: string;
  price: number;
  stock: number;
  /** Loose goods can also be sold as a tin or packet, with its own price and size (in the product's unit). */
  tin_price: number | null;
  tin_size: number | null;
  pkt_price: number | null;
  pkt_size: number | null;
};
type Customer = { id: number; name: string; phone: string | null; address: string | null; area: string | null; due: number };
/**
 * qty is always in the product's own unit (kg, litre, pcs…); `small` only changes how it is typed (g, ml).
 * price is the base rate (the small-quantity extra is added on top).
 * byAmount: quantity is entered as money (typed) and the weight is worked out.
 * override: amount typed by hand for this line; the weight stays as it is.
 */
type Line = {
  /** This line's own id: the same product can be on the bill more than once. */
  uid: number;
  productId: number;
  qty: number;
  price: number;
  small: boolean;
  byAmount: boolean;
  typed: number | null;
  override: number | null;
  /** Sold as tins/packets: qty counts them and price is per tin/packet. */
  pack: Pack | null;
  /** How many packs of this quantity ("1 kg × 10"); 1 by default, loose items only. */
  count: number;
};

let lastUid = 0;
const newUid = () => ++lastUid;

/** List price for the way the item is sold (null: no tin/packet price set yet). */
function listFor(p: Product, pack: Pack | null): number | null {
  if (pack === "tin") return p.tin_price;
  if (pack === "packet") return p.pkt_price;
  return p.price;
}
const packSize = (p: Product, pack: Pack | null) => (pack === "tin" ? p.tin_size : pack === "packet" ? p.pkt_size : null);

const round2 = (n: number) => Math.round(n * 100) / 100;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

function matches(text: string, q: string) {
  return text.toLowerCase().includes(q);
}

export function BillForm({
  products,
  frequent,
  customers,
  isOwner,
  canEditRate,
  rule,
  lang,
  initialCustomerId,
  wa,
  repeat,
}: {
  products: Product[];
  /** Product ids sold most often, for the quick-add chips. */
  frequent: number[];
  customers: Customer[];
  isOwner: boolean;
  canEditRate: boolean;
  rule: SmallQtyRule;
  lang: Lang;
  initialCustomerId?: number | null;
  wa?: { id: number; body: string; from_name: string | null; from_phone: string | null } | null;
  /** "Repeat order": an old bill's items to start from (at today's rates), oldest first. */
  repeat?: {
    billNo: number;
    delivery: "home" | "pickup";
    items: { productId: number; qty: number; pack: Pack | null; count: number }[];
    skipped: string[];
  } | null;
}) {
  const t = translator(lang);
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState("");

  // Products added from this screen join the list without a page reload.
  const [productList, setProductList] = useState(products);
  const productById = useMemo(() => new Map(productList.map((p) => [p.id, p])), [productList]);

  // Customer
  const [customerId, setCustomerId] = useState<number | null>(initialCustomerId ?? null);
  const [custQ, setCustQ] = useState("");
  const [showNew, setShowNew] = useState(!!wa && !initialCustomerId);
  const [nc, setNc] = useState({ name: wa?.from_name ?? "", phone: wa?.from_phone ?? "", address: "" });
  const customer = customers.find((c) => c.id === customerId) ?? null;
  const custResults = useMemo(() => {
    const q = custQ.trim().toLowerCase();
    if (!q) return [];
    return customers.filter((c) => matches(`${c.name} ${c.phone ?? ""} ${c.area ?? ""}`, q)).slice(0, 6);
  }, [custQ, customers]);

  // This customer's previous rates
  const [lastRates, setLastRates] = useState<LastRates>({});
  const [oldOn, setOldOn] = useState(false);
  useEffect(() => {
    setLastRates({});
    if (!customerId) return;
    let live = true;
    getLastRates(customerId).then((r) => live && setLastRates(r));
    return () => {
      live = false;
    };
  }, [customerId]);
  const hasLastRates = Object.keys(lastRates).length > 0;

  /** Rate for a product sold a given way: this customer's last rate (when old rates are on), else the list rate. */
  const rateFor = (p: Product, useOld: boolean, pack: Pack | null = null, fallback = 0) => {
    const last = lastRates[rateKey(p.id, pack ?? p.unit)];
    return useOld && last ? last.price : (listFor(p, pack) ?? fallback);
  };

  /** New base rate for a line; a "weigh by ₹" line keeps its money and re-works the weight. */
  const withPrice = (l: Line, price: number): Line => {
    const p = productById.get(l.productId)!;
    const qty = !l.pack && l.byAmount && l.typed ? qtyForAmount(l.typed, price, p.unit, rule) : l.qty;
    return { ...l, price, qty, override: null };
  };

  function setOldRates(on: boolean) {
    setOldOn(on);
    setLines((ls) => ls.map((l) => withPrice(l, rateFor(productById.get(l.productId)!, on, l.pack, l.price))));
  }

  function changeCustomer(id: number | null) {
    if (oldOn) {
      setOldOn(false);
      setLines((ls) => ls.map((l) => withPrice(l, listFor(productById.get(l.productId)!, l.pack) ?? l.price)));
    }
    setCustomerId(id);
  }

  // Items. One item at a time is open for editing; the rest are folded into one-line rows.
  const [lines, setLines] = useState<Line[]>(() =>
    (repeat?.items ?? [])
      .filter((i) => productById.has(i.productId))
      .map((i, n): Line => {
        const p = productById.get(i.productId)!;
        const pack = i.pack && SMALL_UNIT[p.unit] ? i.pack : null;
        const small = !pack && !!SMALL_UNIT[p.unit] && i.qty > 0 && i.qty < 1;
        // Fixed negative ids (not newUid) so the server and the phone render the same ids.
        return { uid: -(n + 1), productId: p.id, qty: i.qty, price: listFor(p, pack) ?? 0, small, byAmount: false, typed: null, override: null, pack, count: pack ? 1 : i.count };
      })
      .reverse(), // newest on top, like items added by hand
  );
  const [editing, setEditing] = useState<number | null>(null);
  const [prodQ, setProdQ] = useState("");
  const prodResults = useMemo(() => {
    const q = prodQ.trim().toLowerCase();
    if (!q) return [];
    return productList.filter((p) => matches(`${p.name} ${p.name_hi ?? ""}`, q)).slice(0, 8);
  }, [prodQ, productList]);

  // New product from the bill screen: just name, unit and rate.
  const [np, setNp] = useState<{ name: string; name_hi: string; hiAuto: boolean; unit: string; price: string } | null>(null);
  const [npError, setNpError] = useState("");
  const [npPending, startNp] = useTransition();
  const exactMatch = productList.some((p) => p.name.toLowerCase() === prodQ.trim().toLowerCase());
  function openNewProduct() {
    const name = prodQ.trim();
    setNp({ name, name_hi: toHindi(name), hiAuto: true, unit: "kg", price: "" });
    setNpError("");
  }
  function saveNewProduct() {
    if (!np) return;
    setNpError("");
    startNp(async () => {
      const res = await quickAddProduct({ name: np.name, name_hi: np.name_hi, unit: np.unit, price: Number(np.price) });
      if ("error" in res) return setNpError(res.error);
      const p = res.product;
      setProductList((list) => (list.some((x) => x.id === p.id) ? list : [...list, p]));
      setNp(null);
      // productById is rebuilt on the next render, so add the line with the product we already have.
      const uid = newUid();
      setLines((ls) => [
        { uid, productId: p.id, qty: 1, price: p.price, small: false, byAmount: false, typed: null, override: null, pack: null, count: 1 },
        ...ls,
      ]);
      setProdQ("");
      if (res.existed) setNpError(t("productExists"));
      openItem(uid);
    });
  }

  /** Newest item goes to the top. An item already in the bill gets a separate new line (e.g. 1 kg and 500 g of sugar). */
  function addProduct(p: Product) {
    const uid = newUid();
    setLines((ls) => [
      { uid, productId: p.id, qty: 1, price: rateFor(p, oldOn), small: false, byAmount: false, typed: null, override: null, pack: null, count: 1 },
      ...ls,
    ]);
    setProdQ("");
    setNpError("");
    openItem(uid);
  }

  /** Opens an item for quantity/unit/rate, with the cursor in its quantity box. */
  function openItem(uid: number) {
    setEditing(uid);
    requestAnimationFrame(() => {
      const card = document.querySelector<HTMLElement>(`[data-line="${uid}"]`);
      card?.scrollIntoView({ behavior: "smooth", block: "start" });
      card?.querySelector<HTMLInputElement>("input[aria-label=quantity], input[aria-label='amount in rupees']")?.focus({ preventScroll: true });
    });
  }
  /** "Add": folds the open item and goes back to the product search for the next one. */
  function finishItem() {
    setEditing(null);
    backToSearch();
  }
  /** The keypad's Done / Go / Enter key adds the open item. */
  function enterAdds(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      e.currentTarget.blur();
      finishItem();
    }
  }

  // After an item is added, bring the product search back into view, ready for the next item.
  const searchSection = useRef<HTMLElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  function backToSearch() {
    requestAnimationFrame(() => {
      searchSection.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      searchInput.current?.focus({ preventScroll: true });
    });
  }
  // The new-product form scrolls into view when it opens.
  const npCard = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (np) npCard.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [np !== null]); // eslint-disable-line react-hooks/exhaustive-deps
  const updateLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  /** Typed quantity: leaves "weigh by ₹" and drops any manual amount. */
  const setQty = (i: number, qty: number) => updateLine(i, { qty, typed: null, override: null });
  const setPrice = (i: number, price: number) => setLines((ls) => ls.map((l, j) => (j === i ? withPrice(l, price) : l)));
  const setTyped = (i: number, money: number) =>
    setLines((ls) =>
      ls.map((l, j) => {
        if (j !== i) return l;
        const p = productById.get(l.productId)!;
        return { ...l, typed: money || null, qty: qtyForAmount(money, l.price, p.unit, rule), override: null };
      }),
    );

  /** Kg / g / ₹ on a line: back to the product's own unit (from a tin/packet the rate and qty reset). */
  function chooseLoose(i: number, how: "big" | "small" | "money") {
    setLines((ls) =>
      ls.map((l, j) => {
        if (j !== i) return l;
        const p = productById.get(l.productId)!;
        const base = l.pack ? { pack: null, qty: 1, price: rateFor(p, oldOn), override: null } : {};
        if (how === "money") {
          const next = { ...l, ...base, byAmount: true, small: false };
          return { ...next, typed: l.pack ? null : (l.typed ?? (calc(l).amount || null)) };
        }
        return { ...l, ...base, byAmount: false, typed: null, small: how === "small" };
      }),
    );
  }
  /** Tin / packet on a line: counted in pieces at the tin/packet rate. */
  function choosePack(i: number, pack: Pack) {
    setLines((ls) =>
      ls.map((l, j) => {
        if (j !== i || l.pack === pack) return l;
        const p = productById.get(l.productId)!;
        return { ...l, pack, qty: 1, count: 1, price: rateFor(p, oldOn, pack, 0), small: false, byAmount: false, typed: null, override: null };
      }),
    );
  }

  /** Effective rate (with small-quantity extra) and amount of a line. */
  const calc = (l: Line) => {
    const p = productById.get(l.productId)!;
    const extra = l.pack ? 0 : smallQtyExtra(p.unit, l.qty || 0, rule);
    const rate = round2(l.price + extra);
    const packs = l.pack ? 1 : l.count || 1;
    const auto = round2(lineAmount(l.qty || 0, rate, l.byAmount ? l.typed : null) * packs);
    return { extra, rate, auto, amount: l.override ?? auto };
  };
  const removeLine = (i: number) => {
    if (lines[i]?.uid === editing) setEditing(null);
    setLines((ls) => ls.filter((_, j) => j !== i));
  };

  // Totals & payment
  const [discount, setDiscount] = useState(0);
  const [mode, setMode] = useState<BillInput["paymentMode"]>("cash");
  const [paid, setPaid] = useState(0);
  const [delivery, setDelivery] = useState<BillInput["delivery"]>(repeat?.delivery ?? "home");
  const [notes, setNotes] = useState("");
  const subtotal = round2(lines.reduce((s, l) => s + calc(l).amount, 0));
  const total = round2(subtotal - (canEditRate ? discount : 0));
  const hasCustomer = !!customerId || (showNew && nc.name.trim() !== "");

  function save() {
    setError("");
    if (!lines.length) return setError(t("noItems"));
    if ((mode === "credit" || mode === "partial") && !hasCustomer) return setError(t("creditNeedsCustomer"));
    const noRate = lines.find((l) => l.pack && !(l.price > 0));
    if (noRate) return setError(`${t("errPrice")}: ${pname(productById.get(noRate.productId)!, lang)}`);
    start(async () => {
      const res = await createBill({
        customerId,
        newCustomer: !customerId && showNew ? nc : null,
        // The screen shows the newest item first; the bill keeps the order items were added.
        items: [...lines].reverse().map((l) => ({
          productId: l.productId,
          qty: round3(l.qty),
          price: l.price,
          amount: l.override ?? (l.byAmount ? l.typed : null),
          amountOverride: l.override !== null,
          pack: l.pack,
          count: l.pack ? 1 : l.count || 1,
        })),
        discount,
        paymentMode: mode,
        paid,
        delivery,
        notes,
        waMessageId: wa?.id ?? null,
      });
      if ("error" in res) setError(res.error);
      else router.push(`/bills/${res.id}?created=1`);
    });
  }

  const openLine = lines.find((l) => l.uid === editing) ?? null;
  // Height of the on-screen keyboard (0 when closed), so the bottom bar can sit just above it.
  const keyboard = useKeyboardInset();
  // Chips stay even when the item is already on the bill: tapping one again adds another line.
  const quick = frequent.map((id) => productById.get(id)).filter((p): p is Product => !!p).slice(0, 8);
  const seg = (on: boolean) => `seg-btn ${on ? "seg-dark" : ""}`;

  return (
    <div className="space-y-4 pb-44">
      {repeat && (
        <div className="card border-[1.5px] border-blue-600 bg-blue-50" data-testid="repeat-banner">
          <div className="flex items-center gap-2 font-semibold text-blue-700">
            <Icon name="repeat" size={18} /> {t("repeatingBill")} {t("billNo")} {repeat.billNo}
          </div>
          <p className="mt-1 text-sm">{t("repeatHint")}</p>
          {repeat.skipped.length > 0 && (
            <p className="mt-1 text-sm font-semibold text-red-700">
              {t("repeatSkipped")}: {repeat.skipped.join(", ")}
            </p>
          )}
        </div>
      )}
      {wa && (
        <div className="card border-[1.5px] border-green-600 bg-green-50">
          <div className="flex items-center gap-2 text-sm font-semibold text-green-700">
            <Icon name="chat" size={18} /> {t("fromWhatsApp")} · {wa.from_name} {wa.from_phone}
          </div>
          <p className="mt-1 whitespace-pre-wrap">{wa.body}</p>
        </div>
      )}

      {/* Customer */}
      <section className="card space-y-3">
        {customer ? (
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-brand-100 text-lg font-bold text-brand-700">{customer.name.trim().charAt(0)}</span>
              <div className="min-w-0">
                <div className="truncate text-[17px] font-semibold">{customer.name}</div>
                <div className="truncate text-sm text-muted">
                  {[customer.phone, customer.area].filter(Boolean).join(" · ")}
                  {customer.due > 0 && (
                    <span className="font-semibold text-red-600">
                      {" "}
                      · {money(customer.due)} {t("due")}
                    </span>
                  )}
                </div>
              </div>
            </div>
            <button className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-ground text-muted" onClick={() => changeCustomer(null)} aria-label={t("cancel")}>
              <Icon name="x" size={18} />
            </button>
          </div>
        ) : showNew ? (
          <div className="space-y-2">
            <div className="h2">{t("newCustomer")}</div>
            <input className="input" placeholder={t("name")} value={nc.name} onChange={(e) => setNc({ ...nc, name: e.target.value })} />
            <input className="input" placeholder={t("phone")} type="tel" inputMode="tel" value={nc.phone} onChange={(e) => setNc({ ...nc, phone: e.target.value })} />
            <input className="input" placeholder={t("address")} value={nc.address} onChange={(e) => setNc({ ...nc, address: e.target.value })} />
            <button className="text-sm font-semibold text-brand-600" onClick={() => setShowNew(false)}>
              {t("cancel")}
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            <label className="input flex items-center gap-2">
              <Icon name="users" size={20} className="shrink-0 text-muted" />
              <input
                className="w-full bg-transparent outline-none"
                placeholder={`${t("searchCustomers")} (${t("walkIn")})`}
                value={custQ}
                onChange={(e) => setCustQ(e.target.value)}
              />
            </label>
            {custResults.map((c) => (
              <button
                key={c.id}
                className="flex min-h-[48px] w-full items-center justify-between rounded-2xl bg-ground px-3 text-left"
                onClick={() => {
                  changeCustomer(c.id);
                  setCustQ("");
                }}
              >
                <span>
                  <b>{c.name}</b> <span className="muted">{c.phone}</span>
                </span>
                {c.due > 0 && <span className="text-sm font-semibold text-red-600">{money(c.due)}</span>}
              </button>
            ))}
            <button className="btn-secondary btn-sm" onClick={() => setShowNew(true)}>
              <Icon name="plus" size={18} /> {t("newCustomer")}
            </button>
          </div>
        )}
        {customer && hasLastRates && (
          <button
            className={`btn w-full ${oldOn ? "bg-purple-50 text-purple-700 ring-[1.5px] ring-inset ring-purple-600" : "bg-purple-600 text-white"}`}
            onClick={() => setOldRates(!oldOn)}
          >
            <Icon name={oldOn ? "check" : "undo"} size={18} />
            {oldOn ? `${t("oldRatesOn")} · ${t("masterRates")}` : t("oldRates")}
          </button>
        )}
      </section>

      {/* Search + quick add */}
      <section ref={searchSection} className="scroll-mt-20 space-y-2.5">
        <label className="input flex items-center gap-2">
          <Icon name="search" size={20} className="shrink-0 text-muted" />
          <input
            ref={searchInput}
            className="w-full bg-transparent outline-none"
            placeholder={t("searchProducts")}
            value={prodQ}
            onChange={(e) => setProdQ(e.target.value)}
          />
        </label>
        {prodResults.length > 0 && (
          <div className="card divide-y divide-ground p-1.5">
            {prodResults.map((p) => (
              <button key={p.id} className="flex min-h-[52px] w-full items-center justify-between rounded-2xl px-2.5 text-left active:bg-brand-50" onClick={() => addProduct(p)}>
                <span>
                  <b>{pname(p, lang)}</b>
                  <span className="block text-[13px] text-muted">{lang === "hi" ? p.name : p.name_hi}</span>
                </span>
                <span className="text-right text-sm">
                  {money(rateFor(p, oldOn))}/{unitLabel(p.unit, lang)}
                  <span className={`block text-[13px] ${p.stock <= 0 ? "text-red-600" : "text-muted"}`}>
                    {t("stockLeft")}: {fmtQty(p.stock)}
                  </span>
                </span>
              </button>
            ))}
          </div>
        )}
        {canEditRate && prodQ.trim() && !exactMatch && !np && (
          <button className="btn-secondary btn-sm w-full border-dashed" onClick={openNewProduct}>
            <Icon name="plus" size={18} /> {t("addNewProduct")}: “{prodQ.trim()}”
          </button>
        )}
        {np && (
          <div ref={npCard} className="card space-y-3 ring-[1.5px] ring-inset ring-brand-500">
            <div className="flex items-center justify-between">
              <span className="h2">{t("newProduct")}</span>
              <button className="flex h-10 w-10 items-center justify-center rounded-xl text-muted" onClick={() => setNp(null)} aria-label={t("cancel")}>
                <Icon name="x" size={18} />
              </button>
            </div>
            <div>
              <label className="label">{t("name")} (English)</label>
              <input
                className="input"
                value={np.name}
                onChange={(e) => setNp({ ...np, name: e.target.value, name_hi: np.hiAuto ? toHindi(e.target.value) : np.name_hi })}
                aria-label="new product name"
              />
            </div>
            <div>
              <label className="label">{t("nameHi")}</label>
              <input className="input" value={np.name_hi} onChange={(e) => setNp({ ...np, name_hi: e.target.value, hiAuto: false })} aria-label="new product hindi name" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="label">
                  {t("rate")} (₹/{unitLabel(np.unit, lang)})
                </label>
                <input
                  className="input text-lg font-semibold"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="0.01"
                  value={np.price}
                  onChange={(e) => setNp({ ...np, price: e.target.value })}
                  aria-label="new product rate"
                />
              </div>
              <div>
                <label className="label">{t("unit")}</label>
                <select className="input" value={np.unit} onChange={(e) => setNp({ ...np, unit: e.target.value })} aria-label="new product unit">
                  {Object.entries(UNITS).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v[lang]}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="grid grid-cols-[1fr_2fr] gap-2">
              <button className="btn-secondary" onClick={() => setNp(null)}>
                {t("cancel")}
              </button>
              <button className="btn-primary" disabled={npPending || !np.name.trim() || !(Number(np.price) > 0)} onClick={saveNewProduct}>
                <Icon name="plus" size={20} /> {npPending ? t("saving") : t("addToBill")}
              </button>
            </div>
          </div>
        )}
        {npError && <p className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-800">{npError}</p>}
        {!prodQ && quick.length > 0 && (
          <>
            <div className="px-1 text-sm font-medium text-muted">{t("quickAdd")}</div>
            <div className="flex flex-wrap gap-2">
              {quick.map((p) => (
                <button key={p.id} className="chip" onClick={() => addProduct(p)}>
                  + {pname(p, lang)}
                </button>
              ))}
            </div>
          </>
        )}
      </section>

      {/* Lines */}
      {lines.length === 0 ? (
        <p className="card muted text-center">{t("noItems")}</p>
      ) : (
        <section className="space-y-2.5">
          {lines.map((l, i) => {
            const p = productById.get(l.productId)!;
            const smallUnit = SMALL_UNIT[p.unit];
            const unit = l.pack ?? p.unit;
            const factor = l.small ? 1000 : 1;
            const shown = round3(l.qty * factor);
            const step = l.small ? 50 : 1;
            const last = lastRates[rateKey(p.id, unit)];
            const list = listFor(p, l.pack);
            const changed = list !== null && l.price !== list;
            const needsRate = !!l.pack && list === null;
            const size = packSize(p, l.pack);
            const { extra, rate, auto, amount } = calc(l);
            const overridden = l.override !== null;
            if (l.uid !== editing) {
              // Folded row: tap to open again.
              return (
                <div
                  key={l.uid}
                  data-line={l.uid}
                  className={`card flex items-center gap-2 py-3 ${changed || overridden ? "ring-[1.5px] ring-inset ring-purple-300" : ""} ${needsRate ? "ring-[1.5px] ring-inset ring-amber-500" : ""}`}
                >
                  <button className="flex min-w-0 flex-1 items-center justify-between gap-3 text-left" onClick={() => setEditing(l.uid)} aria-label={`${t("edit")} ${pname(p, lang)}`}>
                    <span className="min-w-0">
                      <span className="block truncate font-semibold">{pname(p, lang)}</span>
                      <span className="block text-[13px] text-muted">
                        {lineQty(l.qty, unit, l.pack ? 1 : l.count, lang)} × {money(l.price)}/{unitLabel(unit, lang)}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <span className="amount text-lg">{money(amount)}</span>
                      <Icon name="edit" size={18} className="text-muted" />
                    </span>
                  </button>
                  <button className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-muted" onClick={() => removeLine(i)} aria-label={t("cancel")}>
                    <Icon name="x" size={18} />
                  </button>
                </div>
              );
            }
            return (
              <div
                key={l.uid}
                data-line={l.uid}
                className={`card scroll-mt-20 space-y-3 ring-2 ring-inset ring-brand-500 ${changed || overridden ? "ring-purple-400" : ""}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-lg font-semibold leading-tight">{pname(p, lang)}</div>
                    <div className="text-[13px] text-muted">
                      {lang === "hi" ? p.name : p.name_hi} · {money(l.price)}/{unitLabel(unit, lang)}
                      {l.pack && size ? ` · 1 ${unitLabel(l.pack, lang)} = ${qtyUnit(size, p.unit, lang)}` : ""}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <span className="amount text-[22px]">{money(amount)}</span>
                    <button className="flex h-10 w-10 items-center justify-center rounded-xl text-muted" onClick={() => removeLine(i)} aria-label={t("cancel")}>
                      <Icon name="x" size={18} />
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {smallUnit ? (
                    // kg | g | ₹ | tin | packet — how this item is sold on this bill.
                    <div className="seg w-full grid-cols-5">
                      <button className={seg(!l.pack && !l.byAmount && !l.small)} onClick={() => chooseLoose(i, "big")}>
                        {unitLabel(p.unit, lang)}
                      </button>
                      <button className={seg(!l.pack && !l.byAmount && l.small)} onClick={() => chooseLoose(i, "small")}>
                        {unitLabel(smallUnit, lang)}
                      </button>
                      <button className={seg(!l.pack && l.byAmount)} onClick={() => chooseLoose(i, "money")}>
                        ₹
                      </button>
                      {(["tin", "packet"] as const).map((pk) => (
                        <button
                          key={pk}
                          className={`${seg(l.pack === pk)} disabled:opacity-40`}
                          disabled={!canEditRate && listFor(p, pk) === null}
                          onClick={() => choosePack(i, pk)}
                        >
                          {unitLabel(pk, lang)}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <span className="rounded-xl bg-ground px-3 py-2 text-sm">{unitLabel(p.unit, lang)}</span>
                  )}
                  {!l.pack && l.byAmount ? (
                    <label className="input flex min-w-[120px] flex-1 items-center gap-1 text-lg font-semibold">
                      ₹
                      <input
                        className="w-full bg-transparent outline-none"
                        type="number"
                        inputMode="decimal"
                        min="0"
                        placeholder={t("amount")}
                        value={l.typed ?? ""}
                        onChange={(e) => setTyped(i, Number(e.target.value))}
                        aria-label="amount in rupees"
                        enterKeyHint="done"
                        onKeyDown={enterAdds}
                      />
                    </label>
                  ) : (
                    <div className="flex min-w-[150px] flex-1 items-center gap-1.5">
                      <button className="btn-secondary w-11 shrink-0 px-0 text-xl" onClick={() => setQty(i, Math.max(0, round3((shown - step) / factor)))} aria-label="−">
                        −
                      </button>
                      <input
                        className="input min-w-0 flex-1 px-1 text-center text-lg font-semibold"
                        type="number"
                        inputMode="decimal"
                        step={l.small ? 1 : 0.001}
                        min="0"
                        value={Number.isFinite(shown) ? shown : ""}
                        onChange={(e) => setQty(i, round3(Number(e.target.value) / factor))}
                        aria-label="quantity"
                        enterKeyHint="done"
                        onKeyDown={enterAdds}
                      />
                      <button className="btn-secondary w-11 shrink-0 px-0 text-xl" onClick={() => setQty(i, round3((shown + step) / factor))} aria-label="+">
                        +
                      </button>
                    </div>
                  )}
                </div>

                {smallUnit && !l.pack && (
                  // "1 kg × 10 packets": how many packs of this quantity
                  <div className="flex items-center gap-2">
                    <span className="flex-1 text-sm text-muted">{t("packCount")}</span>
                    <button
                      className="btn-secondary w-11 shrink-0 px-0 text-xl"
                      onClick={() => updateLine(i, { count: Math.max(1, (l.count || 1) - 1), override: null })}
                      aria-label="packs −"
                    >
                      −
                    </button>
                    <input
                      className="input w-20 px-1 text-center text-lg font-semibold"
                      type="number"
                      inputMode="numeric"
                      min="1"
                      step="1"
                      value={l.count || ""}
                      placeholder="1"
                      onFocus={(e) => e.currentTarget.select()}
                      onChange={(e) => updateLine(i, { count: Math.max(0, Math.floor(Number(e.target.value) || 0)), override: null })}
                      onBlur={() => { if (!l.count) updateLine(i, { count: 1 }); }}
                      aria-label="packs"
                      enterKeyHint="done"
                      onKeyDown={enterAdds}
                    />
                    <button className="btn-secondary w-11 shrink-0 px-0 text-xl" onClick={() => updateLine(i, { count: (l.count || 1) + 1, override: null })} aria-label="packs +">
                      +
                    </button>
                  </div>
                )}
                {!l.pack && l.byAmount && l.qty > 0 && (
                  <div className="rounded-xl bg-green-50 px-3 py-2 text-[15px] font-semibold text-green-700">= {qtyUnit(l.qty, p.unit, lang)}</div>
                )}
                {extra > 0 && (
                  <div className="rounded-xl bg-amber-50 px-3 py-2 text-sm font-medium text-amber-800">
                    {t("smallQtyExtra")}: +{money(extra)}/{unitLabel(p.unit, lang)} → {money(rate)}/{unitLabel(p.unit, lang)}
                  </div>
                )}

                {needsRate && canEditRate && (
                  <div className="rounded-xl bg-amber-50 px-3 py-2 text-sm font-medium text-amber-800">{t("packRateHint")}</div>
                )}
                {canEditRate && (
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="text-muted">
                      {t("rate")}/{unitLabel(unit, lang)}
                    </span>
                    <input
                      className={`input min-h-[40px] w-20 px-2 text-right ${changed ? "border-purple-600 font-bold text-purple-700" : ""} ${needsRate ? "border-amber-600 ring-4 ring-amber-100" : ""}`}
                      type="number"
                      inputMode="decimal"
                      step="0.01"
                      min="0"
                      value={needsRate && !l.price ? "" : l.price}
                      onChange={(e) => setPrice(i, Number(e.target.value))}
                      aria-label="rate"
                        enterKeyHint="done"
                        onKeyDown={enterAdds}
                    />
                    <span className="ml-auto text-muted">{t("amount")} ₹</span>
                    <input
                      className={`input min-h-[40px] w-24 px-2 text-right font-bold ${overridden ? "border-purple-600 text-purple-700" : ""}`}
                      type="number"
                      inputMode="decimal"
                      step="0.01"
                      min="0"
                      value={amount}
                      onChange={(e) => updateLine(i, { override: e.target.value === "" ? 0 : Number(e.target.value) })}
                      aria-label="line amount"
                        enterKeyHint="done"
                        onKeyDown={enterAdds}
                    />
                  </div>
                )}
                {(changed || overridden || (last && last.price !== l.price)) && (
                  <div className="flex flex-wrap gap-2 text-[13px]">
                    {overridden && (
                      <button className="rounded-full bg-purple-50 px-3 py-1 font-semibold text-purple-700" onClick={() => updateLine(i, { override: null })}>
                        {t("amountChanged")} · {money(auto)}
                      </button>
                    )}
                    {changed && (
                      <button className="rounded-full bg-purple-50 px-3 py-1 font-semibold text-purple-700" onClick={() => setPrice(i, list!)}>
                        {t("listRate")}: {money(list!)}
                      </button>
                    )}
                    {last && last.price !== l.price && (
                      <button className="rounded-full bg-purple-50 px-3 py-1 font-semibold text-purple-700" onClick={() => setPrice(i, last.price)}>
                        {t("lastRate")}: {money(last.price)} · {t("billLabel")} #{last.bill_no}
                      </button>
                    )}
                  </div>
                )}
                <button className="btn-green w-full" onClick={finishItem}>
                  <Icon name="check" size={20} /> {t("addItem")}
                </button>
              </div>
            );
          })}
        </section>
      )}

      {/* Payment & delivery */}
      <section className="card space-y-4">
        <div className="space-y-2">
          <div className="font-semibold">{t("payment")}</div>
          <div className="grid grid-cols-4 gap-2">
            {(["cash", "upi", "credit", "partial"] as const).map((m) => (
              <button key={m} className={`btn btn-sm min-h-[48px] px-1 leading-tight ${mode === m ? "bg-brand-600 text-white" : "bg-white ring-1 ring-inset ring-line"}`} onClick={() => setMode(m)}>
                {t(m)}
              </button>
            ))}
          </div>
          {mode === "partial" && (
            <input className="input" type="number" inputMode="decimal" min="0" placeholder={t("paidNow")} value={paid || ""} onChange={(e) => setPaid(Number(e.target.value))} />
          )}
          {(mode === "credit" || mode === "partial") && (
            <p className="rounded-xl bg-red-50 px-3 py-2 text-sm font-semibold text-red-700">
              {t("due")}: {money(mode === "credit" ? total : Math.max(0, total - paid))}
            </p>
          )}
        </div>
        <div className="space-y-2">
          <div className="font-semibold">{t("delivery")}</div>
          <div className="grid grid-cols-2 gap-2">
            {(["pickup", "home"] as const).map((d) => (
              <button key={d} className={`btn btn-sm min-h-[48px] ${delivery === d ? "bg-ink text-white" : "bg-white ring-1 ring-inset ring-line"}`} onClick={() => setDelivery(d)}>
                <Icon name={d === "home" ? "truck" : "store"} size={18} />
                {d === "home" ? t("home_delivery") : t("pickup")}
              </button>
            ))}
          </div>
        </div>
        {canEditRate && (
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">{t("discount")}</span>
            <input className="input w-28 text-right" type="number" inputMode="decimal" min="0" value={discount || ""} onChange={(e) => setDiscount(Number(e.target.value))} placeholder="0" />
          </div>
        )}
        <input className="input" placeholder={t("notes")} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </section>

      {/* Bottom bar (above the tabs): "Add" while an item is open, otherwise the total and "Save bill".
          Hidden while the new-product form is open; that form has its own buttons. */}
      <div
        className={`fixed inset-x-0 z-30 ${keyboard ? "" : "bottom-[calc(76px+env(safe-area-inset-bottom))]"} ${np ? "hidden" : ""}`}
        style={keyboard ? { bottom: keyboard } : undefined}
        data-testid="bottom-bar"
      >
        <div className="mx-auto max-w-2xl rounded-t-3xl bg-white px-4 pb-3 pt-3 shadow-[0_-6px_20px_rgba(28,34,48,0.08)]">
          {error && <p className="mb-2 rounded-xl bg-red-600 p-2 text-center text-sm font-semibold text-white">{error}</p>}
          {openLine ? (
            <div className="flex items-center gap-3">
              <div className="min-w-0">
                <div className="truncate text-[13px] text-muted">{pname(productById.get(openLine.productId)!, lang)}</div>
                <div className="amount text-[28px] font-extrabold leading-none">{money(calc(openLine).amount)}</div>
              </div>
              <button className="btn-green min-h-[56px] flex-1 rounded-[18px] font-display text-lg" onClick={finishItem}>
                <Icon name="check" size={22} /> {t("addItem")}
              </button>
            </div>
          ) : (
          <div className="flex items-center gap-3">
            <div>
              <div className="text-[13px] text-muted">
                {lines.length} {t("itemsCount")} · {t("total")}
                {canEditRate && discount > 0 ? ` (−${money(discount)})` : ""}
              </div>
              <div className="amount text-[28px] font-extrabold leading-none">{money(total)}</div>
            </div>
            <button className="btn-primary min-h-[56px] flex-1 rounded-[18px] font-display text-lg" disabled={pending} onClick={save}>
              {pending ? t("saving") : t("saveBill")}
            </button>
          </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Height of the on-screen keyboard in px (0 when closed). Phones shrink the visible area when the
 * keyboard opens but keep fixed elements at the bottom of the page, behind the keyboard.
 */
function useKeyboardInset() {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      const hidden = window.innerHeight - vv.height - vv.offsetTop;
      setInset(hidden > 120 ? Math.round(hidden) : 0); // ignore small changes like the address bar
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, []);
  return inset;
}
