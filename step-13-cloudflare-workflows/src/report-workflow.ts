import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { roleIn } from "./auth";
import { forTenant } from "./orders";
import { connectionForRequest } from "./postgres";
import {
  type Ending,
  type MonthTotals,
  buildReport,
  endReport,
  readMonth,
  reportBelongsTo,
  rightsToPublish,
  saveReport,
  setStage,
} from "./reports";
import { createTenantRouter } from "./router";
import type { Sql } from "./sales";
import type { TenantEnvelope } from "./tenant-keys";

/** What start_sales_report passes to a run: the tenant envelope (step 7), the report and the year. */
export interface ReportParams {
  envelope: TenantEnvelope;
  reportId: string;
  year: number;
}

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
  | { status: "refused" | "expired"; reportId: string; reason: string };

/** Each database step: a few tries, a growing pause between them, and a time limit. */
const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

/**
 * The year-end sales report as a Cloudflare Workflow: a job of NAMED STEPS whose results
 * Cloudflare saves. If the machine running it dies, or the Worker is redeployed, the run
 * continues from the last finished step instead of starting again, and a failed step is
 * retried on its own. A run can also wait (for an approval, up to 3 days) using no CPU.
 *
 *   check starter → read month 1 … read month 12 → compute totals → save report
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

    // 2. Read the year one month at a time: twelve small steps, each saved when done, so a
    //    failure in month 9 retries month 9 only. Each step only READS (plus the stage label).
    const months: MonthTotals[] = [];
    for (let m = 1; m <= 12; m++) {
      months.push(
        await step.do(`read month ${m}`, DB_STEP, () =>
          db(async (tx) => {
            await setStage(tx, orgId, reportId, `reading orders, month ${m} of 12`);
            return readMonth(tx, orgId, year, m);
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
