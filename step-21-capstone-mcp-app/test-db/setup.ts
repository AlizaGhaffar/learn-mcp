import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { type SqlRunner, migrate } from "../db/migrate-core.ts";
import { type Sql, forTenant } from "../src/db.ts";

/**
 * A fresh, real Postgres (PGlite, in memory) with every inventory migration applied:
 * exactly what `npm run db:migrate` does to the Neon database. Nothing to clean up.
 */
export async function freshDatabase(): Promise<{ db: SqlRunner; pglite: PGlite; applied: string[] }> {
  const pglite = new PGlite();
  const db: SqlRunner = {
    query: async <T>(text: string, params?: unknown[]) => (await pglite.query<T>(text, params)) as { rows: T[] },
    exec: (sql: string) => pglite.exec(sql),
  };
  const dir = path.join(import.meta.dirname, "..", "db", "migrations");
  const migrations = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .map((f) => ({ version: f.replace(/\.sql$/, ""), sql: readFileSync(path.join(dir, f), "utf8") }));
  const applied = await migrate(db, migrations);
  return { db, pglite, applied };
}

/** Run `fn` as the connector role (stockroom_app), as the Worker does through Hyperdrive. */
export async function asConnector<T>(pglite: PGlite, fn: () => Promise<T>): Promise<T> {
  await pglite.exec("SET ROLE stockroom_app");
  try {
    return await fn();
  } finally {
    await pglite.exec("RESET ROLE");
  }
}

/** One company's transaction, as the connector: what every tool call does. */
export const asCompany = <T>(db: Sql, pglite: PGlite, orgId: string, fn: (tx: Sql) => Promise<T>) =>
  asConnector(pglite, () => forTenant(db, orgId, fn));
