import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { Frame, callTool, money, useWidget } from "./shared";
import "./styles.css";

export type Grouping = "month" | "product" | "customer";
export interface Summary {
  group_by: Grouping;
  currency: string;
  rows: { group: string; orders: number; units: number; revenue: string }[];
  total_revenue: string;
  truncated: boolean;
}

const GROUPINGS: { value: Grouping; label: string }[] = [
  { value: "month", label: "By month" },
  { value: "product", label: "By product" },
  { value: "customer", label: "By customer" },
];

/** Horizontal bars made of plain HTML: themeable, readable by screen readers, no chart library. */
export function SalesChartView({
  summary,
  busy,
  error,
  onGroup,
}: {
  summary: Summary;
  busy?: boolean;
  error?: string | null;
  onGroup?: (g: Grouping) => void;
}) {
  const max = Math.max(1, ...summary.rows.map((r) => Number(r.revenue)));
  return (
    <>
      <h2>Revenue {GROUPINGS.find((g) => g.value === summary.group_by)?.label.toLowerCase()}</h2>
      <p className="sub">
        Total {money(summary.total_revenue, summary.currency)}
        {summary.truncated ? " (top 25 groups only)" : ""}
      </p>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      {summary.rows.length === 0 ? (
        <p className="notice">No sales in that period.</p>
      ) : (
        <ol className="bars" aria-label={`Revenue ${summary.group_by}`}>
          {summary.rows.map((r) => (
            <li key={r.group}>
              <span className="label" title={r.group}>
                {r.group}
              </span>
              <span className="track" aria-hidden="true">
                <span className="fill" style={{ width: `${Math.max(2, (Number(r.revenue) / max) * 100)}%` }} />
              </span>
              <span className="value">
                {money(r.revenue, summary.currency)}
                <span className="visually-hidden">
                  , {r.orders} orders, {r.units} units
                </span>
              </span>
            </li>
          ))}
        </ol>
      )}
      {onGroup && (
        <div className="row" role="group" aria-label="Group the totals">
          {GROUPINGS.map((g) => (
            <button key={g.value} type="button" aria-pressed={summary.group_by === g.value} disabled={busy} onClick={() => onGroup(g.value)}>
              {g.label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

function SalesChart() {
  const { app, outcome, setData, connectionError } = useWidget<Summary>("SalesChart");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function group(g: Grouping) {
    setBusy(true);
    setError(null);
    // The widget asks the server for another grouping through the host (same token).
    const r = await callTool<Summary>(app, "get_sales_summary", { group_by: g });
    setBusy(false);
    if (r.error) setError(r.error);
    else if (r.data) setData(r.data);
  }

  const summary = outcome?.data;
  return (
    <Frame title="Sales chart" waiting={!outcome && !connectionError} error={connectionError?.message ?? outcome?.error}>
      {summary && <SalesChartView summary={summary} busy={busy} error={error} onGroup={group} />}
    </Frame>
  );
}

const rootEl = typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <SalesChart />
    </StrictMode>,
  );
}
