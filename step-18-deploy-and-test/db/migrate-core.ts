/**
 * The migration runner's logic, shared by the CLI (scripts/migrate.ts, against
 * Neon) and the tests (against PGlite, a real Postgres compiled to WebAssembly).
 *
 * Rules (book lesson 19.6): numbered files, applied ONCE each, IN ORDER, each
 * inside its own transaction, and recorded in schema_migrations, so every
 * database (dev, step-05, a fresh test DB) ends up with the same schema.
 */
export interface SqlRunner {
  /** One statement, with $1-style parameters. */
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** A whole file of statements, no parameters. */
  exec(sql: string): Promise<unknown>;
}

export interface Migration {
  version: string; // file name without .sql, e.g. "0001_flat_sales"
  sql: string;
}

export async function migrate(db: SqlRunner, migrations: Migration[]): Promise<string[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const done = new Set(
    (await db.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
  );

  const applied: string[] = [];
  for (const m of [...migrations].sort((a, b) => a.version.localeCompare(b.version))) {
    if (done.has(m.version)) continue;
    await db.exec("BEGIN");
    try {
      await db.exec(m.sql);
      await db.query("INSERT INTO schema_migrations (version) VALUES ($1)", [m.version]);
      await db.exec("COMMIT");
    } catch (err) {
      // All or nothing: a failed file leaves no half-made tables behind.
      await db.exec("ROLLBACK");
      throw new Error(`Migration ${m.version} failed: ${(err as Error).message}`);
    }
    applied.push(m.version);
  }
  return applied;
}
