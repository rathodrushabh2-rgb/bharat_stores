"use server";

import { getT } from "@/lib/lang";
import type { Key } from "@/lib/i18n";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { ActionResult } from "@/components/ActionForm";
import { requireOwner, requireUser } from "@/lib/auth";
import { auditQuery, getSettings, num, round2, round3, sql } from "@/lib/db";
import { toHindi } from "@/lib/hindi";
import { UNITS } from "@/lib/i18n";
import { formNum, formStr } from "@/lib/validate";

/** A positive number from the form, rounded; empty or 0 means "not set". */
function positive(v: FormDataEntryValue | null, round: (n: number) => number): number | null {
  const n = formNum(v);
  return n !== null && n > 0 ? round(n) : null;
}

function readProduct(fd: FormData, t: (k: Key) => string) {
  const name = formStr(fd.get("name"));
  const unit = String(fd.get("unit") ?? "kg");
  const price = formNum(fd.get("price"));
  if (!name) return { error: t("errNameRequired") } as const;
  if (!UNITS[unit]) return { error: t("errUnit") } as const;
  if (price === null || price < 0) return { error: t("errPrice") } as const;
  const cost = formNum(fd.get("cost_price"));
  return {
    data: {
      name,
      name_hi: formStr(fd.get("name_hi")) ?? toHindi(name),
      category: formStr(fd.get("category")),
      unit,
      price: round2(price),
      cost_price: cost === null ? null : round2(cost),
      low_stock_at: round3(formNum(fd.get("low_stock_at")) ?? 0),
      // Optional tin / packet selling (empty = not sold that way)
      tin_price: positive(fd.get("tin_price"), round2),
      tin_size: positive(fd.get("tin_size"), round3),
      pkt_price: positive(fd.get("pkt_price"), round2),
      pkt_size: positive(fd.get("pkt_size"), round3),
    },
  } as const;
}

export async function createProduct(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const me = await requireOwner();
  const { t } = await getT();
  const r = readProduct(fd, t);
  if ("error" in r) return { error: r.error };
  const p = r.data;
  const opening = round3(formNum(fd.get("stock")) ?? 0);
  const [row] = await sql`INSERT INTO products (name, name_hi, category, unit, price, cost_price, stock, low_stock_at, tin_price, tin_size, pkt_price, pkt_size)
    VALUES (${p.name}, ${p.name_hi}, ${p.category}, ${p.unit}, ${p.price}, ${p.cost_price}, ${opening}, ${p.low_stock_at},
            ${p.tin_price}, ${p.tin_size}, ${p.pkt_price}, ${p.pkt_size}) RETURNING id`;
  await sql.transaction([
    sql`INSERT INTO price_history (product_id, old_price, new_price, changed_by) VALUES (${row.id}, NULL, ${p.price}, ${me.id})`,
    ...(opening ? [sql`INSERT INTO stock_moves (product_id, qty, reason, created_by) VALUES (${row.id}, ${opening}, 'opening', ${me.id})`] : []),
    auditQuery(me.id, "product_create", "product", row.id, { ...p, stock: opening }),
  ]);
  revalidatePath("/products");
  redirect(fd.get("again") ? "/products/new?added=1" : `/products/${row.id}`);
}

export async function updateProduct(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const me = await requireOwner();
  const id = Number(fd.get("id"));
  const { t } = await getT();
  const r = readProduct(fd, t);
  if ("error" in r) return { error: r.error };
  const p = r.data;
  const active = fd.get("active") === "on";
  const [old] = await sql`SELECT * FROM products WHERE id = ${id}`;
  if (!old) return { error: t("errNotFound") };
  await sql.transaction([
    sql`UPDATE products SET name = ${p.name}, name_hi = ${p.name_hi}, category = ${p.category}, unit = ${p.unit}, price = ${p.price},
        cost_price = ${p.cost_price}, low_stock_at = ${p.low_stock_at}, active = ${active},
        tin_price = ${p.tin_price}, tin_size = ${p.tin_size}, pkt_price = ${p.pkt_price}, pkt_size = ${p.pkt_size}, updated_at = now() WHERE id = ${id}`,
    ...(num(old.price) !== p.price
      ? [sql`INSERT INTO price_history (product_id, old_price, new_price, changed_by) VALUES (${id}, ${old.price}, ${p.price}, ${me.id})`]
      : []),
    auditQuery(me.id, "product_update", "product", id, { before: { name: old.name, price: num(old.price), active: old.active }, after: { ...p, active } }),
  ]);
  revalidatePath("/products");
  revalidatePath(`/products/${id}`);
  return { ok: `✓ ${t("saved")}` };
}

/** Bulk price update from the price list page; fields are named price_<id>. */
export async function updatePrices(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const me = await requireOwner();
  const { t } = await getT();
  // Fields: price_<id> (main price), tin_<id> and pkt_<id> (tin / packet prices).
  const wanted = { price: new Map<number, number>(), tin: new Map<number, number>(), pkt: new Map<number, number>() };
  for (const [k, v] of fd.entries()) {
    const m = k.match(/^(price|tin|pkt)_(\d+)$/);
    if (!m) continue;
    const n = formNum(v);
    if (n === null || n < 0 || (m[1] !== "price" && n === 0)) continue;
    wanted[m[1] as keyof typeof wanted].set(Number(m[2]), round2(n));
  }
  const ids = [...new Set([...wanted.price.keys(), ...wanted.tin.keys(), ...wanted.pkt.keys()])];
  if (!ids.length) return { ok: t("noChanges") };
  const current = await sql`SELECT id, name, price, tin_price, pkt_price FROM products WHERE id = ANY(${ids})`;
  const queries = [];
  let count = 0;
  for (const c of current) {
    const np = wanted.price.get(c.id);
    if (np !== undefined && np !== num(c.price)) {
      count++;
      queries.push(
        sql`UPDATE products SET price = ${np}, updated_at = now() WHERE id = ${c.id}`,
        sql`INSERT INTO price_history (product_id, old_price, new_price, changed_by) VALUES (${c.id}, ${c.price}, ${np}, ${me.id})`,
        auditQuery(me.id, "price_change", "product", c.id, { name: c.name, from: num(c.price), to: np }),
      );
    }
    const nt = wanted.tin.get(c.id);
    if (nt !== undefined && c.tin_price !== null && nt !== num(c.tin_price)) {
      count++;
      queries.push(
        sql`UPDATE products SET tin_price = ${nt}, updated_at = now() WHERE id = ${c.id}`,
        auditQuery(me.id, "price_change", "product", c.id, { name: c.name, unit: "tin", from: num(c.tin_price), to: nt }),
      );
    }
    const nk = wanted.pkt.get(c.id);
    if (nk !== undefined && c.pkt_price !== null && nk !== num(c.pkt_price)) {
      count++;
      queries.push(
        sql`UPDATE products SET pkt_price = ${nk}, updated_at = now() WHERE id = ${c.id}`,
        auditQuery(me.id, "price_change", "product", c.id, { name: c.name, unit: "packet", from: num(c.pkt_price), to: nk }),
      );
    }
  }
  if (!count) return { ok: t("noChanges") };
  await sql.transaction(queries);
  revalidatePath("/products");
  return { ok: `✓ ${count} ${t("pricesUpdated")}` };
}

export async function stockIn(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const me = await requireUser();
  const { t } = await getT();
  const id = Number(fd.get("id"));
  const q = formNum(fd.get("qty"));
  if (q === null || q <= 0) return { error: t("errQty") };
  const qty = round3(q);
  const cost = formNum(fd.get("cost_price"));
  const note = formStr(fd.get("note"));
  await sql.transaction([
    sql`UPDATE products SET stock = stock + ${qty}, updated_at = now() WHERE id = ${id}`,
    ...(cost !== null && me.role === "owner" ? [sql`UPDATE products SET cost_price = ${round2(cost)} WHERE id = ${id}`] : []),
    sql`INSERT INTO stock_moves (product_id, qty, reason, note, created_by) VALUES (${id}, ${qty}, 'purchase', ${note}, ${me.id})`,
    auditQuery(me.id, "stock_in", "product", id, { qty, cost, note }),
  ]);
  revalidatePath(`/products/${id}`);
  return { ok: `✓ +${qty}` };
}

export async function adjustStock(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const me = await requireOwner();
  const { t } = await getT();
  const id = Number(fd.get("id"));
  const counted = formNum(fd.get("counted"));
  if (counted === null) return { error: t("errCounted") };
  const [p] = await sql`SELECT stock FROM products WHERE id = ${id}`;
  const diff = round3(counted - num(p.stock));
  if (diff === 0) return { ok: t("noChanges") };
  const note = formStr(fd.get("note"));
  await sql.transaction([
    sql`UPDATE products SET stock = stock + ${diff}, updated_at = now() WHERE id = ${id}`,
    sql`INSERT INTO stock_moves (product_id, qty, reason, note, created_by) VALUES (${id}, ${diff}, 'adjust', ${note}, ${me.id})`,
    auditQuery(me.id, "stock_adjust", "product", id, { from: num(p.stock), to: counted, note }),
  ]);
  revalidatePath(`/products/${id}`);
  return { ok: `✓ ${diff > 0 ? "+" : ""}${diff}` };
}

/** Fills the Hindi name of every product that has none. */
export async function fillMissingHindi(): Promise<ActionResult> {
  const me = await requireOwner();
  const rows = await sql`SELECT id, name FROM products WHERE name_hi IS NULL OR btrim(name_hi) = ''`;
  if (!rows.length) return { ok: "✓ 0" };
  const data = JSON.stringify(rows.map((r) => ({ id: r.id, name_hi: toHindi(r.name) })));
  await sql.transaction([
    sql`UPDATE products p SET name_hi = x.name_hi FROM jsonb_to_recordset(${data}::jsonb) AS x(id int, name_hi text) WHERE p.id = x.id`,
    auditQuery(me.id, "products_fill_hindi", "product", null, { count: rows.length }),
  ]);
  revalidatePath("/products");
  return { ok: `✓ ${rows.length}` };
}

export type QuickProduct = {
  id: number;
  name: string;
  name_hi: string | null;
  unit: string;
  price: number;
  stock: number;
  tin_price: number | null;
  tin_size: number | null;
  pkt_price: number | null;
  pkt_size: number | null;
};
const nn = (v: unknown) => (v === null || v === undefined ? null : num(v));

/**
 * Adds a product from the bill screen with just name, unit and rate (no stock details).
 * A product with the same English name is reused instead of creating a duplicate.
 */
export async function quickAddProduct(input: { name: string; name_hi?: string; unit: string; price: number }): Promise<{ error: string } | { product: QuickProduct; existed: boolean }> {
  const me = await requireUser();
  const { t } = await getT();
  const settings = await getSettings();
  if (me.role !== "owner" && settings.staff_can_edit_rate !== "1") return { error: t("errNoRight") };
  const name = String(input.name ?? "").trim().replace(/\s+/g, " ");
  const unit = UNITS[input.unit] ? input.unit : "kg";
  const price = Number(input.price);
  if (!name) return { error: t("errNameRequired") };
  if (!Number.isFinite(price) || price <= 0) return { error: t("errPrice") };

  const [existing] = await sql`SELECT id, name, name_hi, unit, price, stock, active, tin_price, tin_size, pkt_price, pkt_size
                               FROM products WHERE lower(name) = lower(${name}) ORDER BY active DESC, id LIMIT 1`;
  if (existing) {
    if (!existing.active) await sql`UPDATE products SET active = true, updated_at = now() WHERE id = ${existing.id}`;
    return {
      existed: true,
      product: {
        id: existing.id,
        name: existing.name,
        name_hi: existing.name_hi,
        unit: existing.unit,
        price: num(existing.price),
        stock: num(existing.stock),
        tin_price: nn(existing.tin_price),
        tin_size: nn(existing.tin_size),
        pkt_price: nn(existing.pkt_price),
        pkt_size: nn(existing.pkt_size),
      },
    };
  }
  const nameHi = String(input.name_hi ?? "").trim() || toHindi(name);
  const rate = round2(price);
  const [row] = await sql`INSERT INTO products (name, name_hi, unit, price) VALUES (${name}, ${nameHi}, ${unit}, ${rate}) RETURNING id`;
  await sql.transaction([
    sql`INSERT INTO price_history (product_id, old_price, new_price, changed_by) VALUES (${row.id}, NULL, ${rate}, ${me.id})`,
    auditQuery(me.id, "product_create", "product", row.id, { name, name_hi: nameHi, unit, price: rate, from_bill: true }),
  ]);
  revalidatePath("/products");
  return {
    existed: false,
    product: { id: row.id, name, name_hi: nameHi, unit, price: rate, stock: 0, tin_price: null, tin_size: null, pkt_price: null, pkt_size: null },
  };
}
