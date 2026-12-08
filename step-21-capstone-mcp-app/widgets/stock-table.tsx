import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import type { StockList, StockRow } from "../src/view-types";
import { Frame, callTool, money, useWidget } from "./shared";
import "./styles.css";

/**
 * The stock table: every product with on hand, on order and its reorder level, with a status
 * badge. "Low stock only" and "Next page" call list_stock again through the host, so the server
 * re-checks the company on every click.
 */

const STATUS_TEXT: Record<StockRow["status"], string> = { out: "Out", low: "Low", ok: "OK" };

export function StockTableView({ list, busy, onLowOnly, onNext }: { list: StockList; busy?: boolean; onLowOnly?: (on: boolean) => void; onNext?: () => void }) {
  const { totals, filters } = list;
  return (
    <>
      <h2>Stock</h2>
      <p className="sub">
        {totals.products} products · {totals.low} low · {totals.out} out of stock
        {filters.search ? ` · matching "${filters.search}"` : ""}
        {filters.supplier ? ` · from ${filters.supplier}` : ""}
      </p>
      {list.rows.length === 0 ? (
        <p className="notice">{filters.low_only ? "Nothing is at or below its reorder level." : "No products match."}</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>SKU</th>
              <th>Product</th>
              <th className="num">On hand</th>
              <th className="num">On order</th>
              <th className="num">Reorder at</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {list.rows.map((r) => (
              <tr key={r.sku}>
                <td>{r.sku}</td>
                <td>
                  {r.name}
                  <div className="sub tight">
                    {r.supplier ?? "No supplier"} · {money(r.unit_cost, list.currency)} / {r.unit}
                  </div>
                </td>
                <td className="num">{r.on_hand}</td>
                <td className="num">{r.on_order || "–"}</td>
                <td className="num">{r.reorder_level}</td>
                <td>
                  <span className={`pill ${r.status}`}>{STATUS_TEXT[r.status]}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="row">
        {onLowOnly && (
          <button type="button" aria-pressed={filters.low_only} disabled={busy} onClick={() => onLowOnly(!filters.low_only)}>
            Low stock only
          </button>
        )}
        {onNext && list.next_cursor && (
          <button type="button" disabled={busy} onClick={onNext}>
            Next page
          </button>
        )}
      </div>
    </>
  );
}

function StockTableWidget() {
  const { app, outcome, input, setData, connectionError } = useWidget<StockList>("Stock table");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = outcome?.data;
  const reload = async (args: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    const r = await callTool<StockList>(app, "list_stock", args);
    setBusy(false);
    if (r.data) setData(r.data);
    else setError(r.error ?? "Couldn't load the stock.");
  };
  const base = { search: list?.filters.search ?? undefined, supplier: list?.filters.supplier ?? undefined, limit: (input.limit as number | undefined) ?? 15 };
  return (
    <Frame title="Stock table" waiting={!outcome && !connectionError} error={connectionError?.message ?? outcome?.error}>
      {list && (
        <StockTableView
          list={list}
          busy={busy}
          onLowOnly={(on) => void reload({ ...base, low_only: on })}
          onNext={() => void reload({ ...base, low_only: list.filters.low_only, cursor: list.next_cursor })}
        />
      )}
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
    </Frame>
  );
}

const rootEl = typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <StockTableWidget />
    </StrictMode>,
  );
}
