import { num, type Row } from "./db";
import { dateTime, money } from "./format";
import { hiName, qtyUnit, translator, type Key } from "./i18n";

const hi = translator("hi");
const en = translator("en");
/** Bilingual label, Hindi first: "कुल / Total" (same as the printed bill). */
const bi = (k: Key) => `${hi(k)} / ${en(k)}`;
const LINE = "--------------------------------";

/**
 * WhatsApp text of a bill, laid out like the printed bill: shop header, bill details,
 * items (Hindi name, English name, quantity in both languages, amount), totals, footer.
 * Uses WhatsApp *bold*.
 */
export function billText(b: Row, items: Row[], s: Record<string, string>) {
  const due = num(b.total) - num(b.paid);
  const credit = due > 0 && b.status !== "cancelled";
  const out: (string | false | null | undefined)[] = [
    // Shop
    `*${s.shop_name_hi || s.shop_name}*`,
    s.shop_name_hi && s.shop_name && `*${s.shop_name}*`,
    s.shop_address,
    s.shop_phone,
    s.gstin && `GSTIN: ${s.gstin}`,
    LINE,
    // Bill details
    `*${bi("billNo")} ${b.bill_no}*`,
    dateTime(b.created_at),
    b.status === "cancelled" && `*** ${bi("st_cancelled")} ***`,
    b.cust_name && `${bi("customer")}: *${b.cust_name}*${b.cust_phone ? ` ${b.cust_phone}` : ""}`,
    b.cust_address && `${bi("address")}: ${b.cust_address}`,
    b.delivery === "home" ? bi("home_delivery") : bi("pickup"),
    b.notes,
    LINE,
    // Items
    `${bi("item")} · ${bi("qty")} · ${bi("amount")}`,
    LINE,
    ...items.flatMap((i, n) => [
      n > 0 && "· · · · · · · · · · · · · · · ·",
      `*${hiName(i)}*`,
      i.name,
      `${qtyUnit(i.qty, i.unit, "hi")} / ${qtyUnit(i.qty, i.unit, "en")} → *${money(i.amount)}*`,
    ]),
    LINE,
    // Totals
    num(b.discount) > 0 && `${bi("subtotal")}: ${money(b.subtotal)}`,
    num(b.discount) > 0 && `${bi("discount")}: −${money(b.discount)}`,
    `*${bi("total")}: ${money(b.total)}*`,
    `${bi("paid")} (${hi(b.payment_mode as Key)} / ${en(b.payment_mode as Key)}): ${money(b.paid)}`,
    credit && `*${bi("due")}: ${money(due)}*`,
    LINE,
    // Footer
    s.bill_footer,
    "Thank you! Visit again.",
  ];
  return out.filter((l): l is string => typeof l === "string" && l.trim() !== "").join("\n");
}
