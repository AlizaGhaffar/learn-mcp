import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { Dashboard } from "../src/view-types";
import { Frame, money, useWidget } from "./shared";
import "./styles.css";

/**
 * The inventory KPI dashboard. It draws ONLY the panels the model asked for (from the user's
 * intent), in a fixed order, so "how is the stockroom doing?" and "what sells fastest?" get
 * different screens from one tool.
 */

function Bars({ rows, format }: { rows: { label: string; value: number }[]; format: (n: number) => string }) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return (
    <ul className="bars">
      {rows.map((r) => (
        <li key={r.label}>
          <span className="label" title={r.label}>
            {r.label}
          </span>
          <span className="track">
            <span className="fill" style={{ width: `${Math.round((Math.max(r.value, 0) / max) * 100)}%` }} />
          </span>
          <span className="value">{format(r.value)}</span>
        </li>
      ))}
    </ul>
  );
}

export function DashboardView({ d }: { d: Dashboard }) {
  const m = (n: number) => money(Math.round(n), d.currency);
  return (
    <div className="parts">
      <h2>{d.title}</h2>
      {d.kpis && (
        <section className="part kpis" aria-label="Key numbers">
          <div className="kpi">
            <span className="kpi-label">Stock value</span>
            <span className="kpi-value">{m(d.kpis.stock_value)}</span>
            <span className="kpi-change">{d.kpis.products} products</span>
          </div>
          <div className="kpi">
            <span className="kpi-label">Low / out</span>
            <span className="kpi-value">
              {d.kpis.low} / {d.kpis.out}
            </span>
            <span className={`kpi-change ${d.kpis.low + d.kpis.out > 0 ? "down" : "up"}`}>{d.kpis.low + d.kpis.out > 0 ? "need reordering" : "all stocked"}</span>
          </div>
          <div className="kpi">
            <span className="kpi-label">Open orders</span>
            <span className="kpi-value">{d.kpis.open_orders}</span>
            <span className="kpi-change">{m(d.kpis.open_value)}</span>
          </div>
          <div className="kpi">
            <span className="kpi-label">Awaiting approval / late</span>
            <span className="kpi-value">
              {d.kpis.awaiting_approval} / {d.kpis.late_deliveries}
            </span>
            <span className={`kpi-change ${d.kpis.late_deliveries > 0 ? "down" : ""}`}>{d.kpis.late_deliveries > 0 ? "chase the supplier" : "on time"}</span>
          </div>
        </section>
      )}
      {d.low_stock && (
        <section className="part">
          <h3>Low stock</h3>
          {d.low_stock.length === 0 ? (
            <p className="sub">Nothing is at or below its reorder level.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Product</th>
                  <th className="num">On hand</th>
                  <th className="num">Reorder at</th>
                  <th className="num">On order</th>
                </tr>
              </thead>
              <tbody>
                {d.low_stock.map((r) => (
                  <tr key={r.sku}>
                    <td>
                      {r.name}
                      <div className="sub tight">
                        {r.sku} · {r.supplier ?? "no supplier"}
                      </div>
                    </td>
                    <td className="num">{r.on_hand}</td>
                    <td className="num">{r.reorder_level}</td>
                    <td className="num">{r.on_order || "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
      {d.open_orders && (
        <section className="part">
          <h3>Open purchase orders</h3>
          {d.open_orders.length === 0 ? (
            <p className="sub">No open purchase orders.</p>
          ) : (
            <table>
              <tbody>
                {d.open_orders.map((o) => (
                  <tr key={o.po}>
                    <td>{o.po}</td>
                    <td>{o.supplier}</td>
                    <td>
                      <span className={`pill ${o.status}`}>{o.status.replace("_", " ")}</span>
                    </td>
                    <td className="num">{m(o.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
      {d.top_movers && (
        <section className="part">
          <h3>Top sellers (30 days)</h3>
          {d.top_movers.length === 0 ? <p className="sub">No sales recorded.</p> : <Bars rows={d.top_movers.map((t) => ({ label: t.name, value: t.sold }))} format={(n) => `${n} sold`} />}
        </section>
      )}
      {d.by_supplier && (
        <section className="part">
          <h3>Stock value by supplier</h3>
          <Bars rows={d.by_supplier.map((s) => ({ label: s.supplier, value: s.stock_value }))} format={m} />
        </section>
      )}
    </div>
  );
}

function DashboardWidget() {
  const { outcome, connectionError } = useWidget<Dashboard>("Inventory dashboard");
  return (
    <Frame title="Inventory dashboard" waiting={!outcome && !connectionError} error={connectionError?.message ?? outcome?.error}>
      {outcome?.data && <DashboardView d={outcome.data} />}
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
