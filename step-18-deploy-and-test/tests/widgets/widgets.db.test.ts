/**
 * The DATA behind each screen, on a real Postgres (PGlite) as the connector role:
 * what each screen is given is the signed-in company's only, it stays small, and
 * the callbacks a widget makes (next page, regroup, place an order) are the same
 * tool queries the server already checks.
 */
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import type { SqlRunner } from "../../db/migrate-core.ts";
import { createOrder, forTenant, formOptions, getSalesSummary, listOrders } from "../../src/orders";
import type { Sql } from "../../src/sales";
import { asConnector } from "../../test-db/matrix.ts";
import { freshDatabase } from "../../test-db/setup.ts";

const A = "org_widget_a";
const B = "org_widget_b";
let db: SqlRunner;
let pglite: PGlite;
const as = <T>(org: string, fn: (tx: Sql) => Promise<T>) => asConnector(pglite, () => forTenant(db, org, fn));

beforeAll(async () => {
  ({ db, pglite } = await freshDatabase());
  await db.query("SELECT staging.copy_demo_company($1)", [A]);
  await db.query("SELECT staging.copy_demo_company($1)", [B]);
  await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Only In B', 'b@onlyinb.pk', 'Sukkur')", [B]);
  await db.query(
    "INSERT INTO products (org_id, name, category_id, list_price) SELECT $1, 'Secret Product B', category_id, 999 FROM categories WHERE org_id = $1 LIMIT 1",
    [B],
  );
}, 120_000);

describe("OrderForm data (open_order_form)", () => {
  it("lists this company's customers and products with prices", async () => {
    const form = await as(A, (tx) => formOptions(tx, A));
    expect(form.customers).toContain("Quetta Mart");
    expect(form.products).toContainEqual({ name: "Cooking Oil 5L", list_price: "3300.00" });
    expect(form.currency).toBe("PKR");
  });

  it("TENANT ISOLATION: never lists another company's customer or product", async () => {
    const a = await as(A, (tx) => formOptions(tx, A));
    expect(a.customers).not.toContain("Only In B");
    expect(a.products.map((p) => p.name)).not.toContain("Secret Product B");
    const b = await as(B, (tx) => formOptions(tx, B));
    expect(b.customers).toContain("Only In B");
  });

  it("…even with the company filter removed: RLS alone returns only A's rows", async () => {
    const names = await as(A, async (tx) => (await tx.query<{ name: string }>("SELECT name FROM customers")).rows.map((r) => r.name));
    expect(names).not.toContain("Only In B");
  });

  it("an unknown company gets empty menus (the form shows 'nothing to order yet')", async () => {
    expect(await as("org_nobody", (tx) => formOptions(tx, "org_nobody"))).toEqual({ customers: [], products: [], currency: "PKR" });
  });
});

describe("payloads stay small", () => {
  it("a full page of 25 orders is a few KB, far below the host's ~150,000-character cap", async () => {
    const page = await as(A, (tx) => listOrders(tx, A, { limit: 25 }));
    expect(page.orders).toHaveLength(25);
    expect(JSON.stringify({ ...page, currency: "PKR" }).length).toBeLessThan(8_000);
  });

  it("the sales summary is at most 25 groups, and says when it cut", async () => {
    const s = await as(A, (tx) => getSalesSummary(tx, A, { group_by: "customer" }));
    expect(s.rows.length).toBeLessThanOrEqual(25);
    expect(JSON.stringify(s).length).toBeLessThan(8_000);
  });

  it("the form's menus (200 customers and 200 products at most) stay small", async () => {
    const form = await as(A, (tx) => formOptions(tx, A));
    expect(JSON.stringify(form).length).toBeLessThan(30_000);
  });
});

describe("what the widgets call back", () => {
  it("OrdersTable 'Next page': repeating the filters with the cursor gives the next page, no overlap", async () => {
    const filters = { from: "2026-01-01", limit: 10 };
    const p1 = await as(A, (tx) => listOrders(tx, A, filters));
    const p2 = await as(A, (tx) => listOrders(tx, A, { ...filters, cursor: p1.next_cursor! }));
    const refs1 = new Set(p1.orders.map((o) => o.order_ref));
    expect(p2.orders.some((o) => refs1.has(o.order_ref))).toBe(false);
    expect(p2.orders.every((o) => o.date >= "2026-01-01")).toBe(true);
  });

  it("SalesChart regroup: each grouping gives the same total (month, product, customer)", async () => {
    const totals = [];
    for (const g of ["month", "product", "customer"] as const) totals.push((await as(A, (tx) => getSalesSummary(tx, A, { group_by: g }))).total_revenue);
    expect(new Set(totals).size).toBe(1);
  });

  it("OrderForm submit: the order the form places is shaped for the form's confirmation", async () => {
    const placed = await as(A, (tx) => createOrder(tx, A, { customer: "Quetta Mart", items: [{ product: "Sugar 5kg", quantity: 2 }] }));
    expect(placed).toMatchObject({ customer: "Quetta Mart", total: "1800.00", currency: "PKR" });
    expect(placed.order_ref).toMatch(/^SO-\d{8}-[0-9A-F]{4}$/);
    expect(placed.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("the form can't place an order for another company's customer (same refusal as a missing one)", async () => {
    const msg = (c: string) =>
      as(A, (tx) => createOrder(tx, A, { customer: c, items: [{ product: "Sugar 5kg", quantity: 1 }] })).then(
        () => "no error",
        (e: Error) => e.message,
      );
    expect(await msg("Only In B")).toBe((await msg("Nobody")).replace('"Nobody"', '"Only In B"'));
  });
});
