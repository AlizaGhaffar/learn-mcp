/**
 * Step 13 — the report Workflow and its tools, in the real Workers runtime.
 *
 * The Workflow runs for real here (Cloudflare's test engine): its steps, its wait for the
 * approval event, its timeout and its retries. Steps that need Neon are given mock results
 * (worker tests never reach a database); the steps that decide who may do what ("check
 * starter", "re-check rights") are NOT mocked: they ask the real local auth database (D1),
 * where the tests demote and remove people. The database writes themselves are tested
 * against real Postgres in reports.db.test.ts.
 */
import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { ReportOutcome, ReportParams } from "../../src/report-workflow";
import { APPROVAL_EVENT } from "../../src/report-workflow";
import { type MonthTotals, newReportId } from "../../src/reports";
import { mcp } from "../../test/helpers";
import { type SignedInUser, connectNewUser, registerClient } from "../../test/oauth";

type Tool = { name: string; inputSchema: { properties: Record<string, unknown> }; annotations?: Record<string, boolean> };
type Reply = Awaited<ReturnType<typeof mcp>>;
const call = (user: SignedInUser, name: string, args: Record<string, unknown> = {}): Promise<Reply> =>
  mcp("tools/call", { name, arguments: args }, 1, user.accessToken);
const text = (r: Reply) => String(r.body.result?.content?.[0]?.text ?? r.body.error?.message ?? "");
const org = (u: SignedInUser) => u.claims.org_id as string;
const sub = (u: SignedInUser) => u.claims.sub as string;
const setRole = (u: SignedInUser, role: string) =>
  env.DB.prepare("UPDATE member SET role = ? WHERE organizationId = ? AND userId = ?").bind(role, org(u), sub(u)).run();
const removeMember = (u: SignedInUser) => env.DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(org(u), sub(u)).run();

/** What one month's read step would return; Neon isn't reachable in worker tests. */
const month = (m: number): MonthTotals => ({
  month: `2026-${String(m).padStart(2, "0")}`,
  orders: m,
  units: m * 2,
  revenue: m * 1000,
  products: { "Sugar 5kg": m * 600, "Cooking Oil 5L": m * 400 },
  customers: { "Quetta Mart": m * 1000 },
});

/** Mocks every Neon step; leaves the role checks, the arithmetic and the wait real. */
async function mockDatabaseSteps(m: Parameters<Parameters<Awaited<ReturnType<typeof introspectWorkflowInstance>>["modify"]>[0]>[0]) {
  for (let i = 1; i <= 12; i++) await m.mockStepResult({ name: `read month ${i}` }, month(i));
  for (const name of ["save report", "publish", "record refusal", "record refusal after approval", "record expiry"]) {
    await m.mockStepResult({ name }, "saved");
  }
  await m.disableRetryDelays();
}

const paramsFor = (u: SignedInUser, reportId = newReportId(org(u))): ReportParams => ({
  envelope: { orgId: org(u), userId: sub(u), requestId: crypto.randomUUID() },
  reportId,
  year: 2026,
});

let client: string;
let admin: SignedInUser;
let other: SignedInUser;
beforeAll(async () => {
  client = await registerClient();
  admin = await connectNewUser(client, "Approver");
  other = await connectNewUser(client, "OtherCompany");
}, 60_000);

// --------------------------------------------------------------- the Workflow

describe("the report Workflow (durable steps, a wait, the re-check)", () => {
  it("builds the report from 12 month steps, waits, and publishes after an admin's approval", async () => {
    const params = paramsFor(admin);
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, params.reportId);
    await run.modify(async (m) => {
      await mockDatabaseSteps(m);
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: sub(admin), requestId: "r" } });
    });
    await env.SALES_REPORT.create({ id: params.reportId, params });
    // compute totals really ran on the 12 months: 1+2+…+12 = 78 orders, PKR 78,000.
    const summary = (await run.waitForStepResult({ name: "compute totals" })) as { orders: number; revenue: string; best_month: string };
    expect(summary).toMatchObject({ orders: 78, revenue: "78000.00", best_month: "2026-12" });
    expect(await run.waitForStepResult({ name: "re-check rights" })).toEqual({ ok: true });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "published", reportId: params.reportId, approvedBy: sub(admin) } satisfies ReportOutcome);
  });

  it("AUTHORITY AT RUN TIME: the approver is DEMOTED between approval and publish → not published", async () => {
    const approver = await connectNewUser(client, "Demoted");
    const params = paramsFor(approver);
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, params.reportId);
    await run.modify(async (m) => {
      await mockDatabaseSteps(m);
      // The approval was sent while they were an admin (approve_report checked that)…
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: sub(approver), requestId: "r" } });
    });
    // …and by the time the run re-checks, an owner has made them a plain member.
    await setRole(approver, "member");
    await env.SALES_REPORT.create({ id: params.reportId, params });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "refused", reason: expect.stringMatching(/no longer a company admin/) });
  });

  it("the approver REMOVED from the company before publish → not published", async () => {
    const approver = await connectNewUser(client, "Removed");
    const starter = await connectNewUser(client, "Starter");
    // Run as the starter's company, approved by someone who is not (or no longer) in it.
    const params = paramsFor(starter);
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, params.reportId);
    await run.modify(async (m) => {
      await mockDatabaseSteps(m);
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: sub(approver), requestId: "r" } });
    });
    await env.SALES_REPORT.create({ id: params.reportId, params });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "refused", reason: expect.stringMatching(/approved it is no longer a member/) });
  });

  it("a starter removed before the run begins: refused at the first step, nothing is read", async () => {
    const starter = await connectNewUser(client, "Leaver");
    await removeMember(starter);
    const params = paramsFor(starter);
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, params.reportId);
    await run.modify(mockDatabaseSteps);
    await env.SALES_REPORT.create({ id: params.reportId, params });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "refused", reason: expect.stringMatching(/started this report is no longer a member/) });
  });

  it("nobody approves in time: the wait times out and the report expires, unpublished", async () => {
    const params = paramsFor(admin);
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, params.reportId);
    await run.modify(async (m) => {
      await mockDatabaseSteps(m);
      await m.forceEventTimeout({ name: "wait for approval" });
    });
    await env.SALES_REPORT.create({ id: params.reportId, params });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "expired" });
  });

  it("RETRIES: month 3 fails twice (Neon asleep), is retried on its own, and the run still completes", async () => {
    const params = paramsFor(admin);
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, params.reportId);
    await run.modify(async (m) => {
      // The two failures first, then (inside mockDatabaseSteps) the result of the 3rd try.
      await m.mockStepError({ name: "read month 3" }, new Error("Neon is waking up"), 2);
      await mockDatabaseSteps(m);
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: sub(admin), requestId: "r" } });
    });
    await env.SALES_REPORT.create({ id: params.reportId, params });
    expect(await run.waitForStepResult({ name: "read month 3" })).toEqual(month(3));
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "published" });
  });

  it("TENANT ISOLATION: a run whose report id names another company is refused before any step", async () => {
    const params = { ...paramsFor(admin), reportId: newReportId(org(other)) }; // envelope says admin's company
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, params.reportId);
    await run.modify(mockDatabaseSteps);
    await env.SALES_REPORT.create({ id: params.reportId, params });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "refused", reason: expect.stringMatching(/does not belong to the company/) });
  });
});

// ------------------------------------------------------------------- the tools

describe("the three report tools", () => {
  it("are listed with honest annotations and take no company or user", async () => {
    const tools = (await mcp("tools/list", {}, 1, admin.accessToken)).body.result?.tools as Tool[];
    const by = (n: string) => tools.find((t) => t.name === n)!;
    expect(by("start_sales_report").annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
    expect(by("get_report_status").annotations).toMatchObject({ readOnlyHint: true });
    expect(by("approve_report").annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    for (const n of ["start_sales_report", "get_report_status", "approve_report"]) {
      expect(Object.keys(by(n).inputSchema.properties).join(",")).not.toMatch(/org|user|company|tenant/i);
    }
  });

  it("TENANT ISOLATION: status and approval refuse another company's report id before any lookup", async () => {
    const theirs = newReportId(org(other));
    for (const tool of ["get_report_status", "approve_report"]) {
      const r = await call(admin, tool, { report_id: theirs });
      expect(r.body.result?.isError, tool).toBe(true);
      expect(text(r), tool).toMatch(/No report with that id was found in your company/);
    }
    // a malformed id is treated the same way
    expect(text(await call(admin, "get_report_status", { report_id: "rpt-x; DROP TABLE reports" }))).toMatch(/No report with that id/);
  });

  it("a MEMBER can't approve (403)", async () => {
    const member = await connectNewUser(client, "PlainMember");
    await setRole(member, "member");
    const r = await call(member, "approve_report", { report_id: newReportId(org(member)) });
    expect(text(r)).toMatch(/Forbidden \(403\): only company admins can approve reports/);
  });

  it("a report for a year that hasn't started is refused at once", async () => {
    const r = await call(admin, "start_sales_report", { year: new Date().getUTCFullYear() + 1 });
    expect(r.body.result?.isError).toBe(true);
    expect(text(r)).toMatch(/hasn't started yet/);
  });
});
