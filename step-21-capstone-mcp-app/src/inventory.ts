/**
 * Products, stock, suppliers and company settings: the queries behind the inventory tools.
 * Every function runs INSIDE forTenant (one transaction for one company, under row-level
 * security), and also names the company in its WHERE clauses: two locks, not one.
 * No Cloudflare imports, so the PGlite tests run this file directly.
 */
import { type Sql, ToolInputError } from "./db";

export const CURRENCIES = ["PKR", "USD", "AED", "GBP", "EUR"] as const;
export type Currency = (typeof CURRENCIES)[number];
export const MOVEMENT_KINDS = ["receive", "sale", "adjust", "count"] as const;
export type MovementKind = (typeof MOVEMENT_KINDS)[number];
export const SKU_PATTERN = /^[A-Z0-9][A-Z0-9-]{1,31}$/;

export interface Settings {
  currency: Currency;
  default_reorder_level: number;
  approval_limit: number;
}
const DEFAULT_SETTINGS: Settings = { currency: "PKR", default_reorder_level: 10, approval_limit: 50_000 };

export async function readSettings(tx: Sql, orgId: string): Promise<Settings> {
  const { rows } = await tx.query<{ currency: Currency; default_reorder_level: number; approval_limit: string }>(
    "SELECT currency, default_reorder_level, approval_limit::text FROM company_settings WHERE org_id = $1",
    [orgId],
  );
  const r = rows[0];
  return r ? { currency: r.currency, default_reorder_level: r.default_reorder_level, approval_limit: Number(r.approval_limit) } : { ...DEFAULT_SETTINGS };
}

export async function updateSettings(tx: Sql, orgId: string, change: Partial<Settings>): Promise<Settings> {
  const next = { ...(await readSettings(tx, orgId)), ...Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)) } as Settings;
  await tx.query(
    `INSERT INTO company_settings (org_id, currency, default_reorder_level, approval_limit) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency, default_reorder_level = EXCLUDED.default_reorder_level,
       approval_limit = EXCLUDED.approval_limit, updated_at = now()`,
    [orgId, next.currency, next.default_reorder_level, next.approval_limit],
  );
  return next;
}

// ------------------------------------------------------------------- stock list

export type StockStatus = "out" | "low" | "ok";
export interface StockRow {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  on_order: number;
  reorder_level: number;
  reorder_qty: number;
  unit_cost: number;
  supplier: string | null;
  status: StockStatus;
}

export const statusOf = (onHand: number, reorderLevel: number): StockStatus => (onHand <= 0 ? "out" : onHand <= reorderLevel ? "low" : "ok");

/**
 * On hand = the sum of the movement ledger. On order = open purchase-order lines.
 * One CTE, so the stock table, the reorder form and the dashboard all agree.
 */
const STOCK_SQL = `
  WITH on_hand AS (
    SELECT product_id, sum(quantity)::int AS qty FROM stock_movements WHERE org_id = $1 GROUP BY product_id
  ), on_order AS (
    SELECT l.product_id, sum(l.quantity)::int AS qty
      FROM purchase_order_lines l JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
     WHERE l.org_id = $1 AND o.status IN ('pending_approval', 'approved', 'sent')
     GROUP BY l.product_id
  )
  SELECT p.product_id, p.sku, p.name, p.unit, coalesce(h.qty, 0) AS on_hand, coalesce(o.qty, 0) AS on_order,
         p.reorder_level, p.reorder_qty, p.unit_cost::float8 AS unit_cost, s.name AS supplier, s.supplier_id
    FROM products p
    LEFT JOIN on_hand h ON h.product_id = p.product_id
    LEFT JOIN on_order o ON o.product_id = p.product_id
    LEFT JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
   WHERE p.org_id = $1 AND p.active`;

interface StockSqlRow extends Omit<StockRow, "status"> {
  product_id: string;
  supplier_id: string | null;
}

const toStockRow = (r: StockSqlRow): StockRow => ({
  sku: r.sku,
  name: r.name,
  unit: r.unit,
  on_hand: r.on_hand,
  on_order: r.on_order,
  reorder_level: r.reorder_level,
  reorder_qty: r.reorder_qty,
  unit_cost: r.unit_cost,
  supplier: r.supplier,
  status: statusOf(r.on_hand, r.reorder_level),
});

export interface ListStockInput {
  search?: string | undefined;
  low_only?: boolean | undefined;
  supplier?: string | undefined;
  cursor?: string | undefined;
  limit: number;
}

const encodeCursor = (sku: string) => btoa(sku).replace(/=+$/, "");
function decodeCursor(cursor: string): string {
  let sku = "";
  try {
    sku = atob(cursor);
  } catch {
    /* handled below */
  }
  if (!SKU_PATTERN.test(sku)) throw new ToolInputError("That cursor isn't valid. Call list_stock again without a cursor to start from the first SKU.");
  return sku;
}

/** Escapes % and _ so a search for "50%" means the text "50%", not a pattern. */
const likeText = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * The company's own supplier by name, forgiving case, spaces and punctuation ("Karachi Paper Co"
 * finds "Karachi Paper Co."). An unknown name is an error that lists the company's suppliers, so
 * the model never reads "nothing to reorder" when it asked about someone else's supplier.
 */
export async function resolveSupplier(tx: Sql, orgId: string, name: string): Promise<string> {
  const { rows } = await tx.query<{ name: string; match: boolean }>(
    `SELECT name, regexp_replace(lower(name), '[^a-z0-9]', '', 'g') = regexp_replace(lower($2), '[^a-z0-9]', '', 'g') AS match
       FROM suppliers WHERE org_id = $1 ORDER BY name`,
    [orgId, name],
  );
  const found = rows.find((r) => r.match);
  if (found) return found.name;
  throw new ToolInputError(
    rows.length
      ? `No supplier named "${name}" in this company. Its suppliers are: ${rows.map((r) => r.name).join(", ")}.`
      : "This company has no suppliers yet.",
  );
}

export async function listStock(tx: Sql, orgId: string, input: ListStockInput) {
  const params: unknown[] = [orgId];
  const where: string[] = [];
  if (input.search) {
    params.push(likeText(input.search));
    where.push(`(x.sku ILIKE $${params.length} OR x.name ILIKE $${params.length})`);
  }
  if (input.supplier) {
    params.push(await resolveSupplier(tx, orgId, input.supplier));
    where.push(`x.supplier = $${params.length}`);
  }
  if (input.low_only) where.push("x.on_hand <= x.reorder_level");
  const filtered = `SELECT * FROM (${STOCK_SQL}) x ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`;

  const totals = (
    await tx.query<{ products: number; low: number; out: number }>(
      `SELECT count(*)::int AS products, count(*) FILTER (WHERE on_hand <= reorder_level AND on_hand > 0)::int AS low,
              count(*) FILTER (WHERE on_hand <= 0)::int AS out FROM (${filtered}) f`,
      params,
    )
  ).rows[0] ?? { products: 0, low: 0, out: 0 };

  const pageParams = [...params];
  let after = "";
  if (input.cursor) {
    pageParams.push(decodeCursor(input.cursor));
    after = `WHERE f.sku > $${pageParams.length}`;
  }
  pageParams.push(input.limit + 1);
  const { rows } = await tx.query<StockSqlRow>(`SELECT * FROM (${filtered}) f ${after} ORDER BY f.sku LIMIT $${pageParams.length}`, pageParams);
  const page = rows.slice(0, input.limit).map(toStockRow);
  const settings = await readSettings(tx, orgId);
  return {
    currency: settings.currency,
    filters: { search: input.search ?? null, low_only: input.low_only ?? false, supplier: input.supplier ?? null },
    totals,
    rows: page,
    next_cursor: rows.length > input.limit ? encodeCursor(page[page.length - 1]!.sku) : null,
  };
}

// ------------------------------------------------------------------ one product

async function productBySku(tx: Sql, orgId: string, sku: string, lock = false) {
  const { rows } = await tx.query<StockSqlRow>(`SELECT * FROM (${STOCK_SQL}) x WHERE x.sku = $2`, [orgId, sku.toUpperCase()]);
  const row = rows[0];
  if (!row) throw new ToolInputError(`No product with SKU ${sku.toUpperCase()}. Call list_stock (with search) to find the SKU.`);
  if (lock) {
    // One stock change per product at a time: a second call waits here, then sees the first one's movement.
    await tx.query("SELECT 1 FROM products WHERE org_id = $1 AND product_id = $2 FOR UPDATE", [orgId, row.product_id]);
  }
  return row;
}

export async function getProduct(tx: Sql, orgId: string, sku: string) {
  const p = await productBySku(tx, orgId, sku);
  const movements = await tx.query<{ at: string; kind: MovementKind; quantity: number; reason: string | null; po_id: string | null }>(
    `SELECT to_char(created_at, 'YYYY-MM-DD HH24:MI') AS at, kind, quantity, reason, po_id::text
       FROM stock_movements WHERE org_id = $1 AND product_id = $2 ORDER BY created_at DESC, movement_id DESC LIMIT 10`,
    [orgId, p.product_id],
  );
  return { product: toStockRow(p), recent_movements: movements.rows.map((m) => ({ ...m, po: m.po_id ? `PO-${m.po_id}` : null })) };
}

export async function listSuppliers(tx: Sql, orgId: string) {
  const { rows } = await tx.query<{ name: string; email: string | null; phone: string | null; lead_time_days: number; payment_terms: string; products: number; notes: string | null }>(
    `SELECT s.name, s.email, s.phone, s.lead_time_days, s.payment_terms, s.notes,
            (SELECT count(*)::int FROM products p WHERE p.org_id = s.org_id AND p.supplier_id = s.supplier_id AND p.active) AS products
       FROM suppliers s WHERE s.org_id = $1 ORDER BY s.name`,
    [orgId],
  );
  return rows;
}

// --------------------------------------------------------------- stock movement

export interface MovementInput {
  sku: string;
  kind: MovementKind;
  /** receive and sale: how many (positive). adjust: + or - change. count: the number counted on the shelf. */
  quantity: number;
  reason?: string | undefined;
}

export async function recordMovement(tx: Sql, orgId: string, userId: string, input: MovementInput) {
  const p = await productBySku(tx, orgId, input.sku, true);
  const before = p.on_hand;
  let change: number;
  switch (input.kind) {
    case "receive":
      if (input.quantity <= 0) throw new ToolInputError("A receipt needs a positive quantity.");
      change = input.quantity;
      break;
    case "sale":
      if (input.quantity <= 0) throw new ToolInputError("A sale needs a positive quantity (how many left the stockroom).");
      if (input.quantity > before) throw new ToolInputError(`Only ${before} ${p.unit} of ${p.sku} on hand, so a sale of ${input.quantity} can't be recorded. Check the number, or count the shelf first (kind "count").`);
      change = -input.quantity;
      break;
    case "adjust":
      if (input.quantity === 0) throw new ToolInputError("An adjustment of 0 changes nothing. Give a + or - quantity.");
      if (before + input.quantity < 0) throw new ToolInputError(`That would leave ${before + input.quantity} on hand. Only ${before} ${p.unit} of ${p.sku} are recorded; count the shelf instead (kind "count").`);
      if (!input.reason) throw new ToolInputError("An adjustment needs a reason (for example damaged, expired, found).");
      change = input.quantity;
      break;
    case "count":
      if (input.quantity < 0) throw new ToolInputError("A count is the number on the shelf: 0 or more.");
      change = input.quantity - before;
      break;
  }
  if (change === 0) {
    return { sku: p.sku, name: p.name, kind: input.kind, change: 0, on_hand_before: before, on_hand: before, status: statusOf(before, p.reorder_level), recorded: false };
  }
  await tx.query(
    "INSERT INTO stock_movements (org_id, product_id, kind, quantity, reason, created_by) VALUES ($1, $2, $3, $4, $5, $6)",
    [orgId, p.product_id, input.kind, change, input.reason ?? null, userId],
  );
  const after = before + change;
  return { sku: p.sku, name: p.name, kind: input.kind, change, on_hand_before: before, on_hand: after, reorder_level: p.reorder_level, status: statusOf(after, p.reorder_level), recorded: true };
}

// ------------------------------------------------------------------ reordering

export interface ReorderSuggestion {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  on_order: number;
  reorder_level: number;
  suggested_qty: number;
  unit_cost: number;
  supplier: string | null;
}

/**
 * Products at or below their reorder level, minus what is already on order. The suggestion is
 * the usual order size, raised if that still wouldn't lift stock above the reorder level.
 */
export async function reorderSuggestions(tx: Sql, orgId: string, supplier?: string): Promise<ReorderSuggestion[]> {
  const params: unknown[] = [orgId];
  let bySupplier = "";
  if (supplier) {
    params.push(await resolveSupplier(tx, orgId, supplier));
    bySupplier = "AND x.supplier = $2";
  }
  const { rows } = await tx.query<StockSqlRow>(
    `SELECT * FROM (${STOCK_SQL}) x WHERE x.on_hand + x.on_order <= x.reorder_level ${bySupplier} ORDER BY x.supplier NULLS LAST, x.sku`,
    params,
  );
  return rows.map((r) => {
    const gap = r.reorder_level - (r.on_hand + r.on_order) + 1;
    return {
      sku: r.sku,
      name: r.name,
      unit: r.unit,
      on_hand: r.on_hand,
      on_order: r.on_order,
      reorder_level: r.reorder_level,
      suggested_qty: Math.max(r.reorder_qty, gap),
      unit_cost: r.unit_cost,
      supplier: r.supplier,
    };
  });
}

/** For the PO draft: the product's id, cost and supplier, by SKU. */
export async function productForOrder(tx: Sql, orgId: string, sku: string) {
  const p = await productBySku(tx, orgId, sku);
  return { product_id: p.product_id, sku: p.sku, name: p.name, unit: p.unit, unit_cost: p.unit_cost, supplier: p.supplier, supplier_id: p.supplier_id };
}
