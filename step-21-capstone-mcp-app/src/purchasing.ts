/**
 * Purchase orders: created from a user's draft, approved by a manager (or automatically under
 * the company's approval limit), sent by the Workflow, received when the delivery arrives.
 *
 *   pending_approval ──approve──▶ approved ──(Workflow sends)──▶ sent ──confirm_delivery──▶ received
 *          └────────────── cancel (manager) from any open status ──────────────▶ cancelled
 *
 * Every status change is ONE guarded UPDATE (`WHERE status = <expected>`), so two calls
 * racing (two managers approving, a cancel during a delivery) can't both win.
 * No Cloudflare imports, so the PGlite tests run this file directly.
 */
import { type Sql, ToolInputError } from "./db";
import { productForOrder, readSettings } from "./inventory";

export const PO_STATUSES = ["pending_approval", "approved", "sent", "received", "cancelled"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];
export const OPEN_STATUSES: readonly PoStatus[] = ["pending_approval", "approved", "sent"];
export const PO_LIMITS = { lines: 20, maxQuantity: 100_000, notes: 500 } as const;

export const poRef = (id: string | number) => `PO-${id}`;

/** "PO-12", "po 12" or "12" → 12. Anything else is a clear, recoverable error. */
export function parsePoRef(ref: string): string {
  const m = ref.trim().match(/^(?:po[-\s]?)?(\d{1,12})$/i);
  if (!m) throw new ToolInputError(`"${ref.slice(0, 40)}" isn't a purchase-order number. Use the form PO-12 (list_purchase_orders shows them).`);
  return m[1]!;
}

export interface OrderLineInput {
  sku: string;
  quantity: number;
}

export async function activity(tx: Sql, orgId: string, poId: string, kind: string, actor: string, detail = "") {
  await tx.query(
    `INSERT INTO po_activity (org_id, po_id, kind, detail, actor) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, po_id, kind, detail) DO NOTHING`,
    [orgId, poId, kind, detail.slice(0, 300), actor],
  );
}

/**
 * Turns draft lines into a purchase order for ONE supplier. The supplier comes from the
 * products (each has a preferred supplier); a draft that mixes suppliers is refused with
 * what to do, because one PO goes to one supplier.
 */
export async function createPurchaseOrder(tx: Sql, orgId: string, userId: string, lines: OrderLineInput[], notes: string | null) {
  if (lines.length === 0) throw new ToolInputError("The draft is empty. Add products with add_to_po_draft first.");
  if (lines.length > PO_LIMITS.lines) throw new ToolInputError(`A purchase order holds at most ${PO_LIMITS.lines} products.`);
  const products = [];
  for (const l of lines) products.push({ ...(await productForOrder(tx, orgId, l.sku)), quantity: l.quantity });
  const suppliers = [...new Set(products.map((p) => p.supplier_id))];
  if (suppliers.length !== 1 || suppliers[0] === null) {
    const names = [...new Set(products.map((p) => p.supplier ?? "no supplier"))].join(", ");
    throw new ToolInputError(`One purchase order goes to one supplier, but this draft has products from: ${names}. Remove the other supplier's products (clear_po_draft, then add them again in a second draft).`);
  }
  const total = products.reduce((sum, p) => sum + p.quantity * p.unit_cost, 0);
  const po = (
    await tx.query<{ po_id: string }>(
      "INSERT INTO purchase_orders (org_id, supplier_id, total, notes, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING po_id::text",
      [orgId, suppliers[0], total.toFixed(2), notes, userId],
    )
  ).rows[0]!.po_id;
  for (const p of products) {
    await tx.query(
      "INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5)",
      [orgId, po, p.product_id, p.quantity, p.unit_cost],
    );
  }
  await activity(tx, orgId, po, "created", userId);
  const settings = await readSettings(tx, orgId);
  return { po_id: po, po: poRef(po), supplier: products[0]!.supplier!, total, currency: settings.currency, needs_manager: total > settings.approval_limit, approval_limit: settings.approval_limit };
}

export interface PurchaseOrder {
  po: string;
  status: PoStatus;
  supplier: string;
  supplier_email: string | null;
  lead_time_days: number;
  total: number;
  currency: string;
  notes: string | null;
  created_at: string;
  approved_at: string | null;
  sent_at: string | null;
  received_at: string | null;
  cancelled_at: string | null;
  needs_manager: boolean;
  lines: { sku: string; name: string; unit: string; quantity: number; unit_cost: number; received_qty: number | null }[];
  activity: { at: string; kind: string; detail: string }[];
}

export async function getPurchaseOrder(tx: Sql, orgId: string, ref: string): Promise<PurchaseOrder> {
  const id = parsePoRef(ref);
  const head = (
    await tx.query<{ status: PoStatus; supplier: string; email: string | null; lead: number; total: number; notes: string | null; created_at: string; approved_at: string | null; sent_at: string | null; received_at: string | null; cancelled_at: string | null }>(
      `SELECT o.status, s.name AS supplier, s.email, s.lead_time_days AS lead, o.total::float8 AS total, o.notes,
              to_char(o.created_at, 'YYYY-MM-DD HH24:MI') AS created_at, to_char(o.approved_at, 'YYYY-MM-DD HH24:MI') AS approved_at,
              to_char(o.sent_at, 'YYYY-MM-DD HH24:MI') AS sent_at, to_char(o.received_at, 'YYYY-MM-DD HH24:MI') AS received_at,
              to_char(o.cancelled_at, 'YYYY-MM-DD HH24:MI') AS cancelled_at
         FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
        WHERE o.org_id = $1 AND o.po_id = $2`,
      [orgId, id],
    )
  ).rows[0];
  // Another company's PO looks exactly like one that doesn't exist.
  if (!head) throw new ToolInputError(`No purchase order ${poRef(id)} in this company. Call list_purchase_orders to see its orders.`);
  const lines = await tx.query<PurchaseOrder["lines"][number]>(
    `SELECT p.sku, p.name, p.unit, l.quantity, l.unit_cost::float8 AS unit_cost, l.received_qty
       FROM purchase_order_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
      WHERE l.org_id = $1 AND l.po_id = $2 ORDER BY p.sku`,
    [orgId, id],
  );
  const log = await tx.query<{ at: string; kind: string; detail: string }>(
    `SELECT to_char(created_at, 'YYYY-MM-DD HH24:MI') AS at, kind, detail FROM po_activity
      WHERE org_id = $1 AND po_id = $2 ORDER BY created_at, activity_id`,
    [orgId, id],
  );
  const settings = await readSettings(tx, orgId);
  return {
    po: poRef(id),
    status: head.status,
    supplier: head.supplier,
    supplier_email: head.email,
    lead_time_days: head.lead,
    total: head.total,
    currency: settings.currency,
    notes: head.notes,
    created_at: head.created_at,
    approved_at: head.approved_at,
    sent_at: head.sent_at,
    received_at: head.received_at,
    cancelled_at: head.cancelled_at,
    needs_manager: head.status === "pending_approval" && head.total > settings.approval_limit,
    lines: lines.rows,
    activity: log.rows,
  };
}

export async function listPurchaseOrders(tx: Sql, orgId: string, input: { status?: PoStatus | "open" | undefined; limit: number }) {
  const params: unknown[] = [orgId];
  let filter = "";
  if (input.status === "open") filter = "AND o.status IN ('pending_approval', 'approved', 'sent')";
  else if (input.status) {
    params.push(input.status);
    filter = "AND o.status = $2";
  }
  params.push(input.limit);
  const { rows } = await tx.query<{ po_id: string; status: PoStatus; supplier: string; total: number; lines: number; created_at: string }>(
    `SELECT o.po_id::text, o.status, s.name AS supplier, o.total::float8 AS total, to_char(o.created_at, 'YYYY-MM-DD') AS created_at,
            (SELECT count(*)::int FROM purchase_order_lines l WHERE l.org_id = o.org_id AND l.po_id = o.po_id) AS lines
       FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
      WHERE o.org_id = $1 ${filter} ORDER BY o.created_at DESC, o.po_id DESC LIMIT $${params.length}`,
    params,
  );
  const settings = await readSettings(tx, orgId);
  return { currency: settings.currency, orders: rows.map(({ po_id, ...r }) => ({ po: poRef(po_id), ...r })) };
}

/** One guarded status change. Returns false if the PO wasn't in an expected status. */
async function moveStatus(
  tx: Sql, orgId: string, id: string, from: readonly PoStatus[], set: string, params: unknown[] = [], extraWhere = "", extraParams: unknown[] = [],
): Promise<boolean> {
  const { rows } = await tx.query<{ po_id: string }>(
    `UPDATE purchase_orders SET ${set} WHERE org_id = $1 AND po_id = $2 AND status = ANY($3::text[]) ${extraWhere} RETURNING po_id::text`,
    [orgId, id, from, ...params, ...extraParams],
  );
  return rows.length === 1;
}

async function statusOf(tx: Sql, orgId: string, id: string): Promise<PoStatus> {
  const r = (await tx.query<{ status: PoStatus }>("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [orgId, id])).rows[0];
  if (!r) throw new ToolInputError(`No purchase order ${poRef(id)} in this company. Call list_purchase_orders to see its orders.`);
  return r.status;
}

export async function approvePurchaseOrder(tx: Sql, orgId: string, userId: string, ref: string) {
  const id = parsePoRef(ref);
  const ok = await moveStatus(tx, orgId, id, ["pending_approval"], "status = 'approved', approved_by = $4, approved_at = now()", [userId]);
  if (!ok) throw new ToolInputError(`${poRef(id)} is ${await statusOf(tx, orgId, id)}, so it can't be approved now.`);
  await activity(tx, orgId, id, "approved", userId);
  return { po_id: id, po: poRef(id), status: "approved" as const };
}

/**
 * The Workflow approves a PO at or under the company's limit itself. One guarded update reads
 * the limit and checks the total together, so a limit lowered a moment ago still wins. Returns
 * false (nothing changed) when a manager must approve, or the PO is no longer pending.
 */
export async function autoApprove(tx: Sql, orgId: string, id: string): Promise<boolean> {
  const settings = await readSettings(tx, orgId);
  const ok = await moveStatus(tx, orgId, id, ["pending_approval"], "status = 'approved', approved_by = 'workflow', approved_at = now()", [], "AND total <= $4", [settings.approval_limit]);
  if (ok) await activity(tx, orgId, id, "auto_approved", "workflow", `Total at or under the ${settings.currency} ${settings.approval_limit} approval limit`);
  return ok;
}

/** The Workflow's "send to supplier" step. Idempotent: a retried step finds it already sent. */
export async function markSent(tx: Sql, orgId: string, id: string): Promise<"sent" | "already_sent" | "not_approved"> {
  if (await moveStatus(tx, orgId, id, ["approved"], "status = 'sent', sent_at = now()")) {
    await activity(tx, orgId, id, "sent", "workflow", "Order emailed to the supplier");
    return "sent";
  }
  const s = await statusOf(tx, orgId, id);
  return s === "sent" || s === "received" ? "already_sent" : "not_approved";
}

export async function cancelPurchaseOrder(tx: Sql, orgId: string, userId: string, ref: string, reason: string) {
  const id = parsePoRef(ref);
  const ok = await moveStatus(tx, orgId, id, OPEN_STATUSES, "status = 'cancelled', cancelled_at = now()");
  if (!ok) throw new ToolInputError(`${poRef(id)} is ${await statusOf(tx, orgId, id)}, so it can't be cancelled.`);
  await activity(tx, orgId, id, "cancelled", userId, reason);
  return { po_id: id, po: poRef(id), status: "cancelled" as const };
}

/**
 * The delivery arrived: record what was received (all of it, unless lines say otherwise) as
 * stock movements and close the PO. A retry finds the PO received and adds nothing.
 */
export async function confirmDelivery(tx: Sql, orgId: string, userId: string, ref: string, received?: OrderLineInput[]) {
  const id = parsePoRef(ref);
  const status = await statusOf(tx, orgId, id);
  if (status === "received") throw new ToolInputError(`${poRef(id)} was already received. Nothing was added again.`);
  if (status !== "sent") throw new ToolInputError(`${poRef(id)} is ${status}: only an order sent to the supplier can be received.`);
  const lines = (
    await tx.query<{ product_id: string; sku: string; quantity: number }>(
      `SELECT l.product_id::text, p.sku, l.quantity FROM purchase_order_lines l
         JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
        WHERE l.org_id = $1 AND l.po_id = $2 FOR UPDATE OF l`,
      [orgId, id],
    )
  ).rows;
  const given = new Map((received ?? []).map((r) => [r.sku.toUpperCase(), r.quantity]));
  for (const sku of given.keys()) {
    if (!lines.some((l) => l.sku === sku)) throw new ToolInputError(`${sku} isn't on ${poRef(id)}. Its products are: ${lines.map((l) => l.sku).join(", ")}.`);
  }
  if (!(await moveStatus(tx, orgId, id, ["sent"], "status = 'received', received_at = now()"))) {
    throw new ToolInputError(`${poRef(id)} changed while confirming. Call get_purchase_order to see where it is.`);
  }
  const result = [];
  for (const l of lines) {
    const qty = given.get(l.sku) ?? l.quantity;
    if (qty < 0 || qty > PO_LIMITS.maxQuantity) throw new ToolInputError(`The received quantity for ${l.sku} must be 0 to ${PO_LIMITS.maxQuantity}.`);
    await tx.query("UPDATE purchase_order_lines SET received_qty = $4 WHERE org_id = $1 AND po_id = $2 AND product_id = $3", [orgId, id, l.product_id, qty]);
    if (qty > 0) {
      await tx.query(
        `INSERT INTO stock_movements (org_id, product_id, kind, quantity, reason, po_id, created_by)
         VALUES ($1, $2, 'receive', $3, $4, $5, $6)
         ON CONFLICT (org_id, po_id, product_id) WHERE po_id IS NOT NULL DO NOTHING`,
        [orgId, l.product_id, qty, `Delivery for ${poRef(id)}`, id, userId],
      );
    }
    result.push({ sku: l.sku, ordered: l.quantity, received: qty, short: Math.max(l.quantity - qty, 0) });
  }
  const short = result.filter((r) => r.short > 0);
  await activity(tx, orgId, id, "received", userId, short.length ? `Short: ${short.map((s) => `${s.sku} ${s.short}`).join(", ")}` : "Complete");
  return { po_id: id, po: poRef(id), status: "received" as const, lines: result };
}
