/**
 * Step 12 — the bulk import's data side (Node + PGlite, a real Postgres).
 *
 * The queue itself is Cloudflare's; what must be RIGHT is what the consumer does with
 * a message: write each row once (even when the message arrives again), re-check the
 * starter's membership and role before writing, and never touch another company.
 * Two PGlite databases stand in for the two Hyperdrive targets, as in the tenancy suite.
 */
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SqlRunner } from "../../db/migrate-core.ts";
import { freshDatabase } from "../../test-db/setup.ts";
import {
  CSV_HEADER,
  type ConsumerDeps,
  IMPORT_LIMITS,
  type ImportMessage,
  getImportStatus,
  importMessages,
  importOrderRef,
  isImportMessage,
  listMyImports,
  parseImportCsv,
  processImportBatch,
  readCsv,
  recordDeadBatch,
  recordImport,
  statusText,
  validateRow,
} from "../../src/imports";
import { ToolInputError, forTenant } from "../../src/orders";
import { type Connection, type Tier, createTenantRouter } from "../../src/router";
import type { Sql } from "../../src/sales";
import type { TenantContext } from "../../src/tenant";
import { tenantEnvelope } from "../../src/tenant-keys";

const A = "orgAshared000000000000000000000";
const B = "orgBenterprise00000000000000000";
const C = "orgCshared000000000000000000000";
const TODAY = "2026-12-06";
const ctx = (orgId: string, userId: string): TenantContext => ({ orgId, userId, role: "admin", requestId: crypto.randomUUID() });

let shared: { db: SqlRunner; pglite: PGlite };
let enterprise: { db: SqlRunner; pglite: PGlite };

function open(tier: Tier): Connection {
  const target = tier === "shared" ? shared : enterprise;
  return {
    async get() {
      await target.pglite.exec("SET ROLE stockroom_app");
      return target.db;
    },
    async close() {
      await target.pglite.exec("RESET ROLE");
    },
  };
}

/** The fake auth database: "org|user" → role. Tests remove or demote people in it mid-import. */
const members = new Map<string, string>();
const deps: ConsumerDeps = {
  roleIn: async (orgId, userId) => members.get(`${orgId}|${userId}`) ?? null,
  async openDb(tenant) {
    const router = createTenantRouter(tenant, open);
    return { db: await router.db(), close: () => router.close() };
  },
  today: TODAY,
};

/** Runs fn as one company, through the router and the connector role (like a tool would). */
async function as<T>(orgId: string, fn: (tx: Sql) => Promise<T>): Promise<T> {
  const router = createTenantRouter(ctx(orgId, "someone"), open);
  try {
    return await forTenant(await router.db(), orgId, fn);
  } finally {
    await router.close();
  }
}

/** What bulk_import_orders does: parse, record the import, build the messages. */
async function startImport(orgId: string, userId: string, csv: string): Promise<{ importId: string; messages: ImportMessage[] }> {
  const parsed = parseImportCsv(csv);
  if (!parsed.ok) throw new Error(parsed.reason);
  const importId = crypto.randomUUID();
  await as(orgId, (tx) => recordImport(tx, orgId, userId, importId, parsed.rows.length));
  return { importId, messages: importMessages(tenantEnvelope(ctx(orgId, userId)), importId, parsed.rows) };
}

const csv = (...lines: string[]) => [CSV_HEADER.join(","), ...lines].join("\n");
const goodLine = (i: number) => `2026-11-${String((i % 28) + 1).padStart(2, "0")},Quetta Mart,Sugar 5kg,${(i % 9) + 1}`;
const countOrders = (orgId: string, prefix: string) =>
  as(orgId, async (tx) => (await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE order_ref LIKE $1", [`${prefix}%`])).rows[0]!.n);
const refPrefix = (importId: string) => importOrderRef(importId, 1).slice(0, -4);

beforeAll(async () => {
  shared = await freshDatabase();
  enterprise = await freshDatabase();
  await shared.db.query("SELECT staging.copy_demo_company($1)", [A]);
  await shared.db.query("SELECT staging.copy_demo_company($1)", [C]);
  await enterprise.db.query("SELECT staging.copy_demo_company($1)", [B]);
  await shared.db.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE')", [B]);
}, 120_000);

beforeEach(() => {
  members.clear();
  members.set(`${A}|ayesha`, "admin");
  members.set(`${A}|asad`, "owner");
  members.set(`${A}|amna`, "member");
  members.set(`${B}|bilal`, "admin");
  members.set(`${C}|chand`, "admin");
});

// ----------------------------------------------------------------- the CSV

describe("reading the CSV (what the tool checks at once)", () => {
  it("reads quoted values with commas and quotes, CRLF line ends, and skips blank lines", () => {
    expect(readCsv('a,"b, c","say ""hi"""\r\n\r\nd,e,f\n')).toEqual([
      ["a", "b, c", 'say "hi"'],
      ["d", "e", "f"],
    ]);
  });

  it("needs the exact header, at least one row, and at most 1,000 rows", () => {
    const wrong = parseImportCsv("customer,product,quantity\nQuetta Mart,Sugar 5kg,1");
    expect(wrong.ok).toBe(false);
    expect(!wrong.ok && wrong.reason).toMatch(/first line must be exactly: date,customer,product,quantity/);
    expect(parseImportCsv(csv()).ok).toBe(false);
    const many = parseImportCsv(csv(...Array.from({ length: IMPORT_LIMITS.maxRows + 1 }, (_, i) => goodLine(i))));
    expect(!many.ok && many.reason).toMatch(/1,001 rows; at most 1,000/);
    expect(parseImportCsv("x".repeat(IMPORT_LIMITS.maxChars + 1)).ok).toBe(false);
    // Header case and spaces don't matter; rows are numbered from 1 under the header.
    const ok = parseImportCsv(" Date , Customer,PRODUCT,quantity\n2026-11-02,Quetta Mart,Sugar 5kg,4");
    expect(ok.ok && ok.rows).toEqual([{ row: 1, fields: ["2026-11-02", "Quetta Mart", "Sugar 5kg", "4"] }]);
  });

  it("checks each row's own rules with a reason a person can fix", () => {
    expect(validateRow(["2026-11-02", "Quetta Mart", "Sugar 5kg", "4"], TODAY)).toEqual({
      ok: true, date: "2026-11-02", customer: "Quetta Mart", product: "Sugar 5kg", quantity: 4,
    });
    const bad = (fields: string[]) => {
      const v = validateRow(fields, TODAY);
      return v.ok ? "ok" : v.error;
    };
    expect(bad(["2026-02-30", "Q", "S", "1"])).toMatch(/not a date/);
    expect(bad(["02/11/2026", "Q", "S", "1"])).toMatch(/not a date/);
    expect(bad(["2026-12-07", "Q", "S", "1"])).toMatch(/in the future/);
    expect(bad(["2026-11-02", "Q", "S", "0"])).toMatch(/whole number from 1 to 10,000/);
    expect(bad(["2026-11-02", "Q", "S", "2.5"])).toMatch(/whole number/);
    expect(bad(["2026-11-02", "Q", "S", "10001"])).toMatch(/whole number/);
    expect(bad(["2026-11-02", "", "S", "1"])).toMatch(/customer must be/);
    expect(bad(["2026-11-02", "Q", "S"])).toMatch(/Expected 4 values/);
  });

  it("splits rows into messages of 50, each carrying the tenant envelope", () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({ row: i + 1, fields: goodLine(i).split(",") }));
    const msgs = importMessages(tenantEnvelope(ctx(A, "ayesha")), crypto.randomUUID(), rows);
    expect(msgs.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    expect(msgs.map((m) => m.batch)).toEqual([1, 2, 3]);
    for (const m of msgs) expect(m.envelope).toMatchObject({ orgId: A, userId: "ayesha" });
    expect(msgs.every(isImportMessage)).toBe(true);
  });

  it("a message is checked before it is trusted: bad shapes and forged ids are rejected", () => {
    const good = importMessages(tenantEnvelope(ctx(A, "ayesha")), crypto.randomUUID(), [{ row: 1, fields: ["a"] }])[0]!;
    expect(isImportMessage(good)).toBe(true);
    expect(isImportMessage({ ...good, envelope: { ...good.envelope, orgId: `${A}:user:x` } })).toBe(false);
    expect(isImportMessage({ ...good, importId: "not-a-uuid" })).toBe(false);
    expect(isImportMessage({ ...good, rows: [] })).toBe(false);
    expect(isImportMessage({ ...good, v: 2 })).toBe(false);
    expect(isImportMessage("hello")).toBe(false);
  });
});

// ------------------------------------------------------------ the consumer

describe("the consumer writes each row once", () => {
  it("imports good rows as orders and records bad rows with their reason", async () => {
    const { importId, messages } = await startImport(
      A,
      "ayesha",
      csv(
        "2026-11-02,Quetta Mart,Sugar 5kg,4", // 1 ok
        '2026-11-03,"Lahore Traders",Cooking Oil 5L,2', // 2 ok
        "2026-11-04,Nobody Ltd,Sugar 5kg,1", // 3 no such customer
        "2026-11-05,Quetta Mart,Gold Bars,1", // 4 no such product
        "2026-13-01,Quetta Mart,Sugar 5kg,1", // 5 bad date
        "2026-11-06,Quetta Mart,Sugar 5kg,0", // 6 bad quantity
      ),
    );
    expect(await processImportBatch(deps, messages[0])).toEqual({ outcome: "written", ok: 2, failed: 4, skipped: 0 });

    const s = await as(A, (tx) => getImportStatus(tx, A, "ayesha", importId));
    expect(s).toMatchObject({ state: "finished", total_rows: 6, rows_done: 2, rows_failed: 4, rows_waiting: 0, failures_not_shown: 0 });
    expect(s.failures.map((f) => f.row)).toEqual([3, 4, 5, 6]);
    expect(s.failures[0]!.error).toMatch(/No customer "Nobody Ltd"/);
    expect(s.failures[1]!.error).toMatch(/No product named "Gold Bars"/);
    expect(s.failures[2]!.error).toMatch(/not a date/);
    expect(s.failures[3]!.error).toMatch(/whole number/);

    // The orders are real, with the date from the CSV and the price on that date's catalog (today's list price).
    const orders = await as(A, async (tx) =>
      (
        await tx.query<{ order_ref: string; date: string; qty: number }>(
          `SELECT o.order_ref, o.order_date::text AS date, i.quantity AS qty FROM orders o
             JOIN order_items i USING (org_id, order_id) WHERE o.order_ref LIKE $1 ORDER BY o.order_ref`,
          [`${refPrefix(importId)}%`],
        )
      ).rows,
    );
    expect(orders).toEqual([
      { order_ref: importOrderRef(importId, 1), date: "2026-11-02", qty: 4 },
      { order_ref: importOrderRef(importId, 2), date: "2026-11-03", qty: 2 },
    ]);
    expect(statusText(s)).toMatch(/finished: 2 of 6 rows imported, 4 failed[\s\S]*row 3: No customer/);
  });

  it("AT-LEAST-ONCE: the same message delivered again creates no duplicate and changes no count", async () => {
    const { importId, messages } = await startImport(A, "ayesha", csv(goodLine(1), goodLine(2), goodLine(3)));
    await processImportBatch(deps, messages[0]);
    const again = await processImportBatch(deps, messages[0]);
    expect(again).toEqual({ outcome: "written", ok: 0, failed: 0, skipped: 3 });
    expect(await countOrders(A, refPrefix(importId))).toBe(3);
    const s = await as(A, (tx) => getImportStatus(tx, A, "ayesha", importId));
    expect([s.rows_done, s.rows_failed]).toEqual([3, 0]);
  });

  it("if an order for a row already exists (a racing copy won), the batch is retried instead of writing a second one", async () => {
    const { importId, messages } = await startImport(A, "ayesha", csv(goodLine(1)));
    // Simulate the other copy having saved the order but not (yet) its result.
    await as(A, (tx) =>
      tx.query(
        `INSERT INTO orders (org_id, order_ref, customer_id, order_date)
         SELECT $1, $2, customer_id, DATE '2026-11-01' FROM customers WHERE org_id = $1 LIMIT 1`,
        [A, importOrderRef(importId, 1)],
      ),
    );
    // A database error (not a row's fault), so the consumer throws and the queue retries.
    const err = await processImportBatch(deps, messages[0]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ToolInputError);
    expect(String(err)).toMatch(/duplicate key|unique/);
    expect(await countOrders(A, refPrefix(importId))).toBe(1); // still one, and the batch rolled back
    const s = await as(A, (tx) => getImportStatus(tx, A, "ayesha", importId));
    expect(s.rows_done + s.rows_failed).toBe(0);
  });

  it("an import runs batch by batch: running until the last batch, then finished; an owner may import too", async () => {
    const { importId, messages } = await startImport(A, "asad", csv(...Array.from({ length: 120 }, (_, i) => goodLine(i))));
    expect(messages).toHaveLength(3);
    await processImportBatch(deps, messages[0]);
    const mid = await as(A, (tx) => getImportStatus(tx, A, "asad", importId));
    expect(mid).toMatchObject({ state: "running", rows_done: 50, rows_waiting: 70 });
    expect(statusText(mid)).toMatch(/is running: 50 imported, 0 failed, 70 still waiting/);
    await processImportBatch(deps, messages[2]); // batches may arrive in any order
    await processImportBatch(deps, messages[1]);
    expect(await as(A, (tx) => getImportStatus(tx, A, "asad", importId))).toMatchObject({ state: "finished", rows_done: 120 });
  });

  it("keeps the reply small: at most 10 failures listed, then 'and N more'", async () => {
    const { importId, messages } = await startImport(A, "ayesha", csv(...Array.from({ length: 15 }, () => "2026-11-02,Nobody,Sugar 5kg,1")));
    await processImportBatch(deps, messages[0]);
    const s = await as(A, (tx) => getImportStatus(tx, A, "ayesha", importId));
    expect(s.failures).toHaveLength(10);
    expect(s.failures_not_shown).toBe(5);
    expect(statusText(s)).toMatch(/and 5 more failed rows/);
  });

  it("the dead-letter consumer records a batch's unwritten rows as failed, so the import can finish", async () => {
    const { importId, messages } = await startImport(A, "ayesha", csv(goodLine(1), goodLine(2)));
    // Row 1 got written by an earlier attempt; row 2 never did.
    await processImportBatch(deps, { ...messages[0]!, rows: [messages[0]!.rows[0]!] });
    expect(await recordDeadBatch(deps, messages[0])).toEqual({ outcome: "written", ok: 0, failed: 1, skipped: 1 });
    const s = await as(A, (tx) => getImportStatus(tx, A, "ayesha", importId));
    expect(s).toMatchObject({ state: "finished", rows_done: 1, rows_failed: 1 });
    expect(s.failures[0]).toEqual({ row: 2, error: expect.stringMatching(/after several tries/) });
  });
});

// ----------------------------------------------------- authority at run time

describe("AUTHORITY AT RUN TIME: the starter's right is re-checked before every batch", () => {
  it("a user REMOVED mid-import: the remaining batches are refused, not written", async () => {
    const { importId, messages } = await startImport(A, "ayesha", csv(...Array.from({ length: 120 }, (_, i) => goodLine(i))));
    await processImportBatch(deps, messages[0]); // 50 rows written while she is an admin
    members.delete(`${A}|ayesha`); // an admin removes her from the company
    const r = await processImportBatch(deps, messages[1]);
    expect(r).toMatchObject({ outcome: "refused", reason: expect.stringMatching(/no longer a member/) });
    expect(await processImportBatch(deps, messages[2])).toMatchObject({ outcome: "refused" });
    expect(await countOrders(A, refPrefix(importId))).toBe(50); // nothing after the removal
    const s = await as(A, (tx) => getImportStatus(tx, A, "ayesha", importId));
    expect(s).toMatchObject({ state: "stopped", rows_done: 50, rows_waiting: 0 });
    expect(statusText(s)).toMatch(/STOPPED: .*no longer a member/);
    // Even if she is added back, the stopped import stays stopped (she must start a new one).
    members.set(`${A}|ayesha`, "admin");
    expect(await processImportBatch(deps, messages[2])).toMatchObject({ outcome: "refused" });
    expect(await countOrders(A, refPrefix(importId))).toBe(50);
  });

  it("a user DEMOTED to member mid-import: refused too, with a reason that says so", async () => {
    const { importId, messages } = await startImport(A, "ayesha", csv(...Array.from({ length: 60 }, (_, i) => goodLine(i))));
    await processImportBatch(deps, messages[0]);
    members.set(`${A}|ayesha`, "member");
    expect(await processImportBatch(deps, messages[1])).toMatchObject({ outcome: "refused", reason: expect.stringMatching(/no longer a company admin/) });
    expect(await countOrders(A, refPrefix(importId))).toBe(50);
  });
});

// ------------------------------------------------------------ tenant isolation

describe("TENANT ISOLATION: an import can't write into, or be seen from, another company", () => {
  it("a message whose envelope names company C but carries A's import is dropped; nothing is written anywhere", async () => {
    const { importId, messages } = await startImport(A, "ayesha", csv(goodLine(1)));
    const forged = { ...messages[0]!, envelope: { ...messages[0]!.envelope, orgId: C, userId: "chand" } };
    expect(await processImportBatch(deps, forged)).toEqual({ outcome: "dropped", reason: "no such import for this company and user" });
    expect(await countOrders(A, refPrefix(importId))).toBe(0);
    expect(await countOrders(C, refPrefix(importId))).toBe(0);
    expect(await recordDeadBatch(deps, forged)).toMatchObject({ outcome: "dropped" });
  });

  it("another user of the SAME company can't run or read someone else's import", async () => {
    const { importId, messages } = await startImport(A, "ayesha", csv(goodLine(1)));
    members.set(`${A}|asad`, "owner");
    const asOther = { ...messages[0]!, envelope: { ...messages[0]!.envelope, userId: "asad" } };
    expect(await processImportBatch(deps, asOther)).toMatchObject({ outcome: "dropped" });
    await expect(as(A, (tx) => getImportStatus(tx, A, "amna", importId))).rejects.toThrow(/No import with that id was found for you/);
    expect((await as(A, (tx) => listMyImports(tx, A, "amna"))).length).toBe(0);
  });

  it("an enterprise company's import goes to ITS database, and A asking for B's import id finds nothing", async () => {
    const { importId, messages } = await startImport(B, "bilal", csv(goodLine(1), goodLine(2)));
    expect(await processImportBatch(deps, messages[0])).toMatchObject({ outcome: "written", ok: 2 });
    const inEnterprise = await enterprise.db.query<{ n: number }>("SELECT count(*)::int AS n FROM import_rows WHERE import_id = $1", [importId]);
    const inShared = await shared.db.query<{ n: number }>("SELECT count(*)::int AS n FROM import_rows WHERE import_id = $1", [importId]);
    expect([inEnterprise.rows[0]!.n, inShared.rows[0]!.n]).toEqual([2, 0]);
    // Same message, but naming A in the envelope: A's database has no such import.
    expect(await processImportBatch(deps, { ...messages[0]!, envelope: { ...messages[0]!.envelope, orgId: A, userId: "ayesha" } })).toMatchObject({
      outcome: "dropped",
    });
    await expect(as(A, (tx) => getImportStatus(tx, A, "bilal", importId))).rejects.toThrow(/No import with that id/);
  });

  it("row-level security: as C, A's imports and row results are invisible, and the app can't delete them", async () => {
    await startImport(A, "ayesha", csv(goodLine(1)));
    expect(await as(C, async (tx) => (await tx.query("SELECT org_id FROM imports")).rows.filter((r) => (r as { org_id: string }).org_id !== C))).toEqual([]);
    expect(await as(C, async (tx) => (await tx.query("SELECT 1 FROM import_rows WHERE org_id = $1", [A])).rows)).toEqual([]);
    await expect(as(A, (tx) => tx.query("DELETE FROM imports"))).rejects.toThrow(/permission denied/);
    await expect(as(A, (tx) => tx.query("DELETE FROM import_rows"))).rejects.toThrow(/permission denied/);
    // and C can't create an import row for A
    await expect(
      as(C, (tx) => tx.query("INSERT INTO imports (org_id, import_id, started_by, total_rows) VALUES ($1, $2, 'x', 1)", [A, crypto.randomUUID()])),
    ).rejects.toThrow(/row-level security/);
  });
});
