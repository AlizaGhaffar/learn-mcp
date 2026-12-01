import type { PGlite } from "@electric-sql/pglite";
import type { SqlRunner } from "../db/migrate-core.ts";
import { forTenant, getSalesSummary, listOrders } from "../src/orders";
import { type Sql, answerQuestion } from "../src/sales";

/**
 * The DATA MATRIX (book lesson 19.12): act as company `me` — through the
 * connector role, exactly like the Worker — against every business table and
 * every tool, and report anything that reaches company `other`.
 * An empty list means the data stays apart.
 */
export const TABLES = ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales"] as const;

/** Run `fn` as the connector role (stockroom_app), as the Worker does. */
export async function asConnector<T>(pglite: PGlite, fn: () => Promise<T>): Promise<T> {
  await pglite.exec("SET ROLE stockroom_app");
  try {
    return await fn();
  } finally {
    await pglite.exec("RESET ROLE");
  }
}

const n = async (db: Sql, sql: string, params?: unknown[]) =>
  Number((await db.query<{ n: string | number }>(sql, params)).rows[0]?.n ?? 0);

/** Try a statement inside a savepoint; returns true if Postgres refused it. */
async function refused(db: Sql, sql: string, params?: unknown[]): Promise<boolean> {
  await db.query("SAVEPOINT probe");
  try {
    await db.query(sql, params);
    await db.query("RELEASE SAVEPOINT probe");
    return false;
  } catch {
    await db.query("ROLLBACK TO SAVEPOINT probe");
    return true;
  }
}

export async function dataMatrix(
  db: SqlRunner,
  pglite: PGlite,
  me: string,
  other: string,
  opts: { otherOnlyCustomer: string; outsideForTenant?: boolean } = { otherOnlyCustomer: "" },
): Promise<string[]> {
  const v: string[] = [];
  await asConnector(pglite, async () => {
    // 1. Tables: see own rows, none of the other company's, can't write or delete theirs.
    for (const t of TABLES) {
      await forTenant(db, me, async (tx) => {
        if ((await n(tx, `SELECT count(*) AS n FROM ${t} WHERE org_id = $1`, [other])) > 0) v.push(`${t}: reads ${other}'s rows`);
        if ((await n(tx, `SELECT count(*) AS n FROM ${t} WHERE org_id <> $1`, [me])) > 0) v.push(`${t}: reads rows of another company`);
        if ((await n(tx, `SELECT count(*) AS n FROM ${t}`)) === 0) v.push(`${t}: can't see its own rows`);
        if (!(await refused(tx, `UPDATE ${t} SET org_id = $1 WHERE org_id = $2`, [other, me])))
          v.push(`${t}: can move its rows into ${other}`);
        const deleted = await tx.query(`DELETE FROM ${t} WHERE org_id = $1 RETURNING 1`, [other]).catch(() => ({ rows: [] }));
        if (deleted.rows.length > 0) v.push(`${t}: can delete ${other}'s rows`);
      }).catch((e: Error) => v.push(`${t}: matrix error ${e.message}`));
    }
    await forTenant(db, me, async (tx) => {
      if (!(await refused(tx, "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Planted', 'p@planted.pk', 'X')", [other])))
        v.push(`customers: can insert a row for ${other}`);
      // roll back anything a broken policy let through
      await tx.query("SELECT 1");
    });
    await db.query("ROLLBACK").catch(() => {});

    // 2. No company set → nothing (fails closed).
    for (const t of TABLES) {
      if ((await n(db, `SELECT count(*) AS n FROM ${t}`)) > 0) v.push(`${t}: rows visible with NO company set`);
    }

    // 3. Tools: only own data, and still useful.
    const runTool = <T>(fn: (tx: Sql) => Promise<T>) =>
      opts.outsideForTenant ? fn(db) : forTenant(db, me, fn);
    const orders = await runTool((tx) => listOrders(tx, me, { limit: 25 }));
    if (orders.orders.length === 0) v.push("list_orders: returns none of my own orders");
    const byCustomer = await runTool((tx) => getSalesSummary(tx, me, { group_by: "customer" }));
    if (byCustomer.rows.some((r) => r.group === opts.otherOnlyCustomer)) v.push(`get_sales_summary: shows ${other}'s customer`);
    if (byCustomer.rows.length === 0) v.push("get_sales_summary: returns none of my own data");
    const repeat = await runTool((tx) => answerQuestion(tx, me, "repeat_customers", 20));
    if (repeat.some((r) => r.customer === opts.otherOnlyCustomer)) v.push(`answer_business_question: shows ${other}'s customer`);
  });
  return v;
}
