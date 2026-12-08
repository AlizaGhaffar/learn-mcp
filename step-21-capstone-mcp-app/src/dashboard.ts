/**
 * The inventory KPI dashboard. The MODEL picks the panels from what the user asked
 * ("how's the stockroom?" → kpis + low stock + open orders; "what sells fastest?" → top movers),
 * so one tool serves many intents with only the queries that are needed.
 * No Cloudflare imports, so the PGlite tests run this file directly.
 */
import type { Sql } from "./db";
import { readSettings } from "./inventory";
import { listPurchaseOrders } from "./purchasing";

export const PANELS = ["kpis", "low_stock", "open_orders", "top_movers", "by_supplier"] as const;
export type Panel = (typeof PANELS)[number];
export const DEFAULT_PANELS: Panel[] = ["kpis", "low_stock", "open_orders"];

export interface Dashboard {
  title: string;
  currency: string;
  panels: Panel[];
  kpis?: { stock_value: number; products: number; low: number; out: number; open_orders: number; open_value: number; awaiting_approval: number; late_deliveries: number };
  low_stock?: { sku: string; name: string; on_hand: number; reorder_level: number; on_order: number; supplier: string | null }[];
  open_orders?: { po: string; status: string; supplier: string; total: number; created_at: string }[];
  top_movers?: { sku: string; name: string; sold: number }[];
  by_supplier?: { supplier: string; stock_value: number; products: number }[];
}

export async function buildDashboard(tx: Sql, orgId: string, panels: Panel[], title?: string, days = 30): Promise<Dashboard> {
  const wanted = [...new Set(panels.length ? panels : DEFAULT_PANELS)].sort((a, b) => PANELS.indexOf(a) - PANELS.indexOf(b));
  const settings = await readSettings(tx, orgId);
  const out: Dashboard = { title: title ?? "Stockroom at a glance", currency: settings.currency, panels: wanted };

  if (wanted.includes("kpis")) {
    const s = (
      await tx.query<{ stock_value: number; products: number; low: number; out: number }>(
        `WITH oh AS (SELECT p.product_id, p.unit_cost, p.reorder_level, coalesce(sum(m.quantity), 0) AS qty
                       FROM products p LEFT JOIN stock_movements m ON m.org_id = p.org_id AND m.product_id = p.product_id
                      WHERE p.org_id = $1 AND p.active GROUP BY p.product_id)
         SELECT coalesce(sum(qty * unit_cost), 0)::float8 AS stock_value, count(*)::int AS products,
                count(*) FILTER (WHERE qty > 0 AND qty <= reorder_level)::int AS low, count(*) FILTER (WHERE qty <= 0)::int AS out FROM oh`,
        [orgId],
      )
    ).rows[0]!;
    const o = (
      await tx.query<{ open_orders: number; open_value: number; awaiting_approval: number; late_deliveries: number }>(
        `SELECT count(*)::int AS open_orders, coalesce(sum(o.total), 0)::float8 AS open_value,
                count(*) FILTER (WHERE o.status = 'pending_approval')::int AS awaiting_approval,
                count(*) FILTER (WHERE o.status = 'sent' AND o.sent_at + make_interval(days => s.lead_time_days) < now())::int AS late_deliveries
           FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
          WHERE o.org_id = $1 AND o.status IN ('pending_approval', 'approved', 'sent')`,
        [orgId],
      )
    ).rows[0]!;
    out.kpis = { ...s, ...o };
  }
  if (wanted.includes("low_stock")) {
    // Low stock INCLUDING what is already on order, so the panel shows what still needs action.
    const { rows } = await tx.query<{ sku: string; name: string; on_hand: number; reorder_level: number; on_order: number; supplier: string | null }>(
      `WITH oh AS (SELECT product_id, sum(quantity)::int AS qty FROM stock_movements WHERE org_id = $1 GROUP BY product_id),
            oo AS (SELECT l.product_id, sum(l.quantity)::int AS qty FROM purchase_order_lines l
                     JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
                    WHERE l.org_id = $1 AND o.status IN ('pending_approval', 'approved', 'sent') GROUP BY l.product_id)
       SELECT p.sku, p.name, coalesce(oh.qty, 0) AS on_hand, p.reorder_level, coalesce(oo.qty, 0) AS on_order, s.name AS supplier
         FROM products p LEFT JOIN oh ON oh.product_id = p.product_id LEFT JOIN oo ON oo.product_id = p.product_id
         LEFT JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
        WHERE p.org_id = $1 AND p.active AND coalesce(oh.qty, 0) <= p.reorder_level
        ORDER BY coalesce(oh.qty, 0)::float / greatest(p.reorder_level, 1), p.sku LIMIT 10`,
      [orgId],
    );
    out.low_stock = rows;
  }
  if (wanted.includes("open_orders")) {
    out.open_orders = (await listPurchaseOrders(tx, orgId, { status: "open", limit: 8 })).orders.map(({ lines: _l, ...o }) => o);
  }
  if (wanted.includes("top_movers")) {
    const { rows } = await tx.query<{ sku: string; name: string; sold: number }>(
      `SELECT p.sku, p.name, (-sum(m.quantity))::int AS sold FROM stock_movements m
         JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id
        WHERE m.org_id = $1 AND m.kind = 'sale' AND m.created_at >= now() - make_interval(days => $2)
        GROUP BY p.sku, p.name ORDER BY sold DESC, p.sku LIMIT 5`,
      [orgId, days],
    );
    out.top_movers = rows;
  }
  if (wanted.includes("by_supplier")) {
    const { rows } = await tx.query<{ supplier: string; stock_value: number; products: number }>(
      `WITH oh AS (SELECT product_id, sum(quantity) AS qty FROM stock_movements WHERE org_id = $1 GROUP BY product_id)
       SELECT coalesce(s.name, 'No supplier') AS supplier, coalesce(sum(coalesce(oh.qty, 0) * p.unit_cost), 0)::float8 AS stock_value, count(*)::int AS products
         FROM products p LEFT JOIN oh ON oh.product_id = p.product_id
         LEFT JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
        WHERE p.org_id = $1 AND p.active GROUP BY 1 ORDER BY 2 DESC`,
      [orgId],
    );
    out.by_supplier = rows;
  }
  return out;
}

/** The text the model reads alongside the screen: short, with the numbers that matter. */
export function dashboardText(d: Dashboard): string {
  const m = (n: number) => `${d.currency} ${Math.round(n).toLocaleString("en-US")}`;
  const parts: string[] = [d.title + "."];
  if (d.kpis) {
    const k = d.kpis;
    parts.push(`Stock value ${m(k.stock_value)} across ${k.products} products; ${k.low} low and ${k.out} out of stock. ${k.open_orders} open purchase orders worth ${m(k.open_value)} (${k.awaiting_approval} awaiting approval, ${k.late_deliveries} late).`);
  }
  if (d.low_stock) parts.push(d.low_stock.length ? `Low stock: ${d.low_stock.slice(0, 5).map((r) => `${r.sku} ${r.on_hand}/${r.reorder_level}${r.on_order ? ` (+${r.on_order} on order)` : ""}`).join(", ")}.` : "Nothing is below its reorder level.");
  if (d.open_orders) parts.push(d.open_orders.length ? `Open orders: ${d.open_orders.map((o) => `${o.po} ${o.status} (${o.supplier})`).join(", ")}.` : "No open purchase orders.");
  if (d.top_movers) parts.push(d.top_movers.length ? `Top sellers: ${d.top_movers.map((t) => `${t.sku} ${t.sold}`).join(", ")}.` : "No sales recorded in the period.");
  if (d.by_supplier) parts.push(`Stock value by supplier: ${d.by_supplier.map((s) => `${s.supplier} ${m(s.stock_value)}`).join(", ")}.`);
  return parts.join(" ");
}

