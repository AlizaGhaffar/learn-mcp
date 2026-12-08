/**
 * Step 19: the dashboard's DATA on a real Postgres (PGlite) as the connector role.
 * Every panel is filled for the signed-in company only.
 */
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import type { SqlRunner } from "../../db/migrate-core.ts";
import { buildDashboard } from "../../src/dashboard";
import { forTenant } from "../../src/orders";
import type { Sql } from "../../src/sales";
import { asConnector } from "../../test-db/matrix.ts";
import { freshDatabase } from "../../test-db/setup.ts";

const A = "org_dash_a";
const B = "org_dash_b";
const TODAY = "2026-12-08";
let db: SqlRunner;
let pglite: PGlite;
const as = <T>(org: string, fn: (tx: Sql) => Promise<T>) => asConnector(pglite, () => forTenant(db, org, fn));
const ALL = { title: "Everything", from: "2000-01-01", to: "2099-12-31" };

beforeAll(async () => {
  ({ db, pglite } = await freshDatabase());
  await db.query("SELECT staging.copy_demo_company($1)", [A]);
  await db.query("SELECT staging.copy_demo_company($1)", [B]);
  // A huge order and a customer that exist ONLY in B, to see whether they leak into A.
  await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Only In B', 'b@onlyinb.pk', 'Sukkur')", [B]);
  await db.query(
    `INSERT INTO orders (org_id, order_ref, order_date, customer_id)
     SELECT $1, 'SO-ONLY-B', DATE '2026-11-15', customer_id FROM customers WHERE org_id = $1 AND name = 'Only In B'`,
    [B],
  );
  await db.query(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, o.order_id, p.product_id, 1000, 9999 FROM orders o, products p
      WHERE o.org_id = $1 AND o.order_ref = 'SO-ONLY-B' AND p.org_id = $1 LIMIT 1`,
    [B],
  );
}, 120_000);

describe("dashboard panels (live data)", () => {
  it("fills every chosen panel, in the order chosen", async () => {
    const d = await as(A, (tx) =>
      buildDashboard(tx, A, { ...ALL, panels: [{ type: "kpis" }, { type: "trend" }, { type: "breakdown", by: "customer", top: 3 }, { type: "recent_orders", limit: 4 }, { type: "forecast", months: 2 }] }, TODAY),
    );
    expect(d.panels.map((p) => p.type)).toEqual(["kpis", "trend", "breakdown", "recent_orders", "forecast"]);
    const [kpis, trend, top, recent, forecast] = d.panels;
    if (kpis?.type !== "kpis" || trend?.type !== "trend" || top?.type !== "breakdown" || recent?.type !== "recent_orders" || forecast?.type !== "forecast") throw new Error("shape");
    expect(kpis.data.orders).toBeGreaterThan(0);
    expect(trend.data.length).toBeGreaterThan(0);
    expect(top.data).toHaveLength(3);
    expect(recent.data).toHaveLength(4);
    expect(forecast.data).toHaveLength(2);
    expect(forecast.data[0]?.month).toBe("2026-12");
  });

  it("the period defaults to this year so far", async () => {
    const d = await as(A, (tx) => buildDashboard(tx, A, { title: "This year", panels: [{ type: "kpis" }] }, TODAY));
    expect([d.from, d.to]).toEqual(["2026-01-01", TODAY]);
  });

  it("refuses a period that ends before it starts, with a clear message", async () => {
    await expect(as(A, (tx) => buildDashboard(tx, A, { title: "Bad", from: "2026-12-01", to: "2026-01-01", panels: [{ type: "kpis" }] }, TODAY))).rejects.toThrow(/starts after it ends/);
  });
});

describe("TENANT ISOLATION", () => {
  it("B's huge order changes B's numbers and never A's", async () => {
    const panels = [{ type: "kpis" as const }, { type: "breakdown" as const, by: "customer" as const, top: 10 }, { type: "recent_orders" as const, limit: 10 }];
    const a = await as(A, (tx) => buildDashboard(tx, A, { ...ALL, panels }, TODAY));
    const b = await as(B, (tx) => buildDashboard(tx, B, { ...ALL, panels }, TODAY));
    const rev = (d: typeof a) => (d.panels[0]?.type === "kpis" ? Number(d.panels[0].data.revenue) : NaN);
    expect(rev(b) - rev(a)).toBe(1000 * 9999);
    expect(JSON.stringify(a)).not.toContain("Only In B");
    expect(JSON.stringify(a)).not.toContain("SO-ONLY-B");
    expect(JSON.stringify(b)).toContain("Only In B");
  });

  it("a company with no data gets empty panels, not someone else's", async () => {
    const d = await as("org_nobody", (tx) => buildDashboard(tx, "org_nobody", { ...ALL, panels: [{ type: "kpis" }, { type: "trend" }] }, TODAY));
    expect(d.panels[0]?.type === "kpis" && d.panels[0].data.orders).toBe(0);
    expect(d.panels[1]?.type === "trend" && d.panels[1].data).toEqual([]);
  });

  it("…and with the company filter wrong on purpose, row-level security still returns only A's rows", async () => {
    // Asking for B's id while the transaction is set to A: RLS hides every B row.
    const d = await as(A, (tx) => buildDashboard(tx, B, { ...ALL, panels: [{ type: "kpis" }] }, TODAY));
    expect(d.panels[0]?.type === "kpis" && d.panels[0].data.orders).toBe(0);
  });
});
