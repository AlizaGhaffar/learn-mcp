import { ToolInputError, forTenant } from "./orders";
import { span } from "./trace";
import type { ReportParams } from "./report-workflow";
import { endReport, newReportId, periodLabel, periodProblem, recordReport } from "./reports";
import type { Sql } from "./sales";
import type { TenantContext } from "./tenant";
import { tenantEnvelope } from "./tenant-keys";

/**
 * Starting a report, shared by the three ways in (step 14):
 *  - start_sales_report (step 13's tool, a calendar year),
 *  - generate_sales_report as a plain tool (clients without the Tasks extension),
 *  - generate_sales_report as an MCP TASK (clients that declare io.modelcontextprotocol/tasks).
 *
 * The order matters: the report row is written FIRST and the Workflow run created second,
 * so by the time anyone holds the id (a task handle included), tasks/get can find it.
 */
export interface Period {
  from: string; // YYYY-MM
  months: number; // 1..24
}

export type Started = { ok: true; reportId: string; label: string; months: number } | { ok: false; message: string };

export async function startReport(
  tenant: TenantContext,
  db: () => Promise<Sql>,
  workflow: Workflow<ReportParams>,
  period: Period,
  now = new Date(),
): Promise<Started> {
  const problem = periodProblem(period.from, period.months, now);
  if (problem) return { ok: false, message: problem };
  const year = Number(period.from.slice(0, 4));
  const reportId = newReportId(tenant.orgId);
  await forTenant(await db(), tenant.orgId, (tx) => recordReport(tx, tenant.orgId, reportId, year, tenant.userId));
  // A plain year keeps step 13's params exactly, so its runs look the same as before.
  const isYear = period.from.endsWith("-01") && period.months === 12;
  const params: ReportParams = isYear
    ? { envelope: tenantEnvelope(tenant), reportId, year }
    : { envelope: tenantEnvelope(tenant), reportId, year, from: period.from, months: period.months };
  try {
    await span("workflow.create", () => workflow.create({ id: reportId, params }), { workflow: "sales-report" });
  } catch (err) {
    console.error(JSON.stringify({ org: tenant.orgId, report: reportId, event: "workflow_create_failed", error: (err as Error)?.name }));
    await forTenant(await db(), tenant.orgId, (tx) => endReport(tx, tenant.orgId, reportId, { status: "failed", reason: "The report job could not be started." }));
    throw new ToolInputError("The report job could not be started. Nothing was built; try again in a minute.");
  }
  return { ok: true, reportId, label: periodLabel(period.from, period.months), months: period.months };
}
