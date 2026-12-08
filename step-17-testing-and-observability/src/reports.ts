import { ToolInputError } from "./orders";
import type { Sql } from "./sales";

/**
 * Step 13: the year-end sales report, the pieces the Workflow's steps are made of.
 * Step 14: a report may cover any run of 1 to 24 whole months (a PERIOD); a year is
 * just the period that starts in January and lasts 12 months.
 * No Cloudflare imports here, so the Node tests run every piece against real Postgres;
 * src/report-workflow.ts strings them together as durable steps.
 *
 * Every write here is safe to run twice, because Workflows RETRIES a failed step and a
 * step can also run again if the machine dies after doing the work but before its result
 * was saved. So nothing appends or adds: each write sets a row to a known state, and the
 * final ones only move a report forward from the state they expect.
 */

// ------------------------------------------------------------------ report ids

/** Only these characters are allowed in a Workflow instance id, and in our report ids. */
const ORG = /^[A-Za-z0-9_-]{1,64}$/;
const REPORT_ID = /^rpt-([A-Za-z0-9_-]{1,64})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * The report id is ALSO the Workflow instance id, and it starts with the company:
 * rpt-<orgId>-<uuid>. Workflow instance ids are global to the account, so the company
 * in the id is what lets a tool refuse another company's run BEFORE looking it up.
 */
export function newReportId(orgId: string): string {
  if (!ORG.test(orgId)) throw new Error("This company id can't be used in a report id");
  return `rpt-${orgId}-${crypto.randomUUID()}`;
}

/** True only for a well-formed report id of THIS company. */
export function reportBelongsTo(reportId: string, orgId: string): boolean {
  const m = REPORT_ID.exec(reportId);
  return !!m && m[1] === orgId;
}

// -------------------------------------------------------------- the period

/** The longest report a person may ask for. Longer than a year needs their confirmation (step 14). */
export const MAX_MONTHS = 24;
export const CONFIRM_ABOVE_MONTHS = 12;

/** "2026-03" plus 4 → "2026-07". Months are whole calendar months. */
export function addMonths(ym: string, n: number): string {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  const i = y * 12 + (m - 1) + n;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
}

/** The i-th month (1-based) of a period starting at `from`, as numbers for readMonth. */
export function monthOf(from: string, i: number): { year: number; month: number } {
  const [y, m] = addMonths(from, i - 1).split("-").map(Number) as [number, number];
  return { year: y, month: m };
}

/** "2025-07".."2026-12" for 18 months from 2025-07. */
export function periodLabel(from: string, months: number): string {
  const to = addMonths(from, months - 1);
  return from.endsWith("-01") && months === 12 ? from.slice(0, 4) : `${from} to ${to}`;
}

/**
 * A period is allowed when it is 1..24 whole months and has no month in the future.
 * Returns a message the model can act on, or null when it is fine.
 */
export function periodProblem(from: string, months: number, now = new Date()): string | null {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(from)) return "Use YYYY-MM for the first month, for example 2025-07.";
  if (!Number.isInteger(months) || months < 1 || months > MAX_MONTHS) return `A report covers 1 to ${MAX_MONTHS} months.`;
  if (Number(from.slice(0, 4)) < 2020) return "Reports start from 2020.";
  const thisMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const last = addMonths(from, months - 1);
  if (last > thisMonth) return `That period ends in ${last}, which hasn't happened yet. The latest month you can include is ${thisMonth}.`;
  return null;
}

/**
 * While a long report waits for its starter to confirm the size, its stage says so in a
 * fixed form, so tasks/get (step 14) can turn it into an input_required task. ≤ 80 chars.
 */
const CONFIRM_PREFIX = "waiting for your confirmation: ";
export function confirmStage(from: string, months: number): string {
  return `${CONFIRM_PREFIX}${months}-month report, ${periodLabel(from, months)}`;
}
export function parseConfirmStage(stage: string): { months: number; label: string } | null {
  const m = /^waiting for your confirmation: (\d+)-month report, (.+)$/.exec(stage);
  return m ? { months: Number(m[1]), label: m[2]! } : null;
}
export const CONFIRMED_STAGE = "confirmed; reading orders";

/** The starter's answer to "build this long report?", sent to the run by tasks/update (step 14). */
export interface SizeAnswer {
  userId: string;
  accept: boolean;
}
export const SIZE_EVENT = "size-confirmation";

// -------------------------------------------------------------- reading a month

export interface MonthTotals {
  month: string; // YYYY-MM
  orders: number;
  units: number;
  revenue: number; // PKR
  products: Record<string, number>; // product → revenue
  customers: Record<string, number>; // customer → revenue
}

/** One "page" of the year: one month's totals. Read-only, so running it twice is harmless. */
export async function readMonth(tx: Sql, orgId: string, year: number, month: number): Promise<MonthTotals> {
  const from = `${year}-${String(month).padStart(2, "0")}-01`;
  const to = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, "0")}-01`;
  const where = "o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date";
  const head = (
    await tx.query<{ orders: number; units: number; revenue: string }>(
      `SELECT count(DISTINCT o.order_id)::int AS orders, COALESCE(sum(i.quantity), 0)::int AS units,
              COALESCE(sum(i.quantity * i.unit_price), 0)::numeric(14,2)::text AS revenue
         FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE ${where}`,
      [orgId, from, to],
    )
  ).rows[0]!;
  const by = async (sql: string) =>
    Object.fromEntries(
      (await tx.query<{ name: string; revenue: string }>(sql, [orgId, from, to])).rows.map((r) => [r.name, Number(r.revenue)]),
    );
  const products = await by(
    `SELECT p.name, sum(i.quantity * i.unit_price)::numeric(14,2)::text AS revenue
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE ${where} GROUP BY p.name`,
  );
  const customers = await by(
    `SELECT c.name, sum(i.quantity * i.unit_price)::numeric(14,2)::text AS revenue
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE ${where} GROUP BY c.name`,
  );
  return { month: from.slice(0, 7), orders: head.orders, units: head.units, revenue: Number(head.revenue), products, customers };
}

// -------------------------------------------------------------- the report itself

export interface ReportSummary {
  year: number;
  /** Step 14: the months the report covers (null only for a report of no months). */
  period?: { from: string; to: string; months: number } | null;
  currency: "PKR";
  orders: number;
  units: number;
  revenue: string;
  best_month: string | null;
  months: { month: string; orders: number; revenue: string }[];
  top_products: { name: string; revenue: string }[];
  top_customers: { name: string; revenue: string }[];
}

const money = (n: number) => n.toFixed(2);
const top5 = (totals: Map<string, number>) =>
  [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([name, revenue]) => ({ name, revenue: money(revenue) }));

/** Pure: the same months always give the same report. */
export function buildReport(year: number, months: MonthTotals[]): ReportSummary {
  const products = new Map<string, number>();
  const customers = new Map<string, number>();
  for (const m of months) {
    for (const [k, v] of Object.entries(m.products)) products.set(k, (products.get(k) ?? 0) + v);
    for (const [k, v] of Object.entries(m.customers)) customers.set(k, (customers.get(k) ?? 0) + v);
  }
  const best = months.reduce<MonthTotals | null>((b, m) => (m.revenue > 0 && (!b || m.revenue > b.revenue) ? m : b), null);
  const first = months[0]?.month;
  const last = months[months.length - 1]?.month;
  return {
    year,
    period: first && last ? { from: first, to: last, months: months.length } : null,
    currency: "PKR",
    orders: months.reduce((t, m) => t + m.orders, 0),
    units: months.reduce((t, m) => t + m.units, 0),
    revenue: money(months.reduce((t, m) => t + m.revenue, 0)),
    best_month: best?.month ?? null,
    months: months.map((m) => ({ month: m.month, orders: m.orders, revenue: money(m.revenue) })),
    top_products: top5(products),
    top_customers: top5(customers),
  };
}

// ------------------------------------------------------------ the report's row

/** The tool records the report BEFORE starting the run, so every step can find it. */
export async function recordReport(tx: Sql, orgId: string, reportId: string, year: number, userId: string): Promise<void> {
  await tx.query("INSERT INTO reports (org_id, report_id, year, started_by) VALUES ($1, $2, $3, $4)", [orgId, reportId, year, userId]);
}

/** Shows where the run is. Only while it is still running; repeating it changes nothing. */
export async function setStage(tx: Sql, orgId: string, reportId: string, stage: string): Promise<void> {
  await tx.query("UPDATE reports SET stage = $3, updated_at = now() WHERE org_id = $1 AND report_id = $2 AND status = 'running'", [
    orgId,
    reportId,
    stage.slice(0, 80),
  ]);
}

/** Saves the finished report and starts waiting for approval. Repeating it writes the same report. */
export async function saveReport(tx: Sql, orgId: string, reportId: string, summary: ReportSummary): Promise<void> {
  await tx.query(
    `UPDATE reports SET summary = $3::jsonb, status = 'awaiting_approval', stage = 'waiting for an admin to approve', updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'awaiting_approval')`,
    [orgId, reportId, JSON.stringify(summary)],
  );
}

export type Ending = { status: "published"; approvedBy: string } | { status: "refused" | "expired" | "failed"; reason: string };

/**
 * Ends the report. It only moves FORWARD from the state it expects, so a retried step
 * (or a late duplicate) can't publish a refused report or refuse a published one.
 */
export async function endReport(tx: Sql, orgId: string, reportId: string, end: Ending): Promise<void> {
  if (end.status === "published") {
    await tx.query(
      `UPDATE reports SET status = 'published', stage = 'published', approved_by = $3, published_at = now(), updated_at = now()
        WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
      [orgId, reportId, end.approvedBy],
    );
  } else {
    await tx.query(
      `UPDATE reports SET status = $3, stage = $3, stop_reason = $4, updated_at = now()
        WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'awaiting_approval')`,
      [orgId, reportId, end.status, end.reason.slice(0, 300)],
    );
  }
}

// ---------------------------------------------------- authority at run time

export const APPROVER_ROLES = ["admin", "owner"] as const;

export type Rights = { ok: true } | { ok: false; reason: string };

/**
 * Asked RIGHT BEFORE publishing, from the auth database, never from what was true when
 * the run started or when the approval was sent: the approver must still be an admin,
 * and the person who started the report must still be in the company.
 */
export async function rightsToPublish(
  roleIn: (orgId: string, userId: string) => Promise<string | null>,
  orgId: string,
  starterId: string,
  approverId: string,
): Promise<Rights> {
  const approver = await roleIn(orgId, approverId);
  if (approver === null) return { ok: false, reason: "Not published: the person who approved it is no longer a member of the company." };
  if (!(APPROVER_ROLES as readonly string[]).includes(approver)) {
    return { ok: false, reason: "Not published: the person who approved it is no longer a company admin." };
  }
  if ((await roleIn(orgId, starterId)) === null) {
    return { ok: false, reason: "Not published: the person who started this report is no longer a member of the company." };
  }
  return { ok: true };
}

// ----------------------------------------------------------- reading it back

export interface ReportRow {
  report_id: string;
  year: number;
  status: string;
  stage: string;
  summary: ReportSummary | null;
  stop_reason: string | null;
  started_by: string;
  approved_by: string | null;
  started_at: string;
  /** ISO 8601, for the Tasks extension's createdAt and lastUpdatedAt (step 14). */
  created_iso: string;
  updated_iso: string;
}

const SELECT_REPORT = `SELECT report_id, year, status, stage, summary, stop_reason, started_by, approved_by,
                              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC' AS started_at,
                              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_iso,
                              to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_iso
                         FROM reports`;

/** One report of the company (row-level security hides every other company's). */
export async function readReport(tx: Sql, orgId: string, reportId: string): Promise<ReportRow> {
  const row = (await tx.query<ReportRow>(`${SELECT_REPORT} WHERE org_id = $1 AND report_id = $2`, [orgId, reportId])).rows[0];
  if (!row) throw new ToolInputError("No report with that id was found in your company. Call get_report_status without an id to list recent reports.");
  return row;
}

/** The company's last 5 reports, newest first. */
export async function listReports(tx: Sql, orgId: string): Promise<ReportRow[]> {
  return (await tx.query<ReportRow>(`${SELECT_REPORT} WHERE org_id = $1 ORDER BY created_at DESC LIMIT 5`, [orgId])).rows;
}

/** A report as a few lines for the model. */
export function reportText(r: ReportRow): string {
  const nl = String.fromCharCode(10);
  const p = r.summary?.period;
  const label = p ? periodLabel(p.from, p.months) : String(r.year);
  const head: Record<string, string> = {
    running: `Report ${r.report_id} (${label}) is being built: ${r.stage}. Check again in a few seconds.`,
    awaiting_approval: `Report ${r.report_id} (${label}) is READY and waiting for a company admin to approve it (approve_report). It is not published yet.`,
    published: `Report ${r.report_id} (${label}) is PUBLISHED.`,
    refused: `Report ${r.report_id} (${label}) was NOT published. ${r.stop_reason ?? ""}`,
    expired: `Report ${r.report_id} (${label}) was NOT published: ${r.stop_reason ?? "nobody approved it in time."} Start a new report.`,
    failed: `Report ${r.report_id} (${label}) FAILED. ${r.stop_reason ?? ""}`,
  };
  const lines = [head[r.status] ?? `Report ${r.report_id}: ${r.status}.`];
  const s = r.summary;
  if (s && (r.status === "awaiting_approval" || r.status === "published")) {
    lines.push(
      `${/^\d{4}$/.test(label) ? `Year ${label}` : label}: ${s.orders} orders, ${s.units} units, revenue PKR ${s.revenue}. Best month: ${s.best_month ?? "none"}.`,
      `Top products: ${s.top_products.map((p) => `${p.name} (PKR ${p.revenue})`).join(", ") || "none"}.`,
      `Top customers: ${s.top_customers.map((c) => `${c.name} (PKR ${c.revenue})`).join(", ") || "none"}.`,
    );
  }
  return lines.join(nl);
}
