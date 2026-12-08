import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { Dashboard, Panel } from "../src/dashboard-types";
import { BarList, ColumnChart, DataTable, KpiCard, KpiRow } from "./library";
import { Frame, money, useWidget } from "./shared";
import "./styles.css";

/**
 * Step 19: the dashboard screen. It draws, in order, exactly the panels the model chose for
 * the user's question, each with a part from the widget library. The data arrives already
 * scoped to the signed-in company: the screen has no way to ask for anyone else's.
 */
export function PanelView({ panel, currency }: { panel: Panel; currency: string }) {
  switch (panel.type) {
    case "kpis": {
      const k = panel.data;
      const p = k.previous;
      return (
        <section className="part" aria-label="Key figures">
          <KpiRow>
            <KpiCard label="Revenue" value={money(k.revenue, currency)} now={Number(k.revenue)} before={Number(p.revenue)} />
            <KpiCard label="Orders" value={String(k.orders)} now={k.orders} before={p.orders} />
            <KpiCard label="Units" value={String(k.units)} now={k.units} before={p.units} />
            <KpiCard label="Avg order" value={money(k.avg_order_value, currency)} now={Number(k.avg_order_value)} before={Number(p.avg_order_value)} />
          </KpiRow>
          <p className="sub">
            Compared with {p.from} to {p.to}
          </p>
        </section>
      );
    }
    case "trend":
      return <ColumnChart title="Revenue by month" currency={currency} points={panel.data.map((m) => ({ label: m.month, value: Number(m.revenue) }))} />;
    case "breakdown":
      return (
        <BarList
          title={`Top ${panel.by === "product" ? "products" : "customers"}`}
          currency={currency}
          rows={panel.data.map((r) => ({ name: r.name, revenue: r.revenue, note: `${r.orders} orders, ${r.units} units` }))}
        />
      );
    case "recent_orders":
      return (
        <DataTable
          title="Latest orders"
          rows={panel.data}
          rowKey={(o) => o.order_ref}
          columns={[
            { header: "Order", cell: (o) => o.order_ref },
            { header: "Date", cell: (o) => o.date },
            { header: "Customer", cell: (o) => o.customer },
            { header: "Total", cell: (o) => money(o.total, currency), num: true },
          ]}
        />
      );
    case "forecast":
      return (
        <>
          <ColumnChart
            title="Forecast"
            currency={currency}
            points={[
              ...panel.history.map((h) => ({ label: h.month, value: Number(h.revenue) })),
              ...panel.data.map((f) => ({ label: f.month, value: Number(f.revenue), projected: true })),
            ]}
          />
          <p className="sub">{panel.data.length ? `${panel.method} A trend line, not a promise.` : "Not enough complete months of history for a forecast (needs 3)."}</p>
        </>
      );
  }
}

export function DashboardView({ dash }: { dash: Dashboard }) {
  return (
    <>
      <h2>{dash.title}</h2>
      <p className="sub">
        {dash.from} to {dash.to}
      </p>
      <div className="parts">
        {dash.panels.map((p, i) => (
          <PanelView key={`${p.type}-${i}`} panel={p} currency={dash.currency} />
        ))}
      </div>
    </>
  );
}

function DashboardWidget() {
  const { outcome, connectionError } = useWidget<Dashboard>("Dashboard");
  return (
    <Frame title="Sales dashboard" waiting={!outcome && !connectionError} error={connectionError?.message ?? outcome?.error}>
      {outcome?.data && <DashboardView dash={outcome.data} />}
    </Frame>
  );
}

const rootEl = typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <DashboardWidget />
    </StrictMode>,
  );
}
