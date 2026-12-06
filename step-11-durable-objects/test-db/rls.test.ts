import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import type { SqlRunner } from "../db/migrate-core.ts";
import { ToolInputError, createOrder, forTenant, getSalesSummary, listOrders } from "../src/orders";
import type { Sql } from "../src/sales";
import { TABLES, asConnector, dataMatrix } from "./matrix.ts";
import { freshDatabase } from "./setup.ts";

let db: SqlRunner;
let pglite: PGlite;
const A = "org_a";
const B = "org_b";
const B_ONLY = "Only In B";

beforeAll(async () => {
  ({ db, pglite } = await freshDatabase());
  // Two real companies with the demo sales (as the owner, like `npm run db:seed`),
  // and one customer that only company B has.
  await db.query("SELECT staging.copy_demo_company($1)", [A]);
  await db.query("SELECT staging.copy_demo_company($1)", [B]);
  await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, 'b@onlyinb.pk', 'Sukkur')", [B, B_ONLY]);
}, 60_000);

const asA = <T>(fn: (tx: Sql) => Promise<T>) => asConnector(pglite, () => forTenant(db, A, fn));

describe("the connector role (least privilege)", () => {
  it("has no BYPASSRLS, no superuser, can't create roles or databases", async () => {
    const r = (
      await db.query<Record<string, boolean>>(
        "SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'stockroom_app'",
      )
    ).rows[0];
    expect(r).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false });
  });

  it.each([
    ["create a table", "CREATE TABLE sneaky (x int)"],
    ["change a table", "ALTER TABLE orders ADD COLUMN sneaky int"],
    ["drop a table", "DROP TABLE order_items"],
    ["TRUNCATE (which skips row-level security)", "TRUNCATE orders CASCADE"],
    ["read the migration log", "SELECT * FROM schema_migrations"],
    ["read the 1NF working table", "SELECT * FROM staging.sales_1nf"],
    ["run the owner's demo-copy function", "SELECT staging.copy_demo_company('org_x')"],
  ])("can't %s", async (_what, sql) => {
    await expect(asA((tx) => tx.query(sql))).rejects.toThrow(/permission denied|must be owner/);
  });

  it("no SECURITY DEFINER functions and no views it could read around RLS (lesson 19.10)", async () => {
    const definers = await db.query(
      "SELECT proname FROM pg_proc WHERE prosecdef AND pronamespace IN ('public'::regnamespace, 'staging'::regnamespace)",
    );
    expect(definers.rows).toEqual([]);
    const views = await db.query(
      "SELECT relname FROM pg_class WHERE relkind IN ('v','m') AND relnamespace IN ('public'::regnamespace, 'staging'::regnamespace)",
    );
    expect(views.rows).toEqual([]);
  });
});

describe("row-level security", () => {
  it("is ENABLED and FORCED on every business table", async () => {
    const rows = (
      await db.query<{ t: string; on: boolean; forced: boolean }>(
        `SELECT c.oid::regclass::text AS t, c.relrowsecurity AS on, c.relforcerowsecurity AS forced
           FROM pg_class c WHERE c.oid::regclass::text = ANY($1)`,
        [[...TABLES]],
      )
    ).rows;
    expect(rows).toHaveLength(TABLES.length);
    for (const r of rows) expect([r.t, r.on, r.forced]).toEqual([r.t, true, true]);
  });

  it("set_config(..., true) is local: after COMMIT the company is gone", async () => {
    await asA(async () => {});
    const left = (await db.query<{ v: string | null }>("SELECT current_setting('app.tenant_id', true) AS v")).rows[0]!.v;
    expect(left === null || left === "").toBe(true);
  });
});

describe("DATA MATRIX: company A against every table and tool", () => {
  it("finds nothing of company B, and A still sees its own data", async () => {
    expect(await dataMatrix(db, pglite, A, B, { otherOnlyCustomer: B_ONLY })).toEqual([]);
  });

  it("…and the same the other way round", async () => {
    await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Only In A', 'a@onlyina.pk', 'Gilgit')", [A]);
    expect(await dataMatrix(db, pglite, B, A, { otherOnlyCustomer: "Only In A" })).toEqual([]);
  });
});

describe("PLANTED BUGS the matrix must catch (lesson 19.12)", () => {
  it("bug 1, a tool query with NO WHERE clause: RLS still returns only company A's rows", async () => {
    // The bug: `SELECT name FROM customers` with the company filter forgotten.
    const names = await asA(async (tx) => (await tx.query<{ name: string }>("SELECT name FROM customers")).rows.map((r) => r.name));
    expect(names.length).toBeGreaterThan(0);
    expect(names).not.toContain(B_ONLY); // caught by the second guard
  });

  it("bug 2, a policy whose WITH CHECK doesn't check the company: the matrix reports the write leak", async () => {
    // Note: in Postgres a FOR ALL policy WITHOUT a WITH CHECK reuses its USING
    // check, so the realistic bug is a WITH CHECK that lets anything through.
    await db.exec(`
      DROP POLICY tenant_isolation ON customers;
      CREATE POLICY tenant_isolation ON customers TO stockroom_app
        USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (true);`);
    try {
      const found = await dataMatrix(db, pglite, A, B, { otherOnlyCustomer: B_ONLY });
      expect(found).toContain(`customers: can insert a row for ${B}`);
      // Moving an EXISTING customer to B is still refused, by the composite
      // foreign key (orders still point at it as company A): the company in
      // every key (step 05) is a third guard. The new-row insert is the leak.
    } finally {
      await db.exec(`
        DELETE FROM customers WHERE email = 'p@planted.pk';
        DROP POLICY tenant_isolation ON customers;
        CREATE POLICY tenant_isolation ON customers TO stockroom_app
          USING (org_id = current_setting('app.tenant_id', true))
          WITH CHECK (org_id = current_setting('app.tenant_id', true));`);
    }
    expect(await dataMatrix(db, pglite, A, B, { otherOnlyCustomer: B_ONLY })).toEqual([]); // fixed again
  });

  it("bug 3, a query OUTSIDE forTenant: it fails closed, and the matrix reports the broken tool", async () => {
    const found = await dataMatrix(db, pglite, A, B, { otherOnlyCustomer: B_ONLY, outsideForTenant: true });
    expect(found).toContain("list_orders: returns none of my own orders");
    expect(found.join(" ")).not.toMatch(/shows org_b/); // no leak, just no data
  });
});

describe("list_orders", () => {
  it("pages through all of A's orders with a cursor, newest first, no duplicates", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await asA((tx) => listOrders(tx, A, { limit: 25, cursor }));
      seen.push(...page.orders.map((o) => o.order_ref));
      cursor = page.next_cursor ?? undefined;
      pages++;
    } while (cursor && pages < 20);
    expect(seen).toHaveLength(184);
    expect(new Set(seen).size).toBe(184);
    expect(pages).toBe(8); // 184 / 25 → 8 pages
  });

  it("filters by date range, customer and product", async () => {
    const r = await asA((tx) =>
      listOrders(tx, A, { from: "2026-03-01", to: "2026-03-31", customer: "QUETTA MART", product: "basmati rice 5kg", limit: 25 }),
    );
    expect(r.orders.length).toBeGreaterThan(0);
    for (const o of r.orders) {
      expect(o.customer).toBe("Quetta Mart");
      expect(o.date >= "2026-03-01" && o.date <= "2026-03-31").toBe(true);
    }
  });

  it("refuses a forged cursor with a recoverable message", async () => {
    await expect(asA((tx) => listOrders(tx, A, { limit: 5, cursor: "not-a-cursor" }))).rejects.toThrow(ToolInputError);
  });
});

describe("get_sales_summary", () => {
  it("totals by month (12 months), product and customer; never more than 25 rows", async () => {
    const m = await asA((tx) => getSalesSummary(tx, A, { group_by: "month" }));
    expect(m.rows).toHaveLength(12);
    expect(m.total_revenue).toBe("3202740.00");
    const p = await asA((tx) => getSalesSummary(tx, A, { group_by: "product" }));
    expect(p.rows[0]!.group).toBe("Cooking Oil 5L");
    expect(p.rows.length).toBeLessThanOrEqual(25);
  });
});

describe("create_order", () => {
  it("writes the order and its lines in one transaction, copying today's list price", async () => {
    const r = await asA((tx) =>
      createOrder(tx, A, { customer: "Quetta Mart", items: [{ product: "Cooking Oil 5L", quantity: 2 }, { product: "Sugar 5kg", quantity: 1 }] }),
    );
    expect(r.lines).toEqual([
      { product: "Cooking Oil 5L", quantity: 2, unit_price: "3300.00" },
      { product: "Sugar 5kg", quantity: 1, unit_price: "900.00" },
    ]);
    expect(r.total).toBe("7500.00");
    const listed = await asA((tx) => listOrders(tx, A, { limit: 1 }));
    expect(listed.orders[0]!.order_ref).toBe(r.order_ref);
  });

  it("all or nothing: a failing line leaves no half-made order", async () => {
    const before = await asA(async (tx) => (await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM orders")).rows[0]!.n);
    await expect(
      asA((tx) => createOrder(tx, A, { customer: "Quetta Mart", items: [{ product: "Sugar 5kg", quantity: 0 }] })),
    ).rejects.toThrow(/check constraint/);
    const after = await asA(async (tx) => (await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM orders")).rows[0]!.n);
    expect(after).toBe(before);
  });

  it("the same 'not found' for a missing customer and another company's customer", async () => {
    const errorOf = (customer: string) =>
      asA((tx) => createOrder(tx, A, { customer, items: [{ product: "Sugar 5kg", quantity: 1 }] })).then(
        () => "no error",
        (e: Error) => e.message,
      );
    const missing = await errorOf("Nobody");
    const theirs = await errorOf(B_ONLY);
    expect(missing).toMatch(/No customer "Nobody" was found in your company/);
    expect(theirs).toBe(missing.replace('"Nobody"', `"${B_ONLY}"`));
  });

  it("refuses unknown products and duplicates with recoverable messages", async () => {
    await expect(asA((tx) => createOrder(tx, A, { customer: "Quetta Mart", items: [{ product: "Gold Bar", quantity: 1 }] }))).rejects.toThrow(/No product named "Gold Bar"/);
    await expect(
      asA((tx) => createOrder(tx, A, { customer: "Quetta Mart", items: [{ product: "Sugar 5kg", quantity: 1 }, { product: "sugar 5KG", quantity: 2 }] })),
    ).rejects.toThrow(/only once per order/);
  });
});
