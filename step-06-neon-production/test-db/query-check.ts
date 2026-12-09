/**
 * The query check (lesson 19.12): a search of the SQL in src/ for business queries that forget
 * the company filter.
 *
 * Why it exists: row-level security hides another company's rows even when a query forgets
 * `WHERE org_id = $1` (planted bug 1), so the data matrix stays green and can't see that bug. The
 * code is still wrong: the day a query runs as a role that bypasses RLS (a migration script, a
 * misconfigured role), it leaks. This check reads the queries themselves, so it catches the bug
 * the matrix can't.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { TABLES } from "./matrix.ts";

// The business tables, with or without their schema ("staging.flat_sales" or "flat_sales").
const names = TABLES.flatMap((t) => (t.includes(".") ? [t, t.split(".")[1]!] : [t]));
const touchesBusinessTable = new RegExp(`\\b(FROM|JOIN|UPDATE|INSERT\\s+INTO|DELETE\\s+FROM)\\s+(${names.join("|")})\\b`, "i");
// Only whole statements are checked; JOIN fragments glued into a query elsewhere are skipped.
const isStatement = /^\s*(SELECT|WITH|UPDATE|DELETE|INSERT)\b/i;
// A company filter compares org_id with a parameter: `o.org_id = $1` or `org_id = ANY($1)`.
const companyFilter = /\b(\w+\.)?org_id\s*=\s*(\$\d+|ANY\s*\(\s*\$\d+)/i;
// An INSERT must name org_id among its columns (the WITH CHECK policy then checks the value).
const insertsOrgId = /INSERT\s+INTO\s+[\w.]+\s*\([^)]*\borg_id\b/i;

export interface Unscoped {
  file: string;
  sql: string;
}

/** Every SQL string literal in `source` that touches a business table without a company filter. */
export function findUnscopedQueries(file: string, source: string): Unscoped[] {
  const literals = [...source.matchAll(/`([^`]*)`|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
  return literals
    .filter((sql) => isStatement.test(sql) && touchesBusinessTable.test(sql))
    .filter((sql) => (/^\s*INSERT\b/i.test(sql) ? !insertsOrgId.test(sql) : !companyFilter.test(sql)))
    .map((sql) => ({ file, sql: sql.replace(/\s+/g, " ").trim().slice(0, 120) }));
}

/** The check over every TypeScript file in a folder (src/ by default). */
export function checkFolder(dir = path.join(import.meta.dirname, "..", "src")): Unscoped[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".ts"))
    .flatMap((f) => findUnscopedQueries(f, readFileSync(path.join(dir, f), "utf8")));
}
