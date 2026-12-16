import { BillForm } from "@/components/BillForm";
import { requireUser } from "@/lib/auth";
import { getSettings, num, sql } from "@/lib/db";
import { waPhone } from "@/lib/format";
import { ruleFromSettings } from "@/lib/pricing";
import { getT } from "@/lib/lang";
import { pname } from "@/lib/i18n";

export default async function NewBillPage({ searchParams }: { searchParams: Promise<{ customer?: string; wa?: string; repeat?: string }> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const { lang, t } = await getT();
  const repeatId = sp.repeat ? Number(sp.repeat) : NaN;
  const [products, customers, waRows, settings, frequent, repeatBill, repeatItems] = await Promise.all([
    sql`SELECT id, name, name_hi, unit, price, stock, tin_price, tin_size, pkt_price, pkt_size FROM products WHERE active ORDER BY name`,
    sql`SELECT c.id, c.name, c.phone, c.address, c.area, coalesce(sum(l.amount), 0) AS due
        FROM customers c LEFT JOIN ledger l ON l.customer_id = c.id GROUP BY c.id ORDER BY c.name`,
    sp.wa ? sql`SELECT id, body, from_name, from_phone FROM wa_messages WHERE id = ${Number(sp.wa)} AND status = 'new'` : Promise.resolve([]),
    getSettings(),
    // Best sellers of the last 60 days for the quick-add chips.
    sql`SELECT bi.product_id FROM bill_items bi JOIN bills b ON b.id = bi.bill_id JOIN products p ON p.id = bi.product_id
        WHERE b.created_at > now() - interval '60 days' AND b.status <> 'cancelled' AND p.active
        GROUP BY bi.product_id ORDER BY count(*) DESC LIMIT 10`,
    // "Repeat order": the old bill and its items, in the order they were billed.
    Number.isInteger(repeatId) ? sql`SELECT id, bill_no, customer_id, delivery FROM bills WHERE id = ${repeatId}` : Promise.resolve([]),
    Number.isInteger(repeatId)
      ? sql`SELECT bi.product_id, bi.name, bi.name_hi, bi.qty, bi.unit, bi.pack_count, p.active
            FROM bill_items bi LEFT JOIN products p ON p.id = bi.product_id WHERE bi.bill_id = ${repeatId} ORDER BY bi.id`
      : Promise.resolve([]),
  ]);
  const old = repeatBill[0] ?? null;
  const repeat = old
    ? {
        billNo: old.bill_no as number,
        delivery: old.delivery as "home" | "pickup",
        items: repeatItems
          .filter((i) => i.product_id && i.active)
          .map((i) => ({
            productId: i.product_id as number,
            qty: num(i.qty),
            pack: i.unit === "tin" || i.unit === "packet" ? (i.unit as "tin" | "packet") : null,
            count: Math.max(1, Number(i.pack_count ?? 1)),
          })),
        skipped: repeatItems.filter((i) => !i.product_id || !i.active).map((i) => pname(i, lang)),
      }
    : null;
  const wa = waRows[0] ?? null;
  let initialCustomerId = sp.customer ? Number(sp.customer) : (old?.customer_id ?? null);
  if (wa && !initialCustomerId && wa.from_phone) {
    // Match the WhatsApp sender to a saved customer by the last 10 digits of the phone.
    const last10 = waPhone(wa.from_phone).slice(-10);
    initialCustomerId = customers.find((c) => c.phone && waPhone(c.phone).slice(-10) === last10)?.id ?? null;
  }
  return (
    <div>
      <h1 className="h1 mb-3">{repeat ? t("repeatOrder") : t("newBill")}</h1>
      <BillForm
        products={products.map((p) => ({
          id: p.id,
          name: p.name,
          name_hi: p.name_hi,
          unit: p.unit,
          price: num(p.price),
          stock: num(p.stock),
          tin_price: p.tin_price === null ? null : num(p.tin_price),
          tin_size: p.tin_size === null ? null : num(p.tin_size),
          pkt_price: p.pkt_price === null ? null : num(p.pkt_price),
          pkt_size: p.pkt_size === null ? null : num(p.pkt_size),
        }))}
        frequent={frequent.length ? frequent.map((f) => f.product_id) : products.slice(0, 8).map((p) => p.id)}
        customers={customers.map((c) => ({ id: c.id, name: c.name, phone: c.phone, address: c.address, area: c.area, due: num(c.due) }))}
        isOwner={user.role === "owner"}
        canEditRate={user.role === "owner" || settings.staff_can_edit_rate === "1"}
        rule={ruleFromSettings(settings)}
        lang={lang}
        initialCustomerId={initialCustomerId}
        wa={wa as any}
        repeat={repeat}
      />
    </div>
  );
}
