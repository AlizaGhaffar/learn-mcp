import { beforeAll, describe, expect, it } from "vitest";
import { type SqlRunner, migrate } from "../db/migrate-core.ts";
import { freshDatabase } from "./setup.ts";

let db: SqlRunner;
let applied: string[];
beforeAll(async () => {
  ({ db, applied } = await freshDatabase());
}, 60_000);

const one = async <T>(sql: string, params?: unknown[]) => (await db.query<T>(sql, params)).rows[0] as T;
const all = async <T>(sql: string, params?: unknown[]) => (await db.query<T>(sql, params)).rows;

describe("migrations", () => {
  it("apply in order on a fresh database and record each one", async () => {
    expect(applied).toEqual([
      "0001_flat_sales",
      "0002_first_normal_form",
      "0003_second_normal_form",
      "0004_third_normal_form",
      "0005_copy_demo_company",
      "0006_connector_role",
      "0007_row_level_security",
      "0008_tenants_and_settings",
      "0009_policies_pgvector",
      "0010_vector_indexes",
      "0011_company_playbook",
      "0012_imports",
      "0013_reports",
      "0014_billing",
    ]);
    const rows = await all<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version");
    expect(rows.map((r) => r.version)).toEqual(applied);
  });

  it("run only once: a second run applies nothing", async () => {
    expect(await migrate(db, [{ version: "0001_flat_sales", sql: "SELECT 1/0" }])).toEqual([]);
  });

  it("roll back a failing migration completely", async () => {
    await expect(
      migrate(db, [{ version: "9999_broken", sql: "CREATE TABLE half_made (x int); SELECT 1/0;" }]),
    ).rejects.toThrow(/9999_broken failed/);
    const t = await one<{ t: string | null }>("SELECT to_regclass('public.half_made')::text AS t");
    expect(t.t).toBeNull();
  });
});

describe("the flat spreadsheet (0001)", () => {
  it("holds a year of sales: 180 generated orders + 4 typed by hand", async () => {
    const r = await one<{ orders: string; first: string; last: string }>(
      `SELECT count(DISTINCT order_ref) AS orders, min(order_date)::text AS first, max(order_date)::text AS last
         FROM staging.flat_sales WHERE org_id = 'demo-company'`,
    );
    expect(Number(r.orders)).toBe(184);
    expect(r.first).toBe("2025-12-03");
    expect(r.last).toBe("2026-11-26"); // 1 Dec 2025 + 180 × 2 days
  });

  it("has cells with several products (breaks 1NF)", async () => {
    const r = await one<{ n: string }>("SELECT count(*) AS n FROM staging.flat_sales WHERE products LIKE '%,%'");
    expect(Number(r.n)).toBe(3);
  });
});

describe("the three anomalies of the flat design", () => {
  it("UPDATE anomaly: one customer, two cities", async () => {
    const rows = await all<{ city: string }>(
      `SELECT DISTINCT customer_city AS city FROM staging.flat_sales
        WHERE customer_email = 'orders@karachifoods.pk' ORDER BY 1`,
    );
    expect(rows.map((r) => r.city)).toEqual(["Hyderabad", "Karachi"]);
  });

  it("INSERT anomaly: a new product can't be recorded until someone buys it", async () => {
    // The sheet has no place for a product without an order: order_ref, date and customer are required.
    await expect(
      db.query(
        `INSERT INTO staging.flat_sales (line_no, org_id, products, categories, unit_prices, quantities)
         VALUES (9001, 'demo-company', 'Honey 500g', 'Spreads', '1200.00', '0')`,
      ),
    ).rejects.toThrow(/null value/);
  });

  it("DELETE anomaly: deleting saffron's only order deletes every fact about saffron", async () => {
    await db.exec("BEGIN");
    await db.query("DELETE FROM staging.flat_sales WHERE order_ref = 'SO-0904'");
    const r = await one<{ n: string }>("SELECT count(*) AS n FROM staging.flat_sales WHERE products LIKE '%Saffron%'");
    await db.exec("ROLLBACK"); // leave the data as it was for the other tests
    expect(Number(r.n)).toBe(0);
  });

  it("…while in 3NF the product survives without any order", async () => {
    const r = await one<{ name: string; list_price: string }>(
      "SELECT name, list_price::text FROM products WHERE org_id = 'demo-company' AND name = 'Saffron 1g'",
    );
    expect(r).toEqual({ name: "Saffron 1g", list_price: "950.00" });
  });
});

describe("normal forms", () => {
  it("1NF: every product sits in its own row with typed values", async () => {
    const r = await one<{ lists: string; rows: string }>(
      `SELECT count(*) FILTER (WHERE product_name LIKE '%,%') AS lists, count(*) AS rows FROM staging.sales_1nf`,
    );
    expect(Number(r.lists)).toBe(0);
    // every flat row becomes 1 row, except the 3 list rows (2 + 3 + 2 products)
    const flat = await one<{ n: string }>("SELECT count(*) AS n FROM staging.flat_sales");
    expect(Number(r.rows)).toBe(Number(flat.n) + 1 + 2 + 1);
  });

  it("2NF: order facts stored once per order, product facts once per product", async () => {
    const orders = await one<{ n: string }>("SELECT count(*) AS n FROM staging.orders_2nf");
    const products = await one<{ n: string }>("SELECT count(*) AS n FROM staging.products_2nf");
    expect(Number(orders.n)).toBe(184);
    expect(Number(products.n)).toBe(11);
  });

  it("3NF: each customer exists once, with ONE city (the latest)", async () => {
    const rows = await all<{ city: string }>(
      "SELECT city FROM customers WHERE org_id = 'demo-company' AND email = 'orders@karachifoods.pk'",
    );
    expect(rows).toHaveLength(1);
    expect(["Karachi", "Hyderabad"]).toContain(rows[0]!.city);
  });

  it("totals match: no sale was lost or doubled on the way from the sheet to 3NF", async () => {
    const flat = await one<{ total: string }>(
      "SELECT sum(unit_price * quantity)::numeric(14,2)::text AS total FROM staging.sales_1nf WHERE org_id = 'demo-company'",
    );
    const normal = await one<{ total: string }>(
      "SELECT sum(unit_price * quantity)::numeric(14,2)::text AS total FROM order_items WHERE org_id = 'demo-company'",
    );
    expect(normal.total).toBe(flat.total);
  });

  it("a copy on purpose: old orders keep the old cooking-oil price", async () => {
    const rows = await all<{ price: string }>(
      `SELECT DISTINCT i.unit_price::text AS price
         FROM order_items i JOIN products p USING (org_id, product_id)
        WHERE p.org_id = 'demo-company' AND p.name = 'Cooking Oil 5L' ORDER BY 1`,
    );
    expect(rows.map((r) => r.price)).toEqual(["3100.00", "3300.00"]);
    const p = await one<{ list_price: string }>(
      "SELECT list_price::text FROM products WHERE org_id = 'demo-company' AND name = 'Cooking Oil 5L'",
    );
    expect(p.list_price).toBe("3300.00");
  });
});

describe("the company is in every key", () => {
  it("an order can't point at another company's customer", async () => {
    await db.exec("BEGIN");
    await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ('other-co', 'X', 'x@other.pk', 'Sukkur')");
    const other = await one<{ customer_id: number }>("SELECT customer_id FROM customers WHERE org_id = 'other-co'");
    const attempt = db.query(
      "INSERT INTO orders (org_id, order_ref, customer_id, order_date) VALUES ('demo-company', 'SO-EVIL', $1, CURRENT_DATE)",
      [other.customer_id],
    );
    await expect(attempt).rejects.toThrow(/foreign key/);
    await db.exec("ROLLBACK");
  });

  it("constraints refuse bad data: zero quantity, negative price, bad email", async () => {
    for (const sql of [
      "UPDATE order_items SET quantity = 0 WHERE org_id = 'demo-company'",
      "UPDATE products SET list_price = -1 WHERE org_id = 'demo-company'",
      "UPDATE customers SET email = 'not-an-email' WHERE org_id = 'demo-company'",
    ]) {
      await expect(db.query(sql)).rejects.toThrow(/check constraint/);
    }
  });
});

describe("copy_demo_company (seed)", () => {
  it("copies the demo sales into a real company, with its own ids, and is safe to run twice", async () => {
    await db.query("SELECT staging.copy_demo_company($1)", ["org_aliza"]);
    await db.query("SELECT staging.copy_demo_company($1)", ["org_aliza"]);
    const count = async (table: string, org: string) =>
      Number((await one<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE org_id = $1`, [org])).n);
    for (const t of ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales"]) {
      expect(await count(t, "org_aliza")).toBe(await count(t, "demo-company"));
    }
  });

  it("refuses an empty company id or the demo company itself", async () => {
    await expect(db.query("SELECT staging.copy_demo_company($1)", [""])).rejects.toThrow(/real company id/);
    await expect(db.query("SELECT staging.copy_demo_company($1)", ["demo-company"])).rejects.toThrow(/real company id/);
  });
});
