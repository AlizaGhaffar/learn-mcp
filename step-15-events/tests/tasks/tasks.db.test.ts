/**
 * Step 14 — the data side of report tasks (Node + PGlite, a real Postgres).
 *
 * A report now covers any 1 to 24 whole months, and its row is what tasks/get reads. These
 * tests check the period arithmetic, that 18 month-pages add up to the whole period, how each
 * state of a REAL row maps to a task, and that starting a report writes the row first.
 */
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import type { SqlRunner } from "../../db/migrate-core.ts";
import { freshDatabase } from "../../test-db/setup.ts";
import { forTenant } from "../../src/orders";
import { startReport } from "../../src/report-start";
import type { ReportParams } from "../../src/report-workflow";
import {
  type MonthTotals,
  addMonths,
  buildReport,
  confirmStage,
  endReport,
  monthOf,
  newReportId,
  periodProblem,
  readMonth,
  readReport,
  recordReport,
  saveReport,
  setStage,
} from "../../src/reports";
import { type Connection, type Tier, createTenantRouter } from "../../src/router";
import type { Sql } from "../../src/sales";
import { CONFIRM_KEY, taskFromReport } from "../../src/tasks";
import type { TenantContext } from "../../src/tenant";

const A = "orgAshared000000000000000000000";
const C = "orgCshared000000000000000000000";
let shared: { db: SqlRunner; pglite: PGlite };

function open(_tier: Tier): Connection {
  return {
    async get() {
      await shared.pglite.exec("SET ROLE stockroom_app");
      return shared.db;
    },
    async close() {
      await shared.pglite.exec("RESET ROLE");
    },
  };
}
const tenantOf = (orgId: string, userId = "ayesha"): TenantContext => ({ orgId, userId, role: "member", requestId: "r" });
async function as<T>(orgId: string, fn: (tx: Sql) => Promise<T>): Promise<T> {
  const router = createTenantRouter(tenantOf(orgId), open);
  try {
    return await forTenant(await router.db(), orgId, fn);
  } finally {
    await router.close();
  }
}
const row = (orgId: string, id: string) => as(orgId, (tx) => readReport(tx, orgId, id));
const dbFor = (orgId: string) => {
  const router = createTenantRouter(tenantOf(orgId), open);
  return () => router.db();
};

beforeAll(async () => {
  shared = await freshDatabase();
  await shared.db.query("SELECT staging.copy_demo_company($1)", [A]);
  await shared.db.query("SELECT staging.copy_demo_company($1)", [C]);
}, 120_000);

describe("periods of whole months", () => {
  const now = new Date("2026-12-07T12:00:00Z");

  it("counts months across years", () => {
    expect(addMonths("2025-07", 17)).toBe("2026-12");
    expect(addMonths("2025-12", 1)).toBe("2026-01");
    expect(monthOf("2025-11", 3)).toEqual({ year: 2026, month: 1 });
  });

  it("allows 1..24 months that have all happened, and says why otherwise", () => {
    expect(periodProblem("2025-07", 18, now)).toBeNull();
    expect(periodProblem("2026-12", 1, now)).toBeNull(); // this month counts
    expect(periodProblem("2026-06", 12, now)).toMatch(/ends in 2027-05, which hasn't happened yet/);
    expect(periodProblem("2024-01", 25, now)).toMatch(/1 to 24 months/);
    expect(periodProblem("2026-13", 1, now)).toMatch(/YYYY-MM/);
    expect(periodProblem("2019-01", 1, now)).toMatch(/from 2020/);
  });

  it("18 month-pages add up to exactly one query over the whole period", async () => {
    const months: MonthTotals[] = [];
    for (let i = 1; i <= 18; i++) {
      const { year, month } = monthOf("2025-07", i);
      months.push(await as(A, (tx) => readMonth(tx, A, year, month)));
    }
    const whole = (
      await as(A, (tx) =>
        tx.query<{ orders: number; revenue: string }>(
          `SELECT count(DISTINCT o.order_id)::int AS orders, COALESCE(sum(i.quantity * i.unit_price), 0)::numeric(14,2)::text AS revenue
             FROM orders o JOIN order_items i USING (org_id, order_id)
            WHERE o.order_date >= '2025-07-01' AND o.order_date < '2027-01-01'`,
        ),
      )
    ).rows[0]!;
    const report = buildReport(2025, months);
    expect(report.period).toEqual({ from: "2025-07", to: "2026-12", months: 18 });
    expect([report.orders, report.revenue]).toEqual([whole.orders, whole.revenue]);
  });
});

describe("a REAL report row, as a task", () => {
  it("running → working (the stage is the progress message), with ISO times", async () => {
    const id = newReportId(A);
    await as(A, (tx) => recordReport(tx, A, id, 2025, "ayesha"));
    await as(A, (tx) => setStage(tx, A, id, "reading orders, month 4 of 18 (2025-07 to 2026-12)"));
    const task = taskFromReport(await row(A, id), "running");
    expect(task).toMatchObject({ resultType: "complete", taskId: id, status: "working", statusMessage: "reading orders, month 4 of 18 (2025-07 to 2026-12)" });
    expect(task.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(taskFromReport(await row(A, id), "errored")).toMatchObject({ status: "failed", error: { code: -32603 } });
  });

  it("waiting for confirmation → input_required with one form-mode elicitation", async () => {
    const id = newReportId(A);
    await as(A, (tx) => recordReport(tx, A, id, 2025, "ayesha"));
    await as(A, (tx) => setStage(tx, A, id, confirmStage("2025-07", 18)));
    const task = taskFromReport(await row(A, id), "waiting") as { status: string; inputRequests: Record<string, any> };
    expect(task.status).toBe("input_required");
    expect(Object.keys(task.inputRequests)).toEqual([CONFIRM_KEY]);
    expect(task.inputRequests[CONFIRM_KEY].params.requestedSchema.required).toEqual(["confirm"]);
  });

  it("saved → completed, with the report as the tool result, and it stays the same after publishing", async () => {
    const id = newReportId(A);
    await as(A, (tx) => recordReport(tx, A, id, 2025, "ayesha"));
    await as(A, (tx) => saveReport(tx, A, id, buildReport(2025, [])));
    const ready = taskFromReport(await row(A, id), "waiting") as { status: string; result: { content: { text: string }[]; isError: boolean } };
    expect(ready.status).toBe("completed");
    expect(ready.result.isError).toBe(false);
    expect(ready.result.content[0]!.text).toMatch(/is ready[\s\S]*needs a company admin's approval/);
    await as(A, (tx) => endReport(tx, A, id, { status: "published", approvedBy: "ali" }));
    expect((taskFromReport(await row(A, id), "complete") as { result: unknown }).result).toEqual(ready.result);
  });

  it("refused or expired before any report → cancelled with the reason; failed → failed", async () => {
    const gone = newReportId(A);
    await as(A, (tx) => recordReport(tx, A, gone, 2025, "ayesha"));
    await as(A, (tx) => endReport(tx, A, gone, { status: "refused", reason: "Cancelled: the person who started this report was removed." }));
    expect(taskFromReport(await row(A, gone), "complete")).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/removed/) });
    const broke = newReportId(A);
    await as(A, (tx) => recordReport(tx, A, broke, 2025, "ayesha"));
    await as(A, (tx) => endReport(tx, A, broke, { status: "failed", reason: "The report job could not be started." }));
    expect(taskFromReport(await row(A, broke), "errored")).toMatchObject({ status: "failed", error: { message: "The report job could not be started." } });
  });
});

describe("starting a report writes the row FIRST, so the task handle always resolves", () => {
  const now = new Date("2026-12-07T12:00:00Z");

  it("the row exists before the run is created, and the run gets the period and the envelope", async () => {
    let seenRow = false;
    let params: ReportParams | undefined;
    const workflow = {
      async create(opts: { id: string; params: ReportParams }) {
        seenRow = (await row(A, opts.id)).status === "running";
        params = opts.params;
      },
    } as unknown as Workflow<ReportParams>;
    const started = await startReport(tenantOf(A), dbFor(A), workflow, { from: "2025-07", months: 18 }, now);
    expect(started).toMatchObject({ ok: true, months: 18, label: "2025-07 to 2026-12" });
    expect(seenRow).toBe(true);
    expect(params).toMatchObject({ envelope: { orgId: A, userId: "ayesha" }, year: 2025, from: "2025-07", months: 18 });
  });

  it("if the run can't be created, the row is marked failed and the caller is told", async () => {
    const ids: string[] = [];
    const workflow = {
      async create(opts: { id: string }) {
        ids.push(opts.id);
        throw new Error("engine down");
      },
    } as unknown as Workflow<ReportParams>;
    await expect(startReport(tenantOf(A), dbFor(A), workflow, { from: "2026-01", months: 3 }, now)).rejects.toThrow(/could not be started/);
    expect((await row(A, ids[0]!)).status).toBe("failed");
  });

  it("TENANT ISOLATION: company C can't read the task A started, even with its id", async () => {
    let id = "";
    const workflow = { async create(o: { id: string }) { id = o.id; } } as unknown as Workflow<ReportParams>;
    await startReport(tenantOf(A), dbFor(A), workflow, { from: "2026-01", months: 2 }, now);
    await expect(as(C, (tx) => readReport(tx, C, id))).rejects.toThrow(/No report/);
    await expect(as(C, (tx) => readReport(tx, A, id))).rejects.toThrow(/No report/);
  });
});
