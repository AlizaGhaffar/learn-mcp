/**
 * All commands use the OWNER's connection string to the step-07 branch
 * (database neondb), pasted into this terminal only. Never printed.
 *
 * npm run db:migrate-all                     → migrations on EVERY tenant database (neondb, enterprise)
 * npm run db:migrate                         → migrations on DATABASE_URL's database only
 * npm run db:seed -- <orgId> [database]      → copy the demo sales into <orgId> (default database: neondb)
 * npm run tenant:set-tier -- <orgId> <tier>  → shared | enterprise; written only here, by the owner
 *
 * DATABASE_URL comes from the terminal, or from .env (git-ignored, written by
 * me, never by Claude) when the terminal has none.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { migrate } from "../db/migrate-core.ts";

/** Every tenant database. The shared one first: it holds the `tenants` table. */
export const TENANT_DATABASES = ["neondb", "enterprise"] as const;

const root = path.resolve(import.meta.dirname, "..");
// Use the terminal's DATABASE_URL if it was set at all — even empty. Falling
// back to .env when a pasted value came through EMPTY once sent a seed meant
// for the step-05 branch to the dev branch instead, silently.
const fromTerminal = process.env.DATABASE_URL !== undefined;
if (!fromTerminal && existsSync(path.join(root, ".env"))) process.loadEnvFile(path.join(root, ".env"));
const url = process.env.DATABASE_URL?.trim();
if (!url) {
  console.error(
    fromTerminal
      ? "The connection string you pasted is EMPTY (the paste didn't land). Nothing was changed. Run the command again."
      : "DATABASE_URL is not set. Put it in .env (dev branch) or set it in this terminal only.",
  );
  process.exit(1);
}
const host = new URL(url).hostname; // safe to show: no user or password
console.log(`Branch host: ${host} (from ${fromTerminal ? "the string you pasted" : ".env — the dev branch"})`);

/** The same server and owner, another database on it. */
function urlFor(database: string): string {
  const u = new URL(url!);
  u.pathname = `/${database}`;
  return u.toString();
}

async function withDb<T>(database: string, fn: (db: { query: <R>(t: string, p?: unknown[]) => Promise<{ rows: R[] }>; exec: (s: string) => Promise<unknown> }) => Promise<T>) {
  const client = new pg.Client({ connectionString: urlFor(database) });
  await client.connect();
  try {
    return await fn({
      query: <R>(text: string, params?: unknown[]) => client.query(text, params) as unknown as Promise<{ rows: R[] }>,
      exec: (sql: string) => client.query(sql),
    });
  } finally {
    await client.end();
  }
}

function loadMigrations() {
  const dir = path.join(root, "db", "migrations");
  return readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .map((f) => ({ version: f.replace(/\.sql$/, ""), sql: readFileSync(path.join(dir, f), "utf8") }));
}

const [command, arg1, arg2] = process.argv.slice(2);
const currentDb = new URL(url).pathname.slice(1) || "neondb";

if (command === "all") {
  for (const database of TENANT_DATABASES) {
    const applied = await withDb(database, (db) => migrate(db, loadMigrations()));
    console.log(applied.length ? `${database}: applied ${applied.join(", ")}` : `${database}: up to date`);
  }
} else if (command === "seed") {
  if (!arg1) throw new Error("Usage: npm run db:seed -- <company id> [database]");
  const database = arg2 ?? currentDb;
  if (!(TENANT_DATABASES as readonly string[]).includes(database)) throw new Error(`Unknown tenant database "${database}"`);
  const n = await withDb(database, async (db) => {
    await db.query("SELECT staging.copy_demo_company($1)", [arg1]);
    return (await db.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE org_id = $1", [arg1])).rows[0]?.n;
  });
  console.log(`Seeded company ${arg1} in database ${database}: ${n} orders.`);
} else if (command === "set-tier") {
  if (!arg1 || (arg2 !== "shared" && arg2 !== "enterprise")) throw new Error("Usage: npm run tenant:set-tier -- <company id> shared|enterprise");
  const binding = arg2 === "shared" ? "HYPERDRIVE" : "HYPERDRIVE_ENTERPRISE";
  await withDb("neondb", (db) =>
    db.query(
      `INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, db_binding = EXCLUDED.db_binding, updated_at = now()`,
      [arg1, arg2, binding],
    ),
  );
  console.log(`Company ${arg1} is now on the ${arg2} tier (${binding}).`);
} else {
  const applied = await withDb(currentDb, (db) => migrate(db, loadMigrations()));
  console.log(applied.length ? `${currentDb}: applied ${applied.join(", ")}` : `${currentDb}: up to date`);
}
