/**
 * Run with the OWNER's connection string (Neon, branch step-13, role neondb_owner, pooling
 * off), pasted into THIS terminal only and never printed:
 *
 *   npm run db:migrate                                → the inventory migrations on DATABASE_URL's database
 *   npm run db:seed -- <orgId> paper|grocery          → demo products, suppliers, stock and one sent PO
 *   npm run db:check                                  → yes/no checks and counts only (no data): is it migrated, can the app role use it
 *
 * The migrations only ADD the `inventory` and `inventory_admin` schemas; they never touch the
 * sales assistant's tables in the same database. Use the database name in the string to pick
 * production (neondb) or staging (stockroom_staging).
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { migrate } from "../db/migrate-core.ts";

const url = process.env.DATABASE_URL?.trim();
if (!url) {
  console.error("DATABASE_URL is empty: paste the owner's connection string into this terminal first. Nothing was changed.");
  process.exit(1);
}
const target = new URL(url);
// Stockroom Inventory lives ONLY in the databases its Hyperdrive configs use. --database picks one
// (it replaces the database in the pasted string); any other database is refused, so a string
// copied with the wrong database selected (e.g. step 7's "enterprise") changes nothing.
const ALLOWED = ["neondb", "stockroom_staging"];
const dbArg = process.argv.indexOf("--database");
if (dbArg > 0) target.pathname = `/${process.argv[dbArg + 1] ?? ""}`;
const database = target.pathname.slice(1) || "neondb";
// Safe to show: no user or password.
console.log(`Host ${target.hostname}, database ${database}`);
if (!ALLOWED.includes(database)) {
  console.error(`Refused: Stockroom Inventory belongs in ${ALLOWED.join(" or ")}, not "${database}". Add --database neondb. Nothing was changed.`);
  process.exit(1);
}

const root = path.resolve(import.meta.dirname, "..");
const migrations = readdirSync(path.join(root, "db", "migrations"))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => ({ version: f.replace(/\.sql$/, ""), sql: readFileSync(path.join(root, "db", "migrations", f), "utf8") }));

const client = new pg.Client({ connectionString: target.toString() });
await client.connect();
const db = {
  query: <R>(text: string, params?: unknown[]) => client.query(text, params) as unknown as Promise<{ rows: R[] }>,
  exec: (sql: string) => client.query(sql),
};
try {
  const [command, orgId, profile] = process.argv.slice(2).filter((a, i, all) => a !== "--database" && all[i - 1] !== "--database");
  if (command === "check") {
    const q = async (sql: string) => Object.values((await db.query<Record<string, unknown>>(sql)).rows[0] ?? {})[0];
    console.log("inventory migrations applied:", await q("SELECT count(*)::int FROM schema_migrations WHERE version LIKE '010%'"));
    console.log("schema inventory exists:", await q("SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'inventory')"));
    console.log("role stockroom_app exists:", await q("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app')"));
    console.log("stockroom_app can use schema inventory:", await q("SELECT has_schema_privilege('stockroom_app', 'inventory', 'USAGE')"));
    console.log("stockroom_app can read inventory.products:", await q("SELECT has_table_privilege('stockroom_app', 'inventory.products', 'SELECT')"));
  } else if (command === "seed") {
    if (!orgId || (profile !== "paper" && profile !== "grocery")) throw new Error("Usage: npm run db:seed -- <company id> paper|grocery");
    const n = (await db.query<{ n: number }>("SELECT inventory_admin.seed_demo($1, $2) AS n", [orgId, profile])).rows[0]?.n;
    console.log(`Seeded company ${orgId} with the ${profile} demo: ${n} products.`);
  } else {
    const applied = await migrate(db, migrations);
    console.log(applied.length ? `Applied ${applied.join(", ")}` : "Up to date");
  }
} finally {
  await client.end();
}
