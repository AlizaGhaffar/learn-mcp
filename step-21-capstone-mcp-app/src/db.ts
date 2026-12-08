import { span } from "./trace";

/** The one thing tools need from a database connection (pg.Client and PGlite both fit). */
export interface Sql {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/**
 * Runs `fn` inside ONE transaction for ONE company (book lesson 19.9):
 *   BEGIN → app.tenant_id = the company → search_path = inventory → fn → COMMIT (or ROLLBACK)
 *
 * - `set_config(..., true)` makes both settings LOCAL to this transaction, so a pooled
 *   connection (Hyperdrive) never carries one call's company into the next.
 * - The company is a parameter ($1), never pasted into the SQL text.
 * - search_path = inventory ONLY: Stockroom Inventory shares a database with the sales
 *   assistant (NOTES.md), and an inventory query must never resolve to a sales table.
 *
 * Every tool and the Workflow run their queries through this helper.
 */
export async function forTenant<T>(db: Sql, orgId: string, fn: (tx: Sql) => Promise<T>): Promise<T> {
  if (!orgId) throw new Error("forTenant needs the company from the verified token");
  return span("db.tx", async () => {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true), set_config('search_path', 'inventory', true)", [orgId]);
      const result = await fn(db);
      await db.query("COMMIT");
      return result;
    } catch (err) {
      await db.query("ROLLBACK");
      throw err;
    }
  });
}

/** An error the model can act on: shown to it as a tool error, never a crash. */
export class ToolInputError extends Error {}
