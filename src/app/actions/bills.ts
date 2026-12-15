"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { requireOwner, requireUser } from "@/lib/auth";
import { auditQuery, getSettings, num, round2, round3, sql } from "@/lib/db";
import { hiName, SMALL_UNIT } from "@/lib/i18n";
import { getT } from "@/lib/lang";
import { lineAmount, rateKey, ruleFromSettings, smallQtyExtra } from "@/lib/pricing";
import { notify } from "@/lib/push";

export type BillInput = {
  customerId: number | null;
  newCustomer?: { name: string; phone?: string; address?: string } | null;
  /**
   * price is the base rate; the server adds the small-quantity extra.
   * amount: money typed for "weigh by ₹" lines, or a manual amount when amountOverride is set.
   */
  /** count: how many packs of this quantity ("1 kg × 10"), 1 by default. */
  items: { productId: number; qty: number; price: number; amount?: number | null; amountOverride?: boolean; pack?: Pack | null; count?: number }[];
  discount: number;
  paymentMode: "cash" | "upi" | "credit" | "partial";
  paid: number;
  delivery: "pickup" | "home";
  notes?: string;
  waMessageId?: number | null;
};

export type Pack = "tin" | "packet";
/** Last rate per product and selling unit, keyed "productId:unit" (e.g. "12:kg", "12:tin"). */
export type LastRates = Record<string, { price: number; bill_no: number; date: string }>;

async function lastRatesFor(customerId: number): Promise<LastRates> {
  // For each product: the rate on the most recent (not cancelled) bill of this customer that has it.
  const rows = await sql`
    SELECT DISTINCT ON (bi.product_id, bi.unit) bi.product_id, bi.unit, bi.price - bi.small_qty_extra AS price, b.bill_no, b.created_at
    FROM bill_items bi JOIN bills b ON b.id = bi.bill_id
    WHERE b.customer_id = ${customerId} AND b.status <> 'cancelled' AND bi.product_id IS NOT NULL
    ORDER BY bi.product_id, bi.unit, b.created_at DESC, b.id DESC`;
  return Object.fromEntries(rows.map((r) => [rateKey(r.product_id, r.unit), { price: num(r.price), bill_no: r.bill_no, date: String(r.created_at) }]));
}

/** Rates this customer paid last time, per product (used by "Apply old rates"). */
export async function getLastRates(customerId: number): Promise<LastRates> {
  await requireUser();
  if (!Number.isInteger(customerId)) return {};
  return lastRatesFor(customerId);
}

const LAST_BILL = sql.unsafe("currval(pg_get_serial_sequence('bills', 'id'))");

/**
 * Creates a bill and, in one DB transaction: its items, stock reduction, stock moves,
 * customer khata entries, and the audit record.
 */
export async function createBill(input: BillInput): Promise<{ error: string } | { id: number }> {
  const me = await requireUser();
  const isOwner = me.role === "owner";
  const { t } = await getT();
  const settings = await getSettings();
  const canEditRate = isOwner || settings.staff_can_edit_rate === "1";
  const rule = ruleFromSettings(settings);

  const lines = input.items.filter((i) => i.qty > 0);
  if (!lines.length) return { error: t("errNoItems") };
  if (!["cash", "upi", "credit", "partial"].includes(input.paymentMode)) return { error: t("errPayment") };

  const products = await sql`SELECT id, name, name_hi, unit, price, tin_price, tin_size, pkt_price, pkt_size
                             FROM products WHERE id = ANY(${lines.map((l) => l.productId)})`;
  const byId = new Map(products.map((p) => [p.id, p]));
  // Without rate-edit rights, a rate may only be the list price or this customer's previous rate.
  const lastRates = !canEditRate && input.customerId ? await lastRatesFor(input.customerId) : {};
  const items = [];
  const newPackRates: { id: number; col: "tin_price" | "pkt_price"; price: number; name: string }[] = [];
  for (const l of lines) {
    const p = byId.get(l.productId);
    if (!p) return { error: t("errProduct") };
    const qty = round3(Number(l.qty));
    if (!(qty > 0)) return { error: `${t("errWrongQty")} ${p.name}` };
    const wanted = Number.isFinite(l.price) && l.price >= 0 ? round2(l.price) : null;
    const pack = l.pack === "tin" || l.pack === "packet" ? (SMALL_UNIT[p.unit] ? l.pack : null) : null;

    let unit: string, listPrice: number, base: number, extra: number, baseQty: number;
    if (pack) {
      // Tin / packet: priced per piece; stock goes down by its size in kg/litre when the size is known.
      const col = pack === "tin" ? "tin_price" : "pkt_price";
      const size = num(pack === "tin" ? p.tin_size : p.pkt_size);
      const packList = p[col] === null ? null : num(p[col]);
      if (packList === null) {
        // First time sold this way: the rate typed on the bill becomes the list rate.
        if (!canEditRate) return { error: `${t("errNoPackRate")}: ${p.name}` };
        if (!(wanted && wanted > 0)) return { error: `${t("errPrice")}: ${p.name}` };
        // The same item can be on the bill more than once; the first line sets the rate.
        if (!newPackRates.some((r) => r.id === p.id && r.col === col)) newPackRates.push({ id: p.id, col, price: wanted, name: p.name });
      }
      unit = pack;
      listPrice = packList ?? wanted!;
      base = wanted !== null && (canEditRate || wanted === lastRates[rateKey(p.id, pack)]?.price) ? wanted : listPrice;
      extra = 0;
      baseQty = size > 0 ? round3(qty * size) : 0;
    } else {
      unit = p.unit;
      listPrice = num(p.price);
      base = wanted !== null && (canEditRate || wanted === lastRates[rateKey(p.id, p.unit)]?.price) ? wanted : listPrice;
      extra = smallQtyExtra(p.unit, qty, rule);
      baseQty = qty;
    }
    const price = round2(base + extra);
    // Number of packs (loose items only); amount and stock are per pack × count.
    const count = !pack && Number.isInteger(Number(l.count)) && Number(l.count) > 1 ? Math.min(Number(l.count), 9999) : 1;
    const overridden = canEditRate && !!l.amountOverride && Number.isFinite(l.amount) && (l.amount as number) >= 0;
    const amount = overridden ? round2(l.amount as number) : round2(lineAmount(qty, price, l.amount) * count);
    items.push({
      product_id: p.id,
      name: p.name,
      name_hi: hiName(p),
      unit,
      qty,
      pack_count: count,
      base_qty: round3(baseQty * count),
      price,
      list_price: listPrice,
      small_qty_extra: extra,
      amount,
      overridden,
    });
  }

  const subtotal = round2(items.reduce((s, i) => s + i.amount, 0));
  const discount = canEditRate ? round2(Math.min(Math.max(Number(input.discount) || 0, 0), subtotal)) : 0;
  const total = round2(subtotal - discount);
  let paid: number;
  switch (input.paymentMode) {
    case "cash":
    case "upi":
      paid = total;
      break;
    case "credit":
      paid = 0;
      break;
    case "partial":
      paid = round2(Number(input.paid) || 0);
      if (paid <= 0 || paid >= total) return { error: t("errPartial") };
  }

  // Customer: existing, new, or walk-in.
  let customerId = input.customerId;
  if (!customerId && input.newCustomer?.name?.trim()) {
    const nc = input.newCustomer;
    const phone = nc.phone?.replace(/[^\d+]/g, "") || null;
    const existing = phone ? await sql`SELECT id FROM customers WHERE phone = ${phone}` : [];
    if (existing.length) customerId = existing[0].id;
    else {
      const [row] = await sql`INSERT INTO customers (name, phone, address) VALUES (${nc.name.trim()}, ${phone}, ${nc.address?.trim() || null}) RETURNING id`;
      customerId = row.id;
      await auditQuery(me.id, "customer_create", "customer", row.id, { name: nc.name, phone });
    }
  }
  if (!customerId && (input.paymentMode === "credit" || input.paymentMode === "partial")) {
    return { error: t("creditNeedsCustomer") };
  }
  const [cust] = customerId ? await sql`SELECT id, name, phone, address FROM customers WHERE id = ${customerId}` : [null];
  if (customerId && !cust) return { error: t("errCustomer") };

  const itemsJson = JSON.stringify(items);
  const source = input.waMessageId ? "whatsapp" : "shop";
  const delivery = input.delivery === "home" ? "home" : "pickup";
  const notes = input.notes?.trim() || null;

  const results = await sql.transaction([
    sql`INSERT INTO bills (customer_id, cust_name, cust_phone, cust_address, delivery, subtotal, discount, total, paid, payment_mode, source, notes, created_by)
        VALUES (${customerId}, ${cust?.name ?? null}, ${cust?.phone ?? null}, ${cust?.address ?? null}, ${delivery}, ${subtotal}, ${discount}, ${total},
                ${paid}, ${input.paymentMode}, ${source}, ${notes}, ${me.id})
        RETURNING id, bill_no`,
    sql`INSERT INTO bill_items (bill_id, product_id, name, name_hi, unit, qty, pack_count, base_qty, price, list_price, small_qty_extra, amount)
        SELECT ${LAST_BILL}, x.product_id, x.name, x.name_hi, x.unit, x.qty, x.pack_count, x.base_qty, x.price, x.list_price, x.small_qty_extra, x.amount
        FROM jsonb_to_recordset(${itemsJson}::jsonb)
          AS x(product_id int, name text, name_hi text, unit text, qty numeric, pack_count int, base_qty numeric, price numeric, list_price numeric,
               small_qty_extra numeric, amount numeric)`,
    // Stock moves in the product's own unit (kg/litre/...); tins and packets count by their size.
    sql`UPDATE products p SET stock = p.stock - x.qty, updated_at = now()
        FROM (SELECT product_id, sum(base_qty) AS qty FROM jsonb_to_recordset(${itemsJson}::jsonb) AS y(product_id int, base_qty numeric) GROUP BY product_id) x
        WHERE p.id = x.product_id`,
    sql`INSERT INTO stock_moves (product_id, qty, reason, bill_id, created_by)
        SELECT x.product_id, -x.base_qty, 'sale', ${LAST_BILL}, ${me.id}
        FROM jsonb_to_recordset(${itemsJson}::jsonb) AS x(product_id int, base_qty numeric)
        WHERE x.base_qty <> 0`,
    ...newPackRates.flatMap((r) => [
      r.col === "tin_price"
        ? sql`UPDATE products SET tin_price = ${r.price}, updated_at = now() WHERE id = ${r.id} AND tin_price IS NULL`
        : sql`UPDATE products SET pkt_price = ${r.price}, updated_at = now() WHERE id = ${r.id} AND pkt_price IS NULL`,
      auditQuery(me.id, "pack_price_set", "product", r.id, { name: r.name, [r.col === "tin_price" ? "tin" : "packet"]: r.price, from_bill: true }),
    ]),
    ...(customerId
      ? [
          sql`INSERT INTO ledger (customer_id, kind, amount, bill_id, created_by) VALUES (${customerId}, 'bill', ${total}, ${LAST_BILL}, ${me.id})`,
          ...(paid > 0
            ? [
                sql`INSERT INTO ledger (customer_id, kind, amount, bill_id, mode, created_by)
                    VALUES (${customerId}, 'payment', ${-paid}, ${LAST_BILL}, ${input.paymentMode === "upi" ? "upi" : "cash"}, ${me.id})`,
              ]
            : []),
        ]
      : []),
    ...(input.waMessageId ? [sql`UPDATE wa_messages SET status = 'done', bill_id = ${LAST_BILL} WHERE id = ${input.waMessageId}`] : []),
    sql`INSERT INTO audit_log (user_id, action, entity, entity_id, details)
        VALUES (${me.id}, 'bill_create', 'bill', ${LAST_BILL}, ${JSON.stringify({
          total,
          paid,
          mode: input.paymentMode,
          items: items.length,
          customerId,
          rate_changes: items
            .filter((i) => round2(i.price - i.small_qty_extra) !== i.list_price)
            .map((i) => ({ name: i.name, list: i.list_price, billed: round2(i.price - i.small_qty_extra) })),
          amount_overrides: items
            .filter((i) => i.overridden)
            .map((i) => ({ name: i.name, qty: i.qty, calculated: round2(i.qty * i.price * i.pack_count), billed: i.amount })),
        })}::jsonb)`,
  ]);

  revalidatePath("/bills");
  revalidatePath("/");
  const bill = (results[0] as any[])[0];
  // Tell the shop phones right away; runs after the response so saving is never slowed down.
  after(() =>
    notify(
      {
        title: `नया ऑर्डर #${bill.bill_no} / New order`,
        body: `${cust?.name ?? "नकद ग्राहक / Walk-in"} · ₹${total} · ${items.length} सामान / items${delivery === "home" ? " · घर पहुँचाना / Home delivery" : ""}`,
        url: `/bills/${bill.id}`,
        tag: `bill-${bill.id}`,
      },
      { except: me.id },
    ).catch((e) => console.error("push failed", e)),
  );
  return { id: bill.id };
}

const NEXT: Record<string, string> = { packed: "new", delivered: "packed" };

export async function setBillStatus(id: number, status: "packed" | "delivered") {
  const me = await requireUser();
  if (!NEXT[status]) return;
  // Allow skipping straight from new to delivered.
  const allowed = status === "delivered" ? ["new", "packed"] : ["new"];
  await sql.transaction([
    sql`UPDATE bills SET status = ${status},
          delivered_by = CASE WHEN ${status} = 'delivered' THEN ${me.id}::int ELSE delivered_by END,
          delivered_at = CASE WHEN ${status} = 'delivered' THEN now() ELSE delivered_at END
        WHERE id = ${id} AND status = ANY(${allowed})`,
    auditQuery(me.id, `bill_${status}`, "bill", id),
  ]);
  revalidatePath(`/bills/${id}`);
  revalidatePath("/bills");
}

/** Owner only: cancels a bill, returns stock, and reverses the unpaid part in the khata. */
export async function cancelBill(id: number, reason: string) {
  const me = await requireOwner();
  const [b] = await sql`SELECT * FROM bills WHERE id = ${id}`;
  if (!b || b.status === "cancelled") return;
  const unpaid = round2(num(b.total) - num(b.paid));
  await sql.transaction([
    // Divides by zero (aborting the whole transaction) if another cancel already won.
    sql`WITH u AS (UPDATE bills SET status = 'cancelled', notes = concat_ws(' | ', notes, ${"Cancelled: " + (reason || "-")}::text)
                   WHERE id = ${id} AND status <> 'cancelled' RETURNING id)
        SELECT 1 / count(*) FROM u`,
    sql`UPDATE products p SET stock = p.stock + x.qty, updated_at = now()
        FROM (SELECT product_id, sum(coalesce(base_qty, qty)) AS qty FROM bill_items WHERE bill_id = ${id} AND product_id IS NOT NULL GROUP BY product_id) x
        WHERE p.id = x.product_id`,
    sql`INSERT INTO stock_moves (product_id, qty, reason, bill_id, created_by)
        SELECT product_id, coalesce(base_qty, qty), 'cancel', ${id}, ${me.id} FROM bill_items
        WHERE bill_id = ${id} AND product_id IS NOT NULL AND coalesce(base_qty, qty) <> 0`,
    ...(b.customer_id && unpaid !== 0
      ? [
          sql`INSERT INTO ledger (customer_id, kind, amount, bill_id, note, created_by)
              VALUES (${b.customer_id}, 'adjust', ${-unpaid}, ${id}, ${`Bill #${b.bill_no} cancelled / रद्द`}, ${me.id})`,
        ]
      : []),
    auditQuery(me.id, "bill_cancel", "bill", id, { bill_no: b.bill_no, total: num(b.total), paid: num(b.paid), reason }),
  ]);
  revalidatePath(`/bills/${id}`);
  revalidatePath("/bills");
}
