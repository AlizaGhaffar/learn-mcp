import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { type SqlRunner, migrate } from "../db/migrate-core.ts";

/**
 * A fresh, real Postgres (PGlite: Postgres compiled to WebAssembly, in memory)
 * with every migration applied — exactly what a fresh Neon branch gets.
 * No network, no Neon account, nothing to clean up.
 */
export async function freshDatabase(): Promise<{ db: SqlRunner; pglite: PGlite; applied: string[] }> {
  // pgvector is loaded as an extension, like on Neon.
  const pglite = new PGlite({ extensions: { vector } });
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
