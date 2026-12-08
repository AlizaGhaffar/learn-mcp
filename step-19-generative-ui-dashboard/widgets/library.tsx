import type { ReactNode } from "react";
import { money } from "./shared";

/**
 * Step 19: the WIDGET LIBRARY. Small, composable parts with the same shape of props
 * (a title, the data, the currency) and the same theming (the host's colours through
 * styles.css), so the dashboard can be assembled from whatever panels the model chose.
 * Each part is plain HTML (no chart library): themeable, light, readable by screen readers.
 */

export interface PartProps {
  title: string;
  currency: string;
}

/** Percentage change, or null when there is nothing to compare with. */
export function change(now: number, before: number): number | null {
  return before === 0 ? null : ((now - before) / before) * 100;
}

/** A KPI card: one number, and how it moved against the previous period. */
export function KpiCard({ label, value, now, before }: { label: string; value: string; now: number; before: number }) {
  const pct = change(now, before);
  const dir = pct === null ? "flat" : pct > 0.05 ? "up" : pct < -0.05 ? "down" : "flat";
  return (
    <div className="kpi">
      <span className="kpi-label">{label}</span>
      <strong className="kpi-value">{value}</strong>
      <span className={`kpi-change ${dir}`}>
        {pct === null ? "no earlier data" : `${dir === "up" ? "▲" : dir === "down" ? "▼" : "●"} ${Math.abs(pct).toFixed(1)}% vs before`}
      </span>
    </div>
  );
}

export function KpiRow({ children }: { children: ReactNode }) {
  return <div className="kpis">{children}</div>;
}

/** Horizontal bars: ranked items (top products, top customers). */
export function BarList({ title, currency, rows }: PartProps & { rows: { name: string; revenue: string; note?: string }[] }) {
  const max = Math.max(1, ...rows.map((r) => Number(r.revenue)));
  return (
    <section className="part" aria-label={title}>
      <h3>{title}</h3>
      {rows.length === 0 ? (
        <p className="notice">Nothing in this period.</p>
      ) : (
        <ol className="bars">
          {rows.map((r) => (
            <li key={r.name}>
              <span className="label" title={r.name}>
                {r.name}
              </span>
              <span className="track" aria-hidden="true">
                <span className="fill" style={{ width: `${Math.max(2, (Number(r.revenue) / max) * 100)}%` }} />
              </span>
              <span className="value">
                {money(r.revenue, currency)}
                {r.note && <span className="visually-hidden">, {r.note}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/** Vertical columns over time (months). `projected` columns are drawn hatched and labelled. */
export function ColumnChart({
  title,
  currency,
  points,
}: PartProps & { points: { label: string; value: number; projected?: boolean }[] }) {
  const max = Math.max(1, ...points.map((p) => p.value));
  return (
    <section className="part" aria-label={title}>
      <h3>{title}</h3>
      {points.length === 0 ? (
        <p className="notice">No sales in this period.</p>
      ) : (
        <>
          <ol className="columns" aria-label={title}>
            {points.map((p) => (
              <li key={p.label} className={p.projected ? "projected" : undefined}>
                <span className="col-track" aria-hidden="true">
                  <span className="col-fill" style={{ height: `${Math.max(2, (p.value / max) * 100)}%` }} />
                </span>
                <span className="col-label">{p.label.slice(2)}</span>
                <span className="visually-hidden">
                  {p.label}: {money(p.value.toFixed(2), currency)}
                  {p.projected ? " (forecast)" : ""}
                </span>
              </li>
            ))}
          </ol>
          <p className="sub">
            Highest {money(max.toFixed(2), currency)}
            {points.some((p) => p.projected) ? " · hatched columns are the forecast" : ""}
          </p>
        </>
      )}
    </section>
  );
}

/** A compact table. Columns say how to read each cell; numbers align right. */
export function DataTable<T>({
  title,
  rows,
  columns,
  rowKey,
}: {
  title: string;
  rows: T[];
  columns: { header: string; cell: (r: T) => ReactNode; num?: boolean }[];
  rowKey: (r: T) => string;
}) {
  return (
    <section className="part" aria-label={title}>
      {rows.length === 0 ? (
        <>
          <h3>{title}</h3>
          <p className="notice">Nothing in this period.</p>
        </>
      ) : (
        <table>
          <caption>{title}</caption>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.header} scope="col" className={c.num ? "num" : undefined}>
                  {c.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={rowKey(r)}>
                {columns.map((c) => (
                  <td key={c.header} className={c.num ? "num" : undefined}>
                    {c.cell(r)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
