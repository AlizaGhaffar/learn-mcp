/**
 * Step 13 — the report's data side (Node + PGlite, a real Postgres).
 *
 * Each Workflow step is one of these functions. Workflows may run a step more than once
 * (a retry, or a crash after the work but before its result was saved), so every write
 * is checked here for being safe to repeat and for only moving a report FORWARD.
 */
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import type { SqlRunner } from "../../db/migrate-core.ts";
import { freshDatabase } from "../../test-db/setup.ts";
import { forTenant } from "../../src/orders";
import {
  type MonthTotals,
  buildReport,
  endReport,
  listReports,
  newReportId,
  readMonth,
  readReport,
  recordReport,
  reportBelongsTo,
  reportText,
  rightsToPublish,
  saveReport,
  setStage,
} from "../../src/reports";
import { type Connection, type Tier, createTenantRouter } from "../../src/router";
import type { Sql } from "../../src/sales";

const A = "orgAshared000000000000000000000";
const B = "orgBenterprise00000000000000000";
const C = "orgCshared000000000000000000000";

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

/** One company, through the tenant router and the connector role, in one transaction (like a Workflow step). */
async function as<T>(orgId: string, fn: (tx: Sql) => Promise<T>): Promise<T> {
  const router = createTenantRouter({ orgId, userId: "u", role: "member", requestId: "r" }, open);
  try {
    return await forTenant(await router.db(), orgId, fn);
  } finally {
    await router.close();
  }
}

async function readYear(orgId: string, year: number): Promise<MonthTotals[]> {
  const months: MonthTotals[] = [];
  for (let m = 1; m <= 12; m++) months.push(await as(orgId, (tx) => readMonth(tx, orgId, year, m)));
  return months;
}

const row = (orgId: string, id: string) => as(orgId, (tx) => readReport(tx, orgId, id));

beforeAll(async () => {
  shared = await freshDatabase();
  enterprise = await freshDatabase();
  await shared.db.query("SELECT staging.copy_demo_company($1)", [A]);
  await shared.db.query("SELECT staging.copy_demo_company($1)", [C]);
  await enterprise.db.query("SELECT staging.copy_demo_company($1)", [B]);
  await shared.db.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE')", [B]);
}, 120_000);

describe("report ids name their company", () => {
  it("a new id belongs to its company and to no other, even one whose id starts the same", () => {
    const id = newReportId(A);
    expect(id).toMatch(/^rpt-orgAshared0+-[0-9a-f-]{36}$/);
    expect(reportBelongsTo(id, A)).toBe(true);
    expect(reportBelongsTo(id, C)).toBe(false);
    expect(reportBelongsTo(newReportId("abc-x"), "abc")).toBe(false); // "abc" is a prefix of "abc-x"
    expect(reportBelongsTo(`rpt-${A}-not-a-uuid`, A)).toBe(false);
    expect(reportBelongsTo(`xyz-${A}-${crypto.randomUUID()}`, A)).toBe(false);
    expect(() => newReportId("org:with:colons")).toThrow();
  });
});

describe("reading the year in month-sized pages", () => {
  it("the 12 months add up to exactly what one query over the whole year says", async () => {
    const months = await readYear(A, 2026);
    const whole = (
      await as(A, (tx) =>
        tx.query<{ orders: number; revenue: string }>(
          `SELECT count(DISTINCT o.order_id)::int AS orders, sum(i.quantity * i.unit_price)::numeric(14,2)::text AS revenue
             FROM orders o JOIN order_items i USING (org_id, order_id)
            WHERE o.order_date >= '2026-01-01' AND o.order_date < '2027-01-01'`,
        ),
      )
    ).rows[0]!;
    const report = buildReport(2026, months);
    expect(report.orders).toBe(whole.orders);
    expect(report.revenue).toBe(whole.revenue);
    expect(report.months).toHaveLength(12);
    expect(report.top_products.length).toBeLessThanOrEqual(5);
    expect(report.top_customers.length).toBeLessThanOrEqual(5);
    // sorted, biggest first
    const revs = report.top_products.map((p) => Number(p.revenue));
    expect([...revs].sort((x, y) => y - x)).toEqual(revs);
    // reading is repeatable: a retried step gets the same answer
    expect(await as(A, (tx) => readMonth(tx, A, 2026, 3))).toEqual(months[2]);
  });

  it("a year with no sales gives an honest, empty report", async () => {
    const report = buildReport(2021, await readYear(A, 2021));
    expect(report).toMatchObject({ orders: 0, revenue: "0.00", best_month: null, top_products: [], top_customers: [] });
  });

  it("TENANT ISOLATION: a month read for C never includes A's extra orders", async () => {
    await as(A, (tx) =>
      tx.query(
        `INSERT INTO orders (org_id, order_ref, customer_id, order_date)
         SELECT $1, 'ONLY-A-1', customer_id, DATE '2026-02-10' FROM customers WHERE org_id = $1 LIMIT 1`,
        [A],
      ),
    );
    const a = await as(A, (tx) => tx.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE order_date BETWEEN '2026-02-01' AND '2026-02-28'"));
    const c = await as(C, (tx) => tx.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE order_date BETWEEN '2026-02-01' AND '2026-02-28'"));
    expect(a.rows[0]!.n).toBe(c.rows[0]!.n + 1);
  });
});

describe("the report row only moves forward, and every write is safe to repeat", () => {
  it("running → awaiting approval → published, with stage labels; repeats change nothing", async () => {
    const id = newReportId(A);
    await as(A, (tx) => recordReport(tx, A, id, 2026, "ayesha"));
    expect(await row(A, id)).toMatchObject({ status: "running", stage: "queued", summary: null });
    await as(A, (tx) => setStage(tx, A, id, "reading orders, month 4 of 12"));
    expect((await row(A, id)).stage).toBe("reading orders, month 4 of 12");

    const summary = buildReport(2026, await readYear(A, 2026));
    await as(A, (tx) => saveReport(tx, A, id, summary));
    await as(A, (tx) => saveReport(tx, A, id, summary)); // retried step
    const waiting = await row(A, id);
    expect(waiting).toMatchObject({ status: "awaiting_approval", summary });
    expect(reportText(waiting)).toMatch(/READY and waiting for a company admin/);
    // a late stage label from a retried month step can't overwrite the waiting stage
    await as(A, (tx) => setStage(tx, A, id, "reading orders, month 12 of 12"));
    expect((await row(A, id)).stage).toBe("waiting for an admin to approve");

    await as(A, (tx) => endReport(tx, A, id, { status: "published", approvedBy: "ali" }));
    await as(A, (tx) => endReport(tx, A, id, { status: "published", approvedBy: "someone-else" })); // retried
    const done = await row(A, id);
    expect(done).toMatchObject({ status: "published", approved_by: "ali" });
    expect(reportText(done)).toMatch(/PUBLISHED[\s\S]*Top products:/);
    // nothing can pull a published report back
    await as(A, (tx) => endReport(tx, A, id, { status: "refused", reason: "late" }));
    expect((await row(A, id)).status).toBe("published");
  });

  it("a refused report can't be published afterwards, and a running one can't skip approval", async () => {
    const refused = newReportId(A);
    await as(A, (tx) => recordReport(tx, A, refused, 2026, "ayesha"));
    await as(A, (tx) => saveReport(tx, A, refused, buildReport(2026, [])));
    await as(A, (tx) => endReport(tx, A, refused, { status: "refused", reason: "Not published: the person who approved it is no longer a company admin." }));
    await as(A, (tx) => endReport(tx, A, refused, { status: "published", approvedBy: "ali" }));
    const r = await row(A, refused);
    expect(r).toMatchObject({ status: "refused", approved_by: null });
    expect(reportText(r)).toMatch(/NOT published\. Not published: .*no longer a company admin/);

    const running = newReportId(A);
    await as(A, (tx) => recordReport(tx, A, running, 2026, "ayesha"));
    await as(A, (tx) => endReport(tx, A, running, { status: "published", approvedBy: "ali" }));
    expect((await row(A, running)).status).toBe("running");
    // and the database itself refuses a "published" row with no approver
    await expect(as(A, (tx) => tx.query("UPDATE reports SET status = 'published' WHERE report_id = $1", [running]))).rejects.toThrow(/check constraint/);
  });
});

describe("AUTHORITY AT RUN TIME: rights are asked right before publishing", () => {
  const roles = new Map<string, string>([
    ["A|ali", "admin"],
    ["A|omar", "owner"],
    ["A|amna", "member"],
    ["A|ayesha", "member"],
  ]);
  const roleIn = async (orgId: string, userId: string) => roles.get(`${orgId}|${userId}`) ?? null;

  it("an admin or owner approver with a starter still in the company may publish", async () => {
    expect(await rightsToPublish(roleIn, "A", "ayesha", "ali")).toEqual({ ok: true });
    expect(await rightsToPublish(roleIn, "A", "ayesha", "omar")).toEqual({ ok: true });
  });

  it("a demoted approver, a removed approver, or a removed starter stops it, each with its own reason", async () => {
    expect(await rightsToPublish(roleIn, "A", "ayesha", "amna")).toMatchObject({ ok: false, reason: expect.stringMatching(/no longer a company admin/) });
    expect(await rightsToPublish(roleIn, "A", "ayesha", "ghost")).toMatchObject({ ok: false, reason: expect.stringMatching(/approved it is no longer a member/) });
    expect(await rightsToPublish(roleIn, "A", "gone", "ali")).toMatchObject({ ok: false, reason: expect.stringMatching(/started this report is no longer a member/) });
    // an admin of ANOTHER company is not an admin here
    expect(await rightsToPublish(roleIn, "C", "ayesha", "ali")).toMatchObject({ ok: false });
  });
});

describe("TENANT ISOLATION: one company's reports are invisible and untouchable to another", () => {
  it("C can't read, list, move or delete A's report, and can't create one for A", async () => {
    const id = newReportId(A);
    await as(A, (tx) => recordReport(tx, A, id, 2026, "ayesha"));
    await expect(as(C, (tx) => readReport(tx, C, id))).rejects.toThrow(/No report with that id was found in your company/);
    await expect(as(C, (tx) => readReport(tx, A, id))).rejects.toThrow(/No report/); // even naming A
    expect((await as(C, (tx) => listReports(tx, C))).map((r) => r.report_id)).not.toContain(id);
    await as(C, (tx) => endReport(tx, A, id, { status: "refused", reason: "sabotage" }));
    expect((await row(A, id)).status).toBe("running");
    await expect(as(A, (tx) => tx.query("DELETE FROM reports"))).rejects.toThrow(/permission denied/);
    await expect(as(C, (tx) => recordReport(tx, A, newReportId(A), 2026, "x"))).rejects.toThrow(/row-level security/);
  });

  it("an enterprise company's report lives in ITS database only", async () => {
    const id = newReportId(B);
    await as(B, (tx) => recordReport(tx, B, id, 2026, "bilal"));
    await as(B, async (tx) => saveReport(tx, B, id, buildReport(2026, [await readMonth(tx, B, 2026, 1)])));
    const inEnterprise = await enterprise.db.query<{ n: number }>("SELECT count(*)::int AS n FROM reports WHERE report_id = $1", [id]);
    const inShared = await shared.db.query<{ n: number }>("SELECT count(*)::int AS n FROM reports WHERE report_id = $1", [id]);
    expect([inEnterprise.rows[0]!.n, inShared.rows[0]!.n]).toEqual([1, 0]);
    expect((await row(B, id)).status).toBe("awaiting_approval");
  });
});
