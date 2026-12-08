import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { roleIn } from "./auth";
import { planAllowsBackground } from "./plan-gate";
import { forTenant } from "./orders";
import { connectionForRequest } from "./postgres";
import {
  CONFIRM_ABOVE_MONTHS,
  CONFIRMED_STAGE,
  type Ending,
  type SizeAnswer,
  SIZE_EVENT,
  type MonthTotals,
  buildReport,
  confirmStage,
  endReport,
  monthOf,
  periodLabel,
  readMonth,
  reportBelongsTo,
  rightsToPublish,
  saveReport,
  setStage,
} from "./reports";
import { createTenantRouter } from "./router";
import type { Sql } from "./sales";
import type { TenantEnvelope } from "./tenant-keys";

/**
 * What starts a run: the tenant envelope (step 7), the report, and its period. A year report
 * (start_sales_report) leaves `from` and `months` out: January to December of `year`.
 */
export interface ReportParams {
  envelope: TenantEnvelope;
  reportId: string;
  year: number;
  /** Step 14: first month, YYYY-MM, and how many months (1..24). */
  from?: string;
  months?: number;
}

// The size question's event lives in reports.ts (no Cloudflare imports, so Node tests can use it).
export { SIZE_EVENT, type SizeAnswer } from "./reports";
/** How long a long report waits for its starter's answer before it gives up. */
export const SIZE_TIMEOUT = "1 day";

/** What approve_report sends to a waiting run. */
export interface ApprovalPayload {
  approverId: string;
  requestId: string;
}

export const APPROVAL_EVENT = "report-approval";
/** How long a finished report waits for an admin before it expires. A waiting run uses no CPU. */
export const APPROVAL_TIMEOUT = "3 days";

export type ReportOutcome =
  | { status: "published"; reportId: string; approvedBy: string }
  | { status: "refused" | "expired" | "cancelled"; reportId: string; reason: string };

/** Each database step: a few tries, a growing pause between them, and a time limit. */
const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

/**
 * The year-end sales report as a Cloudflare Workflow: a job of NAMED STEPS whose results
 * Cloudflare saves. If the machine running it dies, or the Worker is redeployed, the run
 * continues from the last finished step instead of starting again, and a failed step is
 * retried on its own. A run can also wait (for an approval, up to 3 days) using no CPU.
 *
 *   check starter → [more than 12 months: ask to confirm size → wait for the answer
 *   → re-check the starter] → read month 1 … read month N → compute totals → save report
 *   → wait for approval → re-check rights → publish
 *
 * Rules that make this safe (Cloudflare's "rules of Workflows"):
 * - every step is idempotent (see src/reports.ts), because it may run more than once;
 * - nothing lives in variables between steps except values returned BY steps;
 * - the company comes from the envelope, and every query goes through the tenant router.
 */
export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<ReportOutcome> {
    const { envelope, reportId, year } = event.payload;
    const from = event.payload.from ?? `${year}-01`;
    const count = event.payload.months ?? 12;
    // The run id IS the report id, and it names the company: a mismatched envelope is refused
    // without touching any database.
    if (event.instanceId !== reportId || !reportBelongsTo(reportId, envelope.orgId)) {
      return { status: "refused", reportId, reason: "Not run: this report does not belong to the company in its envelope." };
    }
    const { orgId, userId } = envelope;
    const db = <T>(fn: (tx: Sql) => Promise<T>) => this.withCompanyDb(envelope, fn);
    const end = async (name: string, ending: Ending) => {
      await step.do(name, DB_STEP, async () => {
        await db((tx) => endReport(tx, orgId, reportId, ending));
        return "saved";
      });
    };

    // 1. The starter may have been removed between the tool call and this first step.
    const starterRole = await step.do("check starter", async () => (await roleIn(orgId, userId)) ?? "none");
    if (starterRole === "none") {
      const reason = "Not built: the person who started this report is no longer a member of the company.";
      await end("record refusal", { status: "refused", reason });
      return { status: "refused", reportId, reason };
    }

    // 1b. STEP 14: more than a year of orders is a big job, so the starter confirms it first.
    //     The stage tells tasks/get to show the task as input_required with a form; the
    //     answer comes back through tasks/update as an event. Waiting costs nothing.
    if (count > CONFIRM_ABOVE_MONTHS) {
      await step.do("ask to confirm size", DB_STEP, async () => {
        await db((tx) => setStage(tx, orgId, reportId, confirmStage(from, count)));
        return "asked";
      });
      let answer: { payload: SizeAnswer };
      try {
        answer = await step.waitForEvent<SizeAnswer>("wait for size confirmation", { type: SIZE_EVENT, timeout: SIZE_TIMEOUT });
      } catch {
        const reason = `Not built: nobody confirmed the ${count}-month report within a day.`;
        await end("record no answer", { status: "expired", reason });
        return { status: "expired", reportId, reason };
      }
      // AUTHORITY AT RUN TIME: the answer may come hours later. It must be the starter's own,
      // and the starter must STILL be in the company now (asked again here, not remembered).
      const verdict = await step.do("re-check starter after answer", async (): Promise<{ ok: true } | { ok: false; reason: string }> => {
        if (answer.payload.userId !== userId) return { ok: false, reason: "Cancelled: the answer did not come from the person who started this report." };
        if ((await roleIn(orgId, userId)) === null) {
          return { ok: false, reason: "Cancelled: the person who started this report was removed from the company while it waited for their answer." };
        }
        if (!answer.payload.accept) return { ok: false, reason: `Cancelled: the ${count}-month report was not confirmed.` };
        return { ok: true };
      });
      if (!verdict.ok) {
        await end("record cancellation", { status: "refused", reason: verdict.reason });
        return { status: "cancelled", reportId, reason: verdict.reason };
      }
      await step.do("record confirmation", DB_STEP, async () => {
        await db((tx) => setStage(tx, orgId, reportId, CONFIRMED_STAGE));
        return "saved";
      });
    }

    // 1c. STEP 20: the plan may have been cancelled or downgraded since the tool call (a
    //     webhook can arrive at any time). Reports need a paid plan, asked NOW, not remembered.
    const PLAN_STOP = "Stopped: the company's plan no longer includes background reports (it was cancelled or downgraded). Nothing more was read.";
    if (!(await step.do("check plan before reading", () => planAllowsBackground(orgId)))) {
      await end("record plan stop", { status: "refused", reason: PLAN_STOP });
      return { status: "refused", reportId, reason: PLAN_STOP };
    }

    // 2. Read the period one month at a time: small steps, each saved when done, so a
    //    failure in month 9 retries month 9 only. Each step only READS (plus the stage label).
    const months: MonthTotals[] = [];
    for (let i = 1; i <= count; i++) {
      const { year: y, month: m } = monthOf(from, i);
      months.push(
        await step.do(`read month ${i}`, DB_STEP, () =>
          db(async (tx) => {
            await setStage(tx, orgId, reportId, `reading orders, month ${i} of ${count} (${periodLabel(from, count)})`);
            return readMonth(tx, orgId, y, m);
          }),
        ),
      );
    }

    // 3. Pure arithmetic: the same months always give the same report.
    const summary = await step.do("compute totals", async () => buildReport(year, months));

    // 4. Save it; the report now waits for an admin.
    await step.do("save report", DB_STEP, async () => {
      await db((tx) => saveReport(tx, orgId, reportId, summary));
      return "saved";
    });

    // 5. Wait for approve_report. Until it comes the run is paused: no CPU, no cost.
    let approval: { payload: ApprovalPayload };
    try {
      approval = await step.waitForEvent<ApprovalPayload>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
    } catch {
      const reason = "Nobody approved the report within 3 days.";
      await end("record expiry", { status: "expired", reason });
      return { status: "expired", reportId, reason };
    }
    const approverId = approval.payload.approverId;

    // 6. AUTHORITY AT RUN TIME: the approval may be minutes or days old. Ask the auth
    //    database NOW whether the approver is still an admin and the starter still a member.
    const rights = await step.do("re-check rights", () => rightsToPublish(roleIn, orgId, userId, approverId));
    if (!rights.ok) {
      await end("record refusal after approval", { status: "refused", reason: rights.reason });
      return { status: "refused", reportId, reason: rights.reason };
    }

    // 6b. STEP 20: and once more before publishing, since the wait for approval can be days.
    if (!(await step.do("check plan before publishing", () => planAllowsBackground(orgId)))) {
      const reason = "Not published: the company's plan no longer includes background reports (it was cancelled or downgraded).";
      await end("record plan stop before publishing", { status: "refused", reason });
      return { status: "refused", reportId, reason };
    }

    // 7. Publish. Only moves a report that is awaiting approval, so a retry can't do it twice.
    await end("publish", { status: "published", approvedBy: approverId });
    return { status: "published", reportId, approvedBy: approverId };
  }

  /** The company's database (shared or its own) through the tenant router, one transaction, then closed. */
  private async withCompanyDb<T>(envelope: TenantEnvelope, fn: (tx: Sql) => Promise<T>): Promise<T> {
    const tenant = { orgId: envelope.orgId, userId: envelope.userId, role: "member" as const, requestId: envelope.requestId };
    const router = createTenantRouter(tenant, (tier) =>
      connectionForRequest(tier === "shared" ? this.env.HYPERDRIVE.connectionString : this.env.HYPERDRIVE_ENTERPRISE.connectionString),
    );
    try {
      return await forTenant(await router.db(), envelope.orgId, fn);
    } finally {
      await router.close();
    }
  }
}
