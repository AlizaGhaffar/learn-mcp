import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { Frame, callTool, money, useWidget } from "./shared";
import "./styles.css";

export interface OrdersPage {
  orders: { order_ref: string; date: string; customer: string; lines: number; total: string }[];
  next_cursor: string | null;
  currency: string;
}

/** The screen itself: no host, no network, so it can be tested on its own. */
export function OrdersTableView({
  page,
  busy,
  error,
  onNext,
}: {
  page: OrdersPage;
  busy?: boolean;
  error?: string | null;
  onNext?: () => void;
}) {
  return (
    <>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      {page.orders.length === 0 ? (
        <p className="notice">No orders match.</p>
      ) : (
        <table>
          <caption>Orders, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Date</th>
              <th scope="col">Customer</th>
              <th scope="col" className="num">
                Lines
              </th>
              <th scope="col" className="num">
                Total
              </th>
            </tr>
          </thead>
          <tbody>
            {page.orders.map((o) => (
              <tr key={o.order_ref}>
                <th scope="row">{o.order_ref}</th>
                <td>{o.date}</td>
                <td>{o.customer}</td>
                <td className="num">{o.lines}</td>
                <td className="num">{money(o.total, page.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="row">
        <span className="sub" role="status">
          {page.orders.length} order{page.orders.length === 1 ? "" : "s"} shown{page.next_cursor ? ", more available" : ", that's all"}
        </span>
        {page.next_cursor && onNext && (
          <button type="button" className="primary" onClick={onNext} disabled={busy}>
            {busy ? "Loading…" : "Next page"}
          </button>
        )}
      </div>
    </>
  );
}

function OrdersTable() {
  const { app, outcome, input, setData, connectionError } = useWidget<OrdersPage>("OrdersTable");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const page = outcome?.data;
  async function next() {
    if (!page?.next_cursor) return;
    setBusy(true);
    setError(null);
    // Straight back to the server's list_orders through the host: same token, so the
    // server checks the company again. The widget never names a company.
    // "Next page" repeats the filters the model used (from=, customer=, …) with the new cursor.
    const { cursor: _old, ...filters } = input;
    const r = await callTool<OrdersPage>(app, "list_orders", { ...filters, cursor: page.next_cursor });
    setBusy(false);
    if (r.error) setError(r.error);
    else if (r.data) setData(r.data);
  }

  return (
    <Frame title="Orders" waiting={!outcome && !connectionError} error={connectionError?.message ?? outcome?.error}>
      {page && <OrdersTableView page={page} busy={busy} error={error} onNext={next} />}
    </Frame>
  );
}

// Mount only in the browser iframe (the tests import the View without mounting).
const rootEl = typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <OrdersTable />
    </StrictMode>,
  );
}
