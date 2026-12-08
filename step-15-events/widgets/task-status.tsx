import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Frame, callTool, money, useWidget } from "./shared";
import "./styles.css";

/**
 * Step 14: the TaskStatus screen for a sales report. It shows the job's progress while it runs,
 * the confirmation question for a report longer than a year, and then the finished report.
 *
 * It works the same with or without the Tasks extension: it follows the report through the
 * normal tools (get_report_status every few seconds while it runs, confirm_sales_report and
 * cancel_sales_report for its buttons). Each of those calls goes to the server with the user's
 * own token, so the server re-checks the company and the user every time.
 */

export interface ReportSummary {
  year: number;
  period?: { from: string; to: string; months: number } | null;
  currency: string;
  orders: number;
  units: number;
  revenue: string;
  best_month: string | null;
  top_products: { name: string; revenue: string }[];
  top_customers: { name: string; revenue: string }[];
}

export interface ReportState {
  report_id: string;
  status: string; // running | awaiting_approval | published | refused | expired | failed
  stage: string;
  summary: ReportSummary | null;
  stop_reason?: string | null;
  engine_status?: string;
}

const POLL_MS = 3000;

/** "reading orders, month 5 of 18 (…)" → 5 of 18, for the progress bar. */
export function progressOf(stage: string): { done: number; total: number } | null {
  const m = /month (\d+) of (\d+)/.exec(stage);
  return m ? { done: Number(m[1]), total: Number(m[2]) } : null;
}

/** "waiting for your confirmation: 18-month report, 2025-07 to 2026-12" → the question. */
export function questionOf(stage: string): { months: number; label: string } | null {
  const m = /^waiting for your confirmation: (\d+)-month report, (.+)$/.exec(stage);
  return m ? { months: Number(m[1]), label: m[2]! } : null;
}

export function TaskStatusView({
  report,
  busy,
  error,
  onAnswer,
  onCancel,
}: {
  report: ReportState;
  busy?: boolean;
  error?: string | null;
  onAnswer?: (confirm: boolean) => void;
  onCancel?: () => void;
}) {
  const s = report.summary;
  const failedInEngine = report.status === "running" && (report.engine_status === "errored" || report.engine_status === "terminated");
  const question = report.status === "running" ? questionOf(report.stage) : null;
  const progress = report.status === "running" ? progressOf(report.stage) : null;
  const period = s?.period ? (s.period.months === 12 && s.period.from.endsWith("-01") ? String(s.year) : `${s.period.from} to ${s.period.to}`) : null;

  return (
    <>
      <h2>Sales report{period ? ` ${period}` : ""}</h2>
      <p className="sub">{report.report_id}</p>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}

      {s ? (
        <>
          <p className={report.status === "published" ? "notice ok" : "notice"} role="status">
            {report.status === "published" ? "Published." : report.status === "awaiting_approval" ? "Ready. Waiting for a company admin to approve publishing." : `Ready (${report.status.replace("_", " ")}).`}
          </p>
          <table>
            <caption>Totals</caption>
            <tbody>
              <tr>
                <th scope="row">Revenue</th>
                <td className="num">{money(s.revenue, s.currency)}</td>
              </tr>
              <tr>
                <th scope="row">Orders</th>
                <td className="num">{s.orders.toLocaleString("en-US")}</td>
              </tr>
              <tr>
                <th scope="row">Units</th>
                <td className="num">{s.units.toLocaleString("en-US")}</td>
              </tr>
              <tr>
                <th scope="row">Best month</th>
                <td className="num">{s.best_month ?? "none"}</td>
              </tr>
            </tbody>
          </table>
          {s.top_products.length > 0 && (
            <table>
              <caption>Top products</caption>
              <tbody>
                {s.top_products.map((p) => (
                  <tr key={p.name}>
                    <td>{p.name}</td>
                    <td className="num">{money(p.revenue, s.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      ) : report.status !== "running" || failedInEngine ? (
        <p className="notice error" role="alert">
          {failedInEngine ? `Stopped while ${report.stage}.` : (report.stop_reason ?? `Stopped (${report.status}).`)}
        </p>
      ) : question ? (
        <>
          <p className="notice" role="status">
            This report covers {question.months} months of orders ({question.label}), more than a year. Build it?
          </p>
          <div className="row">
            <button type="button" className="primary" disabled={busy || !onAnswer} onClick={() => onAnswer?.(true)}>
              Yes, build it
            </button>
            <button type="button" disabled={busy || !onAnswer} onClick={() => onAnswer?.(false)}>
              No, cancel
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="notice" role="status">
            Working: {report.stage}
          </p>
          {progress && (
            <progress max={progress.total} value={progress.done} aria-label={`Month ${progress.done} of ${progress.total}`} style={{ width: "100%", marginTop: 8 }} />
          )}
          {onCancel && (
            <div className="row">
              <button type="button" disabled={busy} onClick={onCancel}>
                Cancel report
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}

function TaskStatus() {
  const { app, outcome, setData, connectionError } = useWidget<ReportState>("TaskStatus");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const report = outcome?.data;

  // While the job runs, ask the server again every few seconds (the same as tasks/get would).
  const running = report?.status === "running" && report.engine_status !== "errored" && report.engine_status !== "terminated";
  useEffect(() => {
    if (!running || !report) return;
    const timer = setTimeout(async () => {
      const r = await callTool<ReportState>(app, "get_report_status", { report_id: report.report_id });
      if (r.data) setData(r.data);
      else if (r.error) setError(r.error);
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [app, running, report, setData]);

  async function act(name: string, args: Record<string, unknown>) {
    if (!report) return;
    setBusy(true);
    setError(null);
    const r = await callTool(app, name, { report_id: report.report_id, ...args });
    if (r.error) setError(r.error);
    const next = await callTool<ReportState>(app, "get_report_status", { report_id: report.report_id });
    if (next.data) setData(next.data);
    setBusy(false);
  }

  return (
    <Frame title="Report status" waiting={!outcome && !connectionError} error={connectionError?.message ?? outcome?.error}>
      {report && (
        <TaskStatusView
          report={report}
          busy={busy}
          error={error}
          onAnswer={(confirm) => act("confirm_sales_report", { confirm })}
          onCancel={() => act("cancel_sales_report", {})}
        />
      )}
    </Frame>
  );
}

const rootEl = typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <TaskStatus />
    </StrictMode>,
  );
}
