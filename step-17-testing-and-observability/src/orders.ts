import type { Sql } from "./sales";
import { span } from "./trace";

// =============================================================================
// Step 06: one company per TRANSACTION (book lesson 19.9) and three new tools.
// =============================================================================

/**
 * Runs `fn` inside ONE transaction with the company set for row-level security:
 *   BEGIN → set_config('app.tenant_id', $1, true) → fn → COMMIT (or ROLLBACK)
 * The third argument `true` makes the setting LOCAL to this transaction, so a
 * pooled connection (Hyperdrive) never carries one call's company into the next.
 * The company is a parameter ($1), never pasted into the SQL text.
 * Every tool runs its queries through this helper.
 */
export async function forTenant<T>(db: Sql, orgId: string, fn: (tx: Sql) => Promise<T>): Promise<T> {
  if (!orgId) throw new Error("forTenant needs the company from the verified token");
  // Step 17: one span per transaction (its time, and whether it rolled back).
  return span("db.tx", () => inTransaction(db, orgId, fn));
}

async function inTransaction<T>(db: Sql, orgId: string, fn: (tx: Sql) => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  }
}

/** An error the model can act on: shown to it as a tool error, never a crash. */
export class ToolInputError extends Error {}

// ------------------------------------------------------------------ list_orders

export interface ListOrdersInput {
  from?: string | undefined; // YYYY-MM-DD, inclusive
  to?: string | undefined; // YYYY-MM-DD, inclusive
  customer?: string | undefined; // customer name or email, exact, case-insensitive
  product?: string | undefined; // product name, exact, case-insensitive
  cursor?: string | undefined; // from the previous page's next_cursor
  limit: number; // 1–25
}

interface OrderRow {
  order_id: number;
  order_ref: string;
  date: string;
  customer: string;
  lines: number;
  total: string;
}

/** Keyset cursor: the (date, id) of the last row, so page 50 is as fast as page 1. */
const encodeCursor = (date: string, id: number) => btoa(`${date}|${id}`).replace(/=+$/, "");

function decodeCursor(cursor: string): { date: string; id: number } {
  let decoded = "";
  try {
    decoded = atob(cursor);
  } catch {
    /* handled below */
  }
  const [date, id] = decoded.split("|");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !id || !/^\d+$/.test(id)) {
    throw new ToolInputError("That cursor isn't valid. Call list_orders again without a cursor to start from the newest orders.");
  }
  return { date, id: Number(id) };
}

export async function listOrders(tx: Sql, orgId: string, input: ListOrdersInput) {
  const after = input.cursor ? decodeCursor(input.cursor) : null;
  const { rows } = await tx.query<OrderRow>(
    `SELECT o.order_id, o.order_ref, o.order_date::text AS date, c.name AS customer,
            count(i.product_id)::int AS lines, sum(i.quantity * i.unit_price)::numeric(14,2)::text AS total
       FROM orders o
       JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1
        AND ($2::date IS NULL OR o.order_date >= $2::date)
        AND ($3::date IS NULL OR o.order_date <= $3::date)
        AND ($4::text IS NULL OR lower(c.name) = lower($4) OR lower(c.email) = lower($4))
        AND ($5::text IS NULL OR EXISTS (
              SELECT 1 FROM order_items fi JOIN products fp USING (org_id, product_id)
               WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id AND lower(fp.name) = lower($5)))
        AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
      GROUP BY o.order_id, o.order_ref, o.order_date, c.name
      ORDER BY o.order_date DESC, o.order_id DESC
      LIMIT $8`,
    [
      orgId,
      input.from ?? null,
      input.to ?? null,
      input.customer ?? null,
      input.product ?? null,
      after?.date ?? null,
      after?.id ?? 0,
      input.limit + 1,
    ],
  );
  // We asked for ONE extra row: if it came back, there is a next page.
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  return {
    orders: page.map(({ order_id: _id, ...rest }) => rest),
    next_cursor: rows.length > input.limit && last ? encodeCursor(last.date, last.order_id) : null,
  };
}

// ------------------------------------------------------------ get_sales_summary

export const GROUPINGS = ["month", "product", "customer"] as const;
export type Grouping = (typeof GROUPINGS)[number];

/** The only SQL fragments a grouping can add. Chosen by name, never built from input. */
const GROUP_SQL: Record<Grouping, { key: string; join: string; order: string }> = {
  month: { key: "to_char(o.order_date, 'YYYY-MM')", join: "", order: "1" },
  product: {
    key: "p.name",
    join: "JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id",
    order: "sum(i.quantity * i.unit_price) DESC",
  },
  customer: {
    key: "c.name",
    join: "JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id",
    order: "sum(i.quantity * i.unit_price) DESC",
  },
};

export async function getSalesSummary(
  tx: Sql,
  orgId: string,
  input: { group_by: Grouping; from?: string | undefined; to?: string | undefined },
) {
  const g = GROUP_SQL[input.group_by];
  const { rows } = await tx.query<{ group: string; orders: number; units: number; revenue: string }>(
    `SELECT ${g.key} AS "group", count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units,
            sum(i.quantity * i.unit_price)::numeric(14,2)::text AS revenue
       FROM orders o
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       ${g.join}
      WHERE o.org_id = $1
        AND ($2::date IS NULL OR o.order_date >= $2::date)
        AND ($3::date IS NULL OR o.order_date <= $3::date)
      GROUP BY 1
      ORDER BY ${g.order}
      LIMIT 25`,
    [orgId, input.from ?? null, input.to ?? null],
  );
  const total = rows.reduce((t, r) => t + Number(r.revenue), 0);
  return {
    group_by: input.group_by,
    currency: "PKR",
    rows,
    total_revenue: total.toFixed(2),
    // Never more than 25 rows in the model's context; say so when cut.
    truncated: rows.length === 25,
  };
}

// ------------------------------------------------------------------ create_order

export interface CreateOrderInput {
  customer: string; // name or email
  items: { product: string; quantity: number }[];
  order_date?: string | undefined;
  /**
   * Step 12: a FIXED order ref chosen by the caller (the bulk import uses one per CSV row).
   * The (org_id, order_ref) unique key then makes a second insert of the same row fail
   * instead of creating a duplicate order. Tools leave it out and get a random ref.
   */
  order_ref?: string | undefined;
}

export async function createOrder(tx: Sql, orgId: string, input: CreateOrderInput) {
  const customers = (
    await tx.query<{ customer_id: number; name: string }>(
      `SELECT customer_id, name FROM customers
        WHERE org_id = $1 AND (lower(name) = lower($2) OR lower(email) = lower($2))`,
      [orgId, input.customer],
    )
  ).rows;
  // The SAME message whether the customer doesn't exist or belongs to another
  // company, so an error never confirms that another company's row exists.
  if (customers.length !== 1) {
    throw new ToolInputError(
      `No customer "${input.customer}" was found in your company. Use get_sales_summary (group_by customer) to see customer names, then try again.`,
    );
  }
  const customer = customers[0]!;

  const names = input.items.map((i) => i.product.toLowerCase());
  if (new Set(names).size !== names.length) {
    throw new ToolInputError("Each product may appear only once per order. Combine the quantities and try again.");
  }
  const products = (
    await tx.query<{ product_id: number; name: string; list_price: string }>(
      `SELECT product_id, name, list_price::text AS list_price
         FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])`,
      [orgId, names],
    )
  ).rows;
  const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));
  const missing = input.items.filter((i) => !byName.has(i.product.toLowerCase()));
  if (missing.length) {
    throw new ToolInputError(
      `No product named ${missing.map((m) => `"${m.product}"`).join(", ")} was found in your company. ` +
        `Use get_sales_summary (group_by product) to see product names, then try again.`,
    );
  }

  // A readable order ref, unique per company: SO-20261201-7K3Q.
  const day = (input.order_date ?? new Date().toISOString().slice(0, 10)).replaceAll("-", "");
  const ref = input.order_ref ?? `SO-${day}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
  const order = (
    await tx.query<{ order_id: number; date: string }>(
      `INSERT INTO orders (org_id, order_ref, customer_id, order_date)
       VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE))
       RETURNING order_id, order_date::text AS date`,
      [orgId, ref, customer.customer_id, input.order_date ?? null],
    )
  ).rows[0]!;

  // unit_price = today's list price, COPIED on purpose (step 05): this order
  // keeps the price it was sold at even if the catalog changes later.
  const lines: { product: string; quantity: number; unit_price: string }[] = [];
  for (const item of input.items) {
    const p = byName.get(item.product.toLowerCase())!;
    await tx.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5)`,
      [orgId, order.order_id, p.product_id, item.quantity, p.list_price],
    );
    lines.push({ product: p.name, quantity: item.quantity, unit_price: p.list_price });
  }
  const total = lines.reduce((t, l) => t + l.quantity * Number(l.unit_price), 0);
  return { order_ref: ref, date: order.date, customer: customer.name, lines, total: total.toFixed(2), currency: "PKR" };
}

// ------------------------------------------------------------------ open_order_form

/**
 * What the order-entry screen needs to fill its menus: this company's customers and
 * products (names and today's list prices). At most 200 of each, to keep the payload small.
 */
export async function formOptions(tx: Sql, orgId: string) {
  const customers = (
    await tx.query<{ name: string }>("SELECT name FROM customers WHERE org_id = $1 ORDER BY name LIMIT 200", [orgId])
  ).rows.map((r) => r.name);
  const products = (
    await tx.query<{ name: string; list_price: string }>(
      "SELECT name, list_price::text AS list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT 200",
      [orgId],
    )
  ).rows;
  return { customers, products, currency: "PKR" };
}
