import { num, type Row } from "./db";
import { dateTime, money } from "./format";
import { hiName, lineQty, translator, type Key } from "./i18n";

const hi = translator("hi");
const en = translator("en");
/** Bilingual label, Hindi first: "कुल / Total" (same as the printed bill). */
const bi = (k: Key) => `${hi(k)} / ${en(k)}`;
const LINE = "--------------------------------";

/**
 * WhatsApp text of a bill, laid out like the printed bill without the shop header and footer:
 * bill details, one line per item (Hindi name / English name · quantity · amount), totals.
 * Uses WhatsApp *bold*.
 */
export function billText(b: Row, items: Row[], s: Record<string, string>) {
  const due = num(b.total) - num(b.paid);
  const credit = due > 0 && b.status !== "cancelled";
  const out: (string | false | null | undefined)[] = [
    // Bill details
    `*${bi("billNo")} ${b.bill_no}*`,
    dateTime(b.created_at),
    b.status === "cancelled" && `*** ${bi("st_cancelled")} ***`,
    b.cust_name && `${bi("customer")}: *${b.cust_name}*${b.cust_phone ? ` ${b.cust_phone}` : ""}`,
    b.cust_address && `${bi("address")}: ${b.cust_address}`,
    b.notes,
    LINE,
    // One line per item, like a row of the printed bill: item · quantity · amount
    ...items.map((i) => `*${hiName(i)}* / ${i.name} · ${lineQty(i.qty, i.unit, i.pack_count, "hi")} / ${lineQty(i.qty, i.unit, i.pack_count, "en")} · *${money(i.amount)}*`),
    LINE,
    // Totals
    num(b.discount) > 0 && `${bi("subtotal")}: ${money(b.subtotal)}`,
    num(b.discount) > 0 && `${bi("discount")}: −${money(b.discount)}`,
    `*${bi("total")}: ${money(b.total)}*`,
    `${bi("paid")} (${hi(b.payment_mode as Key)} / ${en(b.payment_mode as Key)}): ${money(b.paid)}`,
    credit && `*${bi("due")}: ${money(due)}*`,
  ];
  return out.filter((l): l is string => typeof l === "string" && l.trim() !== "").join("\n");
}
