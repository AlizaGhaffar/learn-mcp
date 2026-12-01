/**
 * npm run db:migrate          → applies db/migrations/*.sql to DATABASE_URL
 * npm run db:seed -- <orgId>  → copies the demo company's sales into <orgId>
 *
 * DATABASE_URL comes from the environment, or from .env (git-ignored, written
 * by me, never by Claude). The connection string is never printed.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { migrate } from "../db/migrate-core.ts";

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
console.log(`Database: ${host} (from ${fromTerminal ? "the string you pasted" : ".env — the dev branch"})`);
const client = new pg.Client({ connectionString: url });
await client.connect();
const db = {
  query: <T>(text: string, params?: unknown[]) => client.query(text, params) as unknown as Promise<{ rows: T[] }>,
  exec: (sql: string) => client.query(sql),
};

try {
  const [command, arg] = process.argv.slice(2);
  if (command === "seed") {
    if (!arg) throw new Error("Usage: npm run db:seed -- <your company id>");
    await db.query("SELECT staging.copy_demo_company($1)", [arg]);
    const { rows } = await db.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE org_id = $1", [arg]);
    console.log(`Seeded company ${arg} on ${host}: ${rows[0]?.n} orders.`);
  } else {
    const dir = path.join(root, "db", "migrations");
    const migrations = readdirSync(dir)
      .filter((f) => /^\d{4}_.+\.sql$/.test(f))
      .map((f) => ({ version: f.replace(/\.sql$/, ""), sql: readFileSync(path.join(dir, f), "utf8") }));
    const applied = await migrate(db, migrations);
    console.log(applied.length ? `Applied on ${host}:\n  ${applied.join("\n  ")}` : `Nothing to apply on ${host}: up to date.`);
  }
} finally {
  await client.end();
}
