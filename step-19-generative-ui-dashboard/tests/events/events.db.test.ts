/**
 * Step 15 — the month total behind sales.threshold_reached, on real Postgres (PGlite),
 * read through the connector role under row-level security.
 */
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import type { SqlRunner } from "../../db/migrate-core.ts";
import { freshDatabase } from "../../test-db/setup.ts";
import { monthAndThreshold } from "../../src/events";
import { forTenant } from "../../src/orders";

const A = "orgAshared000000000000000000000";
const C = "orgCshared000000000000000000000";
let shared: { db: SqlRunner; pglite: PGlite };

async function as<T>(orgId: string, fn: (tx: Parameters<Parameters<typeof forTenant>[2]>[0]) => Promise<T>): Promise<T> {
  await shared.pglite.exec("SET ROLE stockroom_app");
  try {
    return await forTenant(shared.db, orgId, fn);
  } finally {
    await shared.pglite.exec("RESET ROLE");
  }
}

beforeAll(async () => {
  shared = await freshDatabase();
  await shared.db.query("SELECT staging.copy_demo_company($1)", [A]);
  await shared.db.query("SELECT staging.copy_demo_company($1)", [C]);
}, 120_000);

describe("this month's total and the company's threshold", () => {
  it("adds up the month's order lines, and reads the threshold (0 when never set)", async () => {
    const m = await as(A, (tx) => monthAndThreshold(tx, A, "2026-07"));
    const direct = await as(A, (tx) =>
      tx.query<{ t: string }>(
        `SELECT COALESCE(sum(i.quantity * i.unit_price), 0)::numeric(14,2)::text AS t
           FROM orders o JOIN order_items i USING (org_id, order_id)
          WHERE o.order_date >= '2026-07-01' AND o.order_date < '2026-08-01'`,
      ),
    );
    expect(m.total).toBe(direct.rows[0]!.t);
    expect(Number(m.total)).toBeGreaterThan(0);
    expect(m.threshold).toBe("0.00");
  });

  it("TENANT ISOLATION: C's extra order never counts toward A's month, even when C names A", async () => {
    const before = await as(A, (tx) => monthAndThreshold(tx, A, "2026-07"));
    await as(C, (tx) =>
      tx.query(
        `WITH o AS (INSERT INTO orders (org_id, order_ref, customer_id, order_date)
                    SELECT $1, 'ONLY-C-EV', customer_id, DATE '2026-07-15' FROM customers WHERE org_id = $1 LIMIT 1 RETURNING order_id)
         INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, o.order_id, p.product_id, 1000, 999 FROM o, products p WHERE p.org_id = $1 LIMIT 1`,
        [C],
      ),
    );
    expect(await as(A, (tx) => monthAndThreshold(tx, A, "2026-07"))).toEqual(before);
    expect((await as(C, (tx) => monthAndThreshold(tx, A, "2026-07"))).total).toBe("0.00"); // RLS hides A from C
  });
});
