import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { Frame, callTool, money, useWidget } from "./shared";
import "./styles.css";

export interface FormOptions {
  customers: string[];
  products: { name: string; list_price: string }[];
  currency: string;
}
export interface Line {
  product: string;
  quantity: number;
}
export interface Placed {
  order_ref: string;
  date: string;
  customer: string;
  total: string;
  currency: string;
}
export type Submit = (order: { customer: string; items: Line[] }) => Promise<{ placed?: Placed; error?: string }>;

const MAX_LINES = 20;

/** The order entry screen. `submit` is how it reaches the server (create_order through the host). */
export function OrderFormView({ options, submit, initial }: { options: FormOptions; submit?: Submit; initial?: { customer?: string; lines?: Line[] } }) {
  const [customer, setCustomer] = useState(initial?.customer ?? options.customers[0] ?? "");
  const [lines, setLines] = useState<Line[]>(initial?.lines ?? [{ product: options.products[0]?.name ?? "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [placed, setPlaced] = useState<Placed | null>(null);

  const price = (name: string) => Number(options.products.find((p) => p.name === name)?.list_price ?? 0);
  const total = lines.reduce((t, l) => t + price(l.product) * (Number.isFinite(l.quantity) ? l.quantity : 0), 0);
  const names = lines.map((l) => l.product);
  const duplicate = new Set(names).size !== names.length;
  const valid = customer !== "" && lines.length > 0 && !duplicate && lines.every((l) => l.product && Number.isInteger(l.quantity) && l.quantity >= 1 && l.quantity <= 10000);

  function update(i: number, patch: Partial<Line>) {
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!valid || !submit) return;
    setBusy(true);
    setError(null);
    const r = await submit({ customer, items: lines });
    setBusy(false);
    if (r.error) setError(r.error);
    else if (r.placed) {
      setPlaced(r.placed);
      setLines([{ product: options.products[0]?.name ?? "", quantity: 1 }]);
    }
  }

  if (options.customers.length === 0 || options.products.length === 0) {
    return <p className="notice">This company has no customers or products yet, so there is nothing to order.</p>;
  }

  return (
    <form onSubmit={onSubmit} aria-label="New order">
      <h2>New order</h2>
      <label>
        Customer
        <select value={customer} onChange={(e) => setCustomer(e.target.value)}>
          {options.customers.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
      </label>
      <div className="lines">
        {lines.map((l, i) => (
          <div className="line" key={i}>
            <label>
              Product
              <select value={l.product} onChange={(e) => update(i, { product: e.target.value })}>
                {options.products.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name} ({money(p.list_price, options.currency)})
                  </option>
                ))}
              </select>
            </label>
            <label>
              Quantity
              <input type="number" min={1} max={10000} step={1} value={l.quantity} onChange={(e) => update(i, { quantity: Number(e.target.value) })} />
            </label>
            <button type="button" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>
              Remove
            </button>
          </div>
        ))}
      </div>
      <div className="row">
        <button type="button" disabled={lines.length >= MAX_LINES} onClick={() => setLines((ls) => [...ls, { product: options.products[0]?.name ?? "", quantity: 1 }])}>
          Add a product
        </button>
      </div>
      {duplicate && (
        <p className="notice error" role="alert">
          Each product can appear only once. Combine the quantities.
        </p>
      )}
      <p className="total">Total at today's prices: {money(total, options.currency)}</p>
      <div className="row">
        <button type="submit" className="primary" disabled={!valid || busy}>
          {busy ? "Placing…" : "Place order"}
        </button>
      </div>
      <div aria-live="polite">
        {error && (
          <p className="notice error" role="alert">
            {error}
          </p>
        )}
        {placed && (
          <p className="notice ok" role="status">
            Order {placed.order_ref} saved for {placed.customer} on {placed.date}: {money(placed.total, placed.currency)}.
          </p>
        )}
      </div>
    </form>
  );
}

function OrderForm() {
  const { app, outcome, connectionError } = useWidget<FormOptions>("OrderForm");

  const submit: Submit = async (order) => {
    // create_order through the host. The server checks the company, validates the input
    // and writes the order in one transaction; the widget only shows what happened.
    const r = await callTool<Placed>(app, "create_order", order);
    return r.error ? { error: r.error } : { placed: r.data! };
  };

  const options = outcome?.data;
  return (
    <Frame title="Order form" waiting={!outcome && !connectionError} error={connectionError?.message ?? outcome?.error}>
      {options && <OrderFormView options={options} submit={submit} />}
    </Frame>
  );
}

const rootEl = typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <OrderForm />
    </StrictMode>,
  );
}
