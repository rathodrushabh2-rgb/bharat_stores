"use server";

import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { auditQuery, num, round2, round3, sql } from "@/lib/db";
import { toHindi } from "@/lib/hindi";
import type { Key } from "@/lib/i18n";
import { getT } from "@/lib/lang";

/** One spreadsheet row after header mapping. Empty cells are null and mean "leave as is". */
export type RateRow = {
  id: number | null;
  name: string | null;
  name_hi: string | null;
  unit: string | null;
  price: number | null;
  cost_price: number | null;
  category: string | null;
  tin_price?: number | null;
  tin_size?: number | null;
  pkt_price?: number | null;
  pkt_size?: number | null;
};

type Product = {
  id: number;
  name: string;
  name_hi: string | null;
  unit: string;
  price: number;
  cost_price: number | null;
  category: string | null;
  tin_price: number | null;
  tin_size: number | null;
  pkt_price: number | null;
  pkt_size: number | null;
};
const PACK_FIELDS = ["tin_price", "tin_size", "pkt_price", "pkt_size"] as const;
const nn = (v: unknown) => (v === null || v === undefined ? null : num(v));
/** Optional pack value from a cell: empty keeps the old value; 0 clears it. */
function packValue(v: number | null | undefined, old: number | null, round: (n: number) => number): number | null {
  if (v === null || v === undefined || !Number.isFinite(v) || v < 0) return old; // blank or unreadable: keep
  return v > 0 ? round(v) : null;
}
type Change = { field: string; from: string | number | null; to: string | number | null };

export type UploadPlan = {
  updates: { id: number; name: string; changes: Change[] }[];
  creates: (Omit<Product, "id">)[];
  errors: { row: number; message: string }[];
  unchanged: number;
};

const UNIT_ALIASES: Record<string, string> = {
  kg: "kg", kgs: "kg", kilo: "kg", kilogram: "kg", "किलो": "kg",
  g: "g", gm: "g", gms: "g", gram: "g", grams: "g", "ग्राम": "g",
  l: "litre", ltr: "litre", litre: "litre", liter: "litre", lt: "litre", "लीटर": "litre",
  ml: "ml", "मि.ली.": "ml",
  pcs: "pcs", pc: "pcs", piece: "pcs", pieces: "pcs", nos: "pcs", no: "pcs", nag: "pcs", "नग": "pcs",
  packet: "packet", pkt: "packet", packets: "packet", "पैकेट": "packet",
  dozen: "dozen", dz: "dozen", "दर्जन": "dozen",
  box: "box", "डिब्बा": "box", bag: "bag", "बोरी": "bag", bottle: "bottle", btl: "bottle", "बोतल": "bottle",
};

function normUnit(u: string | null): string | null | undefined {
  if (!u) return null;
  return UNIT_ALIASES[u.trim().toLowerCase()]; // undefined = unknown unit
}

async function makePlan(rows: RateRow[], createNew: boolean, t: (k: Key) => string): Promise<{ plan: UploadPlan; final: Product[] }> {
  const existing = (await sql`SELECT id, name, name_hi, unit, price, cost_price, category, tin_price, tin_size, pkt_price, pkt_size FROM products`).map(
    (p): Product => ({
      id: p.id,
      name: p.name,
      name_hi: p.name_hi,
      unit: p.unit,
      price: num(p.price),
      cost_price: nn(p.cost_price),
      category: p.category,
      tin_price: nn(p.tin_price),
      tin_size: nn(p.tin_size),
      pkt_price: nn(p.pkt_price),
      pkt_size: nn(p.pkt_size),
    }),
  );
  const byId = new Map(existing.map((p) => [p.id, p]));
  const byName = new Map(existing.map((p) => [p.name.trim().toLowerCase(), p]));

  const plan: UploadPlan = { updates: [], creates: [], errors: [], unchanged: 0 };
  const final: Product[] = [];
  const seen = new Set<string>();

  rows.forEach((r, i) => {
    const rowNo = i + 2; // row 1 is the header
    const name = r.name?.trim() || null;
    if (!name && !r.id) {
      if (r.price !== null || r.name_hi) plan.errors.push({ row: rowNo, message: t("errRowName") });
      return;
    }
    if (r.price !== null && (!Number.isFinite(r.price) || r.price < 0)) {
      plan.errors.push({ row: rowNo, message: `${t("errRowPrice")}: ${r.price}` });
      return;
    }
    const unit = normUnit(r.unit);
    if (unit === undefined) {
      plan.errors.push({ row: rowNo, message: `${t("errRowUnit")}: ${r.unit}` });
      return;
    }
    const match = (r.id && byId.get(r.id)) || (name ? byName.get(name.toLowerCase()) : undefined);
    const key = match ? `id:${match.id}` : `name:${name!.toLowerCase()}`;
    if (seen.has(key)) {
      plan.errors.push({ row: rowNo, message: `${t("errRowRepeat")}: ${name ?? r.id}` });
      return;
    }
    seen.add(key);

    if (match) {
      const next: Product = {
        ...match,
        name: name ?? match.name,
        name_hi: r.name_hi?.trim() || match.name_hi || toHindi(name ?? match.name),
        unit: unit ?? match.unit,
        price: r.price !== null ? round2(r.price) : match.price,
        cost_price: r.cost_price !== null && Number.isFinite(r.cost_price) ? round2(r.cost_price) : match.cost_price,
        category: r.category?.trim() || match.category,
        tin_price: packValue(r.tin_price, match.tin_price, round2),
        tin_size: packValue(r.tin_size, match.tin_size, round3),
        pkt_price: packValue(r.pkt_price, match.pkt_price, round2),
        pkt_size: packValue(r.pkt_size, match.pkt_size, round3),
      };
      const changes: Change[] = [];
      for (const f of ["price", "name", "name_hi", "unit", "cost_price", "category", ...PACK_FIELDS] as const) {
        if (next[f] !== match[f]) changes.push({ field: f, from: match[f], to: next[f] });
      }
      if (changes.length) {
        plan.updates.push({ id: match.id, name: match.name, changes });
        final.push(next);
      } else plan.unchanged++;
      return;
    }

    if (r.id) {
      plan.errors.push({ row: rowNo, message: `${t("errRowId")}: ${r.id}` });
      return;
    }
    if (!createNew) {
      plan.errors.push({ row: rowNo, message: `${t("errRowSkipNew")}: ${name}` });
      return;
    }
    if (r.price === null) {
      plan.errors.push({ row: rowNo, message: `${t("errRowNoPrice")}: ${name}` });
      return;
    }
    plan.creates.push({
      name: name!,
      name_hi: r.name_hi?.trim() || toHindi(name!),
      unit: unit ?? "kg",
      price: round2(r.price),
      cost_price: r.cost_price !== null && Number.isFinite(r.cost_price) ? round2(r.cost_price) : null,
      category: r.category?.trim() || null,
      tin_price: packValue(r.tin_price, null, round2),
      tin_size: packValue(r.tin_size, null, round3),
      pkt_price: packValue(r.pkt_price, null, round2),
      pkt_size: packValue(r.pkt_size, null, round3),
    });
  });
  return { plan, final };
}

function clean(rows: RateRow[], t: (k: Key) => string): RateRow[] {
  if (!Array.isArray(rows) || rows.length > 5000) throw new Error(t("errTooMany"));
  return rows;
}

export async function previewRateUpload(rows: RateRow[], createNew: boolean): Promise<UploadPlan> {
  await requireOwner();
  const { t } = await getT();
  return (await makePlan(clean(rows, t), createNew, t)).plan;
}

/** Re-plans on the server (the preview is never trusted) and applies everything in one transaction. */
export async function applyRateUpload(rows: RateRow[], createNew: boolean): Promise<{ updated: number; created: number; errors: number }> {
  const me = await requireOwner();
  const { t } = await getT();
  const { plan, final } = await makePlan(clean(rows, t), createNew, t);
  const upd = JSON.stringify(final);
  const ins = JSON.stringify(plan.creates);
  const priceChanges = plan.updates.filter((u) => u.changes.some((c) => c.field === "price")).length;

  await sql.transaction([
    ...(final.length
      ? [
          // Price history first, while products still hold the old price.
          sql`INSERT INTO price_history (product_id, old_price, new_price, changed_by)
              SELECT p.id, p.price, x.price, ${me.id} FROM products p
              JOIN jsonb_to_recordset(${upd}::jsonb) AS x(id int, price numeric) ON p.id = x.id
              WHERE p.price <> x.price`,
          sql`UPDATE products p SET name = x.name, name_hi = x.name_hi, unit = x.unit, price = x.price,
                cost_price = x.cost_price, category = x.category, tin_price = x.tin_price, tin_size = x.tin_size,
                pkt_price = x.pkt_price, pkt_size = x.pkt_size, updated_at = now()
              FROM jsonb_to_recordset(${upd}::jsonb)
                AS x(id int, name text, name_hi text, unit text, price numeric, cost_price numeric, category text,
                     tin_price numeric, tin_size numeric, pkt_price numeric, pkt_size numeric)
              WHERE p.id = x.id`,
        ]
      : []),
    ...(plan.creates.length
      ? [
          sql`WITH ins AS (
                INSERT INTO products (name, name_hi, unit, price, cost_price, category, tin_price, tin_size, pkt_price, pkt_size)
                SELECT x.name, x.name_hi, x.unit, x.price, x.cost_price, x.category, x.tin_price, x.tin_size, x.pkt_price, x.pkt_size
                FROM jsonb_to_recordset(${ins}::jsonb)
                  AS x(name text, name_hi text, unit text, price numeric, cost_price numeric, category text,
                       tin_price numeric, tin_size numeric, pkt_price numeric, pkt_size numeric)
                RETURNING id, price)
              INSERT INTO price_history (product_id, old_price, new_price, changed_by) SELECT id, NULL, price, ${me.id} FROM ins`,
        ]
      : []),
    auditQuery(me.id, "rate_upload", "product", null, {
      updated: final.length,
      price_changes: priceChanges,
      created: plan.creates.length,
      errors: plan.errors.length,
    }),
  ]);
  revalidatePath("/products");
  return { updated: final.length, created: plan.creates.length, errors: plan.errors.length };
}
