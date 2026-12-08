/**
 * The SQL behind the sales tools. Every query:
 * - is FIXED text written and reviewed here — the model never sends SQL;
 * - takes the company as parameter $1, filled from the verified token (never from input);
 * - is read-only.
 * Row-level security arrives in step 06 as a second guard; here the WHERE org_id = $1
 * in every query is the guard, and the tests check it.
 */
export interface Sql {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

// --------------------------------------------------------------- describe_schema

export interface SchemaDescription {
  tables: { table: string; columns: { name: string; type: string; nullable: boolean }[] }[];
  constraints: { table: string; name: string; kind: string; definition: string }[];
}

export async function describeSchema(db: Sql): Promise<SchemaDescription> {
  const cols = await db.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
    `SELECT table_name, column_name, data_type, is_nullable
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name <> 'schema_migrations'
      ORDER BY table_name, ordinal_position`,
  );
  const cons = await db.query<{ table: string; name: string; kind: string; definition: string }>(
    `SELECT c.conrelid::regclass::text AS table, c.conname AS name,
            CASE c.contype WHEN 'p' THEN 'primary key' WHEN 'f' THEN 'foreign key'
                           WHEN 'u' THEN 'unique' ELSE 'check' END AS kind,
            pg_get_constraintdef(c.oid) AS definition
       FROM pg_constraint c
      WHERE c.connamespace = 'public'::regnamespace AND c.contype IN ('p','f','u','c')
        AND c.conrelid::regclass::text <> 'schema_migrations'
      ORDER BY 1, 3, 2`,
  );
  const tables = new Map<string, SchemaDescription["tables"][number]>();
  for (const c of cols.rows) {
    if (!tables.has(c.table_name)) tables.set(c.table_name, { table: c.table_name, columns: [] });
    tables.get(c.table_name)!.columns.push({ name: c.column_name, type: c.data_type, nullable: c.is_nullable === "YES" });
  }
  return { tables: [...tables.values()], constraints: cons.rows };
}

// ------------------------------------------------------ answer_business_question

export const QUESTIONS = {
  monthly_revenue: "Revenue and number of orders per month",
  top_products: "Products that brought in the most revenue",
  best_customers: "Customers who spent the most",
  revenue_by_category: "Revenue per product category",
  revenue_by_city: "Revenue per customer city",
  average_order_value: "Average order value, number of orders and total revenue",
  repeat_customers: "Customers and how many orders each placed",
  largest_orders: "The biggest single orders",
  products_never_sold: "Products in the catalog with no sales",
  price_changes: "Products sold at a price different from today's list price",
} as const;
export type Question = keyof typeof QUESTIONS;

const LINE = "i.quantity * i.unit_price";

/** One fixed, parameterised query per question. $1 = company, $2 = row limit. */
const SQL: Record<Question, string> = {
  monthly_revenue: `
    SELECT to_char(o.order_date, 'YYYY-MM') AS month, count(DISTINCT o.order_id)::int AS orders,
           sum(${LINE})::numeric(14,2)::text AS revenue
      FROM orders o JOIN order_items i USING (org_id, order_id)
     WHERE o.org_id = $1 GROUP BY 1 ORDER BY 1`,
  top_products: `
    SELECT p.name AS product, sum(i.quantity)::int AS units, sum(${LINE})::numeric(14,2)::text AS revenue
      FROM order_items i JOIN products p USING (org_id, product_id)
     WHERE i.org_id = $1 GROUP BY p.name ORDER BY sum(${LINE}) DESC LIMIT $2`,
  best_customers: `
    SELECT c.name AS customer, c.city, count(DISTINCT o.order_id)::int AS orders,
           sum(${LINE})::numeric(14,2)::text AS revenue
      FROM customers c JOIN orders o USING (org_id, customer_id) JOIN order_items i USING (org_id, order_id)
     WHERE c.org_id = $1 GROUP BY c.name, c.city ORDER BY sum(${LINE}) DESC LIMIT $2`,
  revenue_by_category: `
    SELECT cat.name AS category, sum(${LINE})::numeric(14,2)::text AS revenue
      FROM order_items i JOIN products p USING (org_id, product_id)
      JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
     WHERE i.org_id = $1 GROUP BY cat.name ORDER BY sum(${LINE}) DESC`,
  revenue_by_city: `
    SELECT c.city, count(DISTINCT o.order_id)::int AS orders, sum(${LINE})::numeric(14,2)::text AS revenue
      FROM customers c JOIN orders o USING (org_id, customer_id) JOIN order_items i USING (org_id, order_id)
     WHERE c.org_id = $1 GROUP BY c.city ORDER BY sum(${LINE}) DESC`,
  average_order_value: `
    SELECT count(*)::int AS orders, sum(total)::numeric(14,2)::text AS revenue,
           avg(total)::numeric(14,2)::text AS average_order_value
      FROM (SELECT sum(${LINE}) AS total FROM order_items i WHERE i.org_id = $1 GROUP BY i.order_id) t`,
  repeat_customers: `
    SELECT c.name AS customer, count(o.order_id)::int AS orders
      FROM customers c LEFT JOIN orders o USING (org_id, customer_id)
     WHERE c.org_id = $1 GROUP BY c.name ORDER BY 2 DESC, 1 LIMIT $2`,
  largest_orders: `
    SELECT o.order_ref, o.order_date::text AS date, c.name AS customer, sum(${LINE})::numeric(14,2)::text AS total
      FROM orders o JOIN customers c USING (org_id, customer_id) JOIN order_items i USING (org_id, order_id)
     WHERE o.org_id = $1 GROUP BY o.order_ref, o.order_date, c.name ORDER BY sum(${LINE}) DESC LIMIT $2`,
  products_never_sold: `
    SELECT p.name AS product, p.list_price::text AS list_price
      FROM products p
     WHERE p.org_id = $1
       AND NOT EXISTS (SELECT 1 FROM order_items i WHERE i.org_id = p.org_id AND i.product_id = p.product_id)
     ORDER BY 1`,
  price_changes: `
    SELECT p.name AS product, p.list_price::text AS list_price,
           array_agg(DISTINCT i.unit_price::text ORDER BY i.unit_price::text) AS prices_sold_at
      FROM products p JOIN order_items i USING (org_id, product_id)
     WHERE p.org_id = $1 AND i.unit_price <> p.list_price
     GROUP BY p.name, p.list_price ORDER BY 1`,
};

export async function answerQuestion(db: Sql, orgId: string, question: Question, limit: number) {
  const text = SQL[question];
  const params = text.includes("$2") ? [orgId, limit] : [orgId];
  return (await db.query<Record<string, unknown>>(text, params)).rows;
}

// --------------------------------------------------------------- compare_designs

export const COMPARISONS = {
  customer_cities: "How many cities each customer has in the flat sheet vs the normalized design",
  revenue_by_category: "Revenue per category computed from the flat sheet vs the normalized tables",
  product_list: "The list of products according to the flat sheet vs the products table",
} as const;
export type Comparison = keyof typeof COMPARISONS;

export interface ComparisonResult {
  flat: Record<string, unknown>[];
  normalized: Record<string, unknown>[];
  anomalies: string[];
}

export async function compareDesigns(db: Sql, orgId: string, comparison: Comparison): Promise<ComparisonResult> {
  if (comparison === "customer_cities") {
    const flat = (
      await db.query<{ customer: string; cities: string[] }>(
        `SELECT customer_name AS customer, array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities
           FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name ORDER BY 1`,
        [orgId],
      )
    ).rows;
    const normalized = (
      await db.query(`SELECT name AS customer, city FROM customers WHERE org_id = $1 ORDER BY 1`, [orgId])
    ).rows;
    const anomalies = flat
      .filter((r) => r.cities.length > 1)
      .map(
        (r) =>
          `Update anomaly: the flat sheet lists ${r.customer} in ${r.cities.length} cities (${r.cities.join(", ")}) ` +
          `because the city is typed on every order row and was corrected on only some of them. ` +
          `In the normalized design the city is stored once, in customers.`,
      );
    return { flat, normalized, anomalies };
  }

  if (comparison === "revenue_by_category") {
    // The flat sheet can only be summed where a cell holds ONE number.
    const flat = (
      await db.query<{ category: string; revenue: string }>(
        `SELECT categories AS category, sum(unit_prices::numeric * quantities::numeric)::numeric(14,2)::text AS revenue
           FROM staging.flat_sales
          WHERE org_id = $1 AND unit_prices NOT LIKE '%,%'
          GROUP BY categories ORDER BY 1`,
        [orgId],
      )
    ).rows;
    const skipped = (
      await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = $1 AND unit_prices LIKE '%,%'`,
        [orgId],
      )
    ).rows[0]!.n;
    const normalized = await answerQuestion(db, orgId, "revenue_by_category", 0);
    const anomalies = skipped
      ? [
          `1NF problem: ${skipped} flat rows hold several products in one cell, so their sales can't be summed ` +
            `without splitting the cell first. The flat totals below are missing those sales; the normalized ones are complete.`,
        ]
      : [];
    return { flat, normalized, anomalies };
  }

  const flat = (
    await db.query<{ product: string }>(
      `SELECT DISTINCT products AS product FROM staging.flat_sales WHERE org_id = $1 ORDER BY 1`,
      [orgId],
    )
  ).rows;
  const normalized = (
    await db.query(`SELECT name AS product, list_price::text AS list_price FROM products WHERE org_id = $1 ORDER BY 1`, [orgId])
  ).rows;
  const lists = flat.filter((r) => r.product.includes(","));
  const anomalies = [
    ...lists.map((r) => `1NF problem: "${r.product}" looks like one product in the flat sheet but is several.`),
    "Insert anomaly: the flat sheet can't hold a product nobody has bought yet (every row needs an order); the products table can.",
  ];
  return { flat, normalized, anomalies };
}
