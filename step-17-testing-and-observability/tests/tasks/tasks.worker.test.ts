/**
 * Step 14 — the MCP Tasks extension in the real Workers runtime.
 *
 * Two kinds of test:
 *  1. Through /mcp with real sign-in: what a client sees (the extension advertised, the
 *     capability rule, another company's task id refused, bad input never becomes a task).
 *  2. The task handler and the Workflow together: the REAL Workflow engine runs the report,
 *     waits for the size confirmation, and is terminated by a cancel. Worker tests never reach
 *     Neon, so the report row lives in a small in-memory stand-in for the `reports` table, and
 *     the Workflow's database steps get mock results. The role checks use the real local D1.
 */
import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { ReportParams } from "../../src/report-workflow";
import { type MonthTotals, type ReportRow, newReportId } from "../../src/reports";
import type { Sql } from "../../src/sales";
import { CONFIRM_KEY, TASKS_EXTENSION, type TaskDeps, cancelRun, handleTaskRpc } from "../../src/tasks";
import type { TenantContext } from "../../src/tenant";
import { mcp } from "../../test/helpers";
import { type SignedInUser, connectNewUser, registerClient } from "../../test/oauth";

const WITH_TASKS = { extensions: { [TASKS_EXTENSION]: {} } };
const meta = { _meta: { "io.modelcontextprotocol/clientCapabilities": WITH_TASKS } };
const org = (u: SignedInUser) => u.claims.org_id as string;
const sub = (u: SignedInUser) => u.claims.sub as string;
const removeMember = (u: SignedInUser) => env.DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(org(u), sub(u)).run();

let client: string;
let alice: SignedInUser; // company A
let bob: SignedInUser; // company B
beforeAll(async () => {
  client = await registerClient();
  alice = await connectNewUser(client, "AliceTasks");
  bob = await connectNewUser(client, "BobTasks");
}, 60_000);

// --------------------------------------------------------- 1. through /mcp

describe("Tasks at the front door (real sign-in)", () => {
  it("the server advertises the Tasks extension in server/discover", async () => {
    const r = await mcp("server/discover", {}, 1, alice.accessToken);
    expect(r.body.result?.capabilities?.extensions).toHaveProperty([TASKS_EXTENSION]);
  });

  it("tasks/* from a client that did NOT declare Tasks is refused with -32021", async () => {
    const r = await mcp("tasks/get", { taskId: newReportId(org(alice)) }, 1, alice.accessToken);
    expect(r.body.error?.code).toBe(-32021);
  });

  it("TENANT ISOLATION: tasks/get, tasks/update and tasks/cancel refuse another company's task id as 'not found'", async () => {
    const theirs = newReportId(org(bob)); // a well-formed id of company B, asked by A
    for (const [method, extra] of [
      ["tasks/get", {}],
      ["tasks/update", { inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } } }],
      ["tasks/cancel", {}],
    ] as const) {
      const r = await mcp(method, { taskId: theirs, ...extra }, 1, alice.accessToken, WITH_TASKS);
      expect(r.body.error, method).toEqual({ code: -32602, message: "Failed to retrieve task: Task not found" });
    }
    // garbage ids get exactly the same answer
    const junk = await mcp("tasks/get", { taskId: "rpt-x; DROP TABLE reports" }, 1, alice.accessToken, WITH_TASKS);
    expect(junk.body.error?.message).toBe("Failed to retrieve task: Task not found");
  });

  it("without a token, tasks/get is a 401 like every other call", async () => {
    const r = await mcp("tasks/get", { taskId: newReportId(org(alice)) }, 1, undefined, WITH_TASKS);
    expect(r.status).toBe(401);
  });

  it("a period in the future is refused at once as a plain tool error: no task is created", async () => {
    const r = await mcp("tools/call", { name: "generate_sales_report", arguments: { from: "2099-01", months: 3 } }, 1, alice.accessToken, WITH_TASKS);
    expect(r.body.result?.resultType).not.toBe("task");
    expect(r.body.result?.isError).toBe(true);
    expect(r.body.result?.content?.[0]?.text).toMatch(/hasn't happened yet/);
    const tooLong = await mcp("tools/call", { name: "generate_sales_report", arguments: { from: "2024-01", months: 30 } }, 1, alice.accessToken, WITH_TASKS);
    expect(tooLong.body.result?.isError).toBe(true);
  });

  it("an unknown tasks method (tasks/result was removed) is 'method not found'", async () => {
    const r = await mcp("tasks/result", { taskId: newReportId(org(alice)) }, 1, alice.accessToken, WITH_TASKS);
    expect(r.body.error?.code).toBe(-32601);
  });

  it("the fallback tools are listed, honest, and take no company or user", async () => {
    const tools = (await mcp("tools/list", {}, 1, alice.accessToken)).body.result?.tools as {
      name: string;
      inputSchema: { properties: Record<string, unknown> };
      annotations?: Record<string, boolean>;
      _meta?: { ui?: { resourceUri?: string } };
    }[];
    const by = (n: string) => tools.find((t) => t.name === n)!;
    expect(by("generate_sales_report")._meta?.ui?.resourceUri).toBe("ui://stockroom/task-status.html");
    expect(by("generate_sales_report").annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
    expect(by("cancel_sales_report").annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    for (const n of ["generate_sales_report", "confirm_sales_report", "cancel_sales_report", "start_sales_report", "get_report_status"]) {
      expect(Object.keys(by(n).inputSchema.properties).join(","), n).not.toMatch(/org|user|company|tenant/i);
    }
  });
});

// ------------------------------------------ 2. the handler with the real Workflow engine

/** A tiny stand-in for the company's `reports` table: just the queries tasks.ts makes. */
function fakeReports(rows: Map<string, ReportRow>): () => Promise<Sql> {
  const sql: Sql = {
    async query<T>(text: string, params: unknown[] = []) {
      const row = rows.get(String(params[1]));
      if (text.startsWith("SELECT report_id")) return { rows: (row ? [row] : []) as T[] };
      if (row && text.startsWith("UPDATE reports SET stage") && row.status === "running") row.stage = String(params[2]);
      if (row && text.startsWith("UPDATE reports SET status = $3") && ["running", "awaiting_approval"].includes(row.status)) {
        row.status = String(params[2]);
        row.stop_reason = String(params[3]);
      }
      return { rows: [] as T[] };
    },
  };
  return async () => sql;
}

const month = (i: number): MonthTotals => ({ month: `m${i}`, orders: 1, units: 1, revenue: 100, products: { Tea: 100 }, customers: { Shop: 100 } });

function rowFor(user: SignedInUser, reportId: string, stage: string): ReportRow {
  return {
    report_id: reportId,
    year: 2025,
    status: "running",
    stage,
    summary: null,
    stop_reason: null,
    started_by: sub(user),
    approved_by: null,
    started_at: "",
    created_iso: "2026-12-07T10:00:00Z",
    updated_iso: "2026-12-07T10:00:00Z",
  };
}

function depsFor(user: SignedInUser, rows: Map<string, ReportRow>, role: TenantContext["role"] = "admin"): TaskDeps {
  return {
    tenant: { orgId: org(user), userId: sub(user), role, requestId: "r" },
    db: fakeReports(rows),
    workflow: env.SALES_REPORT,
    rateLimited: async () => null,
  };
}

const rpc = (method: string, params: Record<string, unknown>) => ({ jsonrpc: "2.0" as const, id: 7, method, params: { ...params, ...meta } });

/** An 18-month run (more than a year), with every Neon step mocked. */
async function longRun(user: SignedInUser, mocks: (m: any) => Promise<void> = async () => {}) {
  const reportId = newReportId(org(user));
  const params: ReportParams = { envelope: { orgId: org(user), userId: sub(user), requestId: "r" }, reportId, year: 2025, from: "2025-07", months: 18 };
  const run = await introspectWorkflowInstance(env.SALES_REPORT, reportId);
  await run.modify(async (m) => {
    for (let i = 1; i <= 18; i++) await m.mockStepResult({ name: `read month ${i}` }, month(i));
    for (const name of ["ask to confirm size", "record confirmation", "save report", "record no answer", "record cancellation", "record refusal"]) {
      await m.mockStepResult({ name }, "saved");
    }
    await m.disableRetryDelays();
    await mocks(m);
  });
  return { run, reportId, params };
}

describe("a report longer than a year: input_required, answered through tasks/update", () => {
  it("tasks/get shows input_required with a form; the starter's YES (tasks/update) lets the run read all 18 months", async () => {
    const { run, reportId, params } = await longRun(alice);
    await using _ = run;
    const rows = new Map([[reportId, rowFor(alice, reportId, "waiting for your confirmation: 18-month report, 2025-07 to 2026-12")]]);
    const deps = depsFor(alice, rows);
    await env.SALES_REPORT.create({ id: reportId, params });

    const asked = (await handleTaskRpc(rpc("tasks/get", { taskId: reportId }), deps))!.result as Record<string, any>;
    expect(asked).toMatchObject({ resultType: "complete", taskId: reportId, status: "input_required", pollIntervalMs: 3000 });
    expect(asked.inputRequests[CONFIRM_KEY]).toMatchObject({ method: "elicitation/create", params: { mode: "form" } });
    expect(asked.inputRequests[CONFIRM_KEY].params.message).toMatch(/18 months of orders \(2025-07 to 2026-12\)/);

    await run.waitForStepResult({ name: "ask to confirm size" });
    const ack = await handleTaskRpc(rpc("tasks/update", { taskId: reportId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } } }), deps);
    expect(ack).toEqual({ jsonrpc: "2.0", id: 7, result: { resultType: "complete" } });
    // The next poll no longer asks the same question.
    expect(((await handleTaskRpc(rpc("tasks/get", { taskId: reportId }), deps))!.result as { status: string }).status).toBe("working");

    expect(await run.waitForStepResult({ name: "re-check starter after answer" })).toEqual({ ok: true });
    const summary = (await run.waitForStepResult({ name: "compute totals" })) as { orders: number; period: { months: number } };
    expect(summary).toMatchObject({ orders: 18, period: { months: 18 } });
  });

  it("AUTHORITY AT RUN TIME: the starter is REMOVED while the task waits → the task is cancelled, nothing is read", async () => {
    const leaver = await connectNewUser(client, "LeaverTasks");
    // "check starter" ran while they were still a member; then they are removed during the wait.
    const { run, reportId, params } = await longRun(leaver, async (m) => {
      await m.mockStepResult({ name: "check starter" }, "admin");
      await m.mockEvent({ type: "size-confirmation", payload: { userId: sub(leaver), accept: true } });
    });
    await using _ = run;
    await removeMember(leaver);
    await env.SALES_REPORT.create({ id: reportId, params });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "cancelled", reason: expect.stringMatching(/removed from the company while it waited/) });
  });

  it("an answer that is not the starter's own is refused by the run itself", async () => {
    const { run, reportId, params } = await longRun(alice, async (m) => {
      await m.mockEvent({ type: "size-confirmation", payload: { userId: sub(bob), accept: true } });
    });
    await using _ = run;
    await env.SALES_REPORT.create({ id: reportId, params });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "cancelled", reason: expect.stringMatching(/did not come from the person who started/) });
  });

  it("tasks/update from ANOTHER user of the same company is refused, and sends nothing", async () => {
    const colleague = await connectNewUser(client, "ColleagueTasks");
    const reportId = newReportId(org(colleague));
    const rows = new Map([[reportId, { ...rowFor(colleague, reportId, "waiting for your confirmation: 18-month report, 2025-07 to 2026-12"), started_by: "someone-else" }]]);
    const r = await handleTaskRpc(rpc("tasks/update", { taskId: reportId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } } }), depsFor(colleague, rows));
    expect(r?.error).toMatchObject({ code: -32602, message: expect.stringMatching(/Only the person who started this task/) });
    expect(rows.get(reportId)!.stage).toMatch(/^waiting for your confirmation/); // untouched
  });

  it("a NO answer cancels the report", async () => {
    const { run, reportId, params } = await longRun(alice, async (m) => {
      await m.mockEvent({ type: "size-confirmation", payload: { userId: sub(alice), accept: false } });
    });
    await using _ = run;
    await env.SALES_REPORT.create({ id: reportId, params });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "cancelled", reason: expect.stringMatching(/was not confirmed/) });
  });

  it("nobody answers in time: the run expires without reading anything", async () => {
    const { run, reportId, params } = await longRun(alice, async (m) => {
      await m.forceEventTimeout({ name: "wait for size confirmation" });
    });
    await using _ = run;
    await env.SALES_REPORT.create({ id: reportId, params });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "expired" });
  });
});

describe("cancelling a task terminates its Workflow run", () => {
  it("tasks/cancel stops the waiting run, records why, and tasks/get then says cancelled", async () => {
    const { run, reportId, params } = await longRun(alice);
    await using _ = run;
    const rows = new Map([[reportId, rowFor(alice, reportId, "waiting for your confirmation: 18-month report, 2025-07 to 2026-12")]]);
    const deps = depsFor(alice, rows);
    await env.SALES_REPORT.create({ id: reportId, params });
    await run.waitForStepResult({ name: "ask to confirm size" });

    expect(await handleTaskRpc(rpc("tasks/cancel", { taskId: reportId }), deps)).toEqual({ jsonrpc: "2.0", id: 7, result: { resultType: "complete" } });
    await run.waitForStatus("terminated");
    expect((await (await env.SALES_REPORT.get(reportId)).status()).status).toBe("terminated");
    expect(rows.get(reportId)).toMatchObject({ status: "refused", stop_reason: expect.stringMatching(/Cancelled by the person who started it/) });
    const after = (await handleTaskRpc(rpc("tasks/get", { taskId: reportId }), deps))!.result as Record<string, unknown>;
    expect(after).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/Cancelled/) });
  });

  it("a plain member can't cancel someone else's report; the run keeps going", async () => {
    const reportId = newReportId(org(alice));
    const rows = new Map([[reportId, { ...rowFor(alice, reportId, "reading orders, month 2 of 12 (2026)"), started_by: "someone-else" }]]);
    expect(await cancelRun(depsFor(alice, rows, "member"), rows.get(reportId)!)).toBe("forbidden");
    expect(rows.get(reportId)!.status).toBe("running");
  });
});
