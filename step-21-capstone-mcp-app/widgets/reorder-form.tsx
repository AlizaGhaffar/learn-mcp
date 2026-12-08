import { StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import type { DraftView, ReorderForm, ReorderSuggestion } from "../src/view-types";
import { Frame, callTool, money, useWidget } from "./shared";
import "./styles.css";

/**
 * The reorder form: products at or below their reorder level (after what's already on order),
 * grouped by supplier, with a suggested quantity the user can change. "Add to draft" puts the
 * ticked lines into the user's purchase-order DRAFT (add_to_po_draft, one call per line); the
 * order itself is submitted from the chat or the purchase-order card. One supplier at a time,
 * because one purchase order goes to one supplier.
 */

export function groupBySupplier(rows: ReorderSuggestion[]): Map<string, ReorderSuggestion[]> {
  const groups = new Map<string, ReorderSuggestion[]>();
  for (const r of rows) {
    const key = r.supplier ?? "No supplier";
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return groups;
}

export function ReorderFormView({
  form,
  supplier,
  quantities,
  busy,
  onSupplier,
  onQuantity,
  onAdd,
}: {
  form: ReorderForm;
  supplier: string;
  quantities: Record<string, number>;
  busy?: boolean;
  onSupplier?: (s: string) => void;
  onQuantity?: (sku: string, qty: number) => void;
  onAdd?: () => void;
}) {
  const groups = groupBySupplier(form.suggestions);
  const rows = groups.get(supplier) ?? [];
  const total = rows.reduce((sum, r) => sum + (quantities[r.sku] ?? 0) * r.unit_cost, 0);
  if (form.suggestions.length === 0) {
    return (
      <>
        <h2>Reorder</h2>
        <p className="notice ok">Nothing needs reordering: every product is above its reorder level, counting what's already on order.</p>
      </>
    );
  }
  return (
    <>
      <h2>Reorder</h2>
      <p className="sub">
        {form.suggestions.length} products at or below their reorder level. Set 0 to leave one out.
      </p>
      {groups.size > 1 && (
        <label>
          Supplier
          <select value={supplier} disabled={busy} onChange={(e) => onSupplier?.(e.target.value)}>
            {[...groups.keys()].map((s) => (
              <option key={s} value={s}>
                {s} ({groups.get(s)!.length})
              </option>
            ))}
          </select>
        </label>
      )}
      <table>
        <thead>
          <tr>
            <th>Product</th>
            <th className="num">On hand</th>
            <th className="num">Order</th>
            <th className="num">Cost</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.sku}>
              <td>
                {r.name}
                <div className="sub tight">
                  {r.sku} · reorder at {r.reorder_level}
                  {r.on_order ? ` · ${r.on_order} on order` : ""}
                </div>
              </td>
              <td className="num">{r.on_hand}</td>
              <td className="num">
                <input
                  className="qty"
                  type="number"
                  min={0}
                  max={100000}
                  aria-label={`Quantity of ${r.sku}`}
                  value={quantities[r.sku] ?? 0}
                  disabled={busy}
                  onChange={(e) => onQuantity?.(r.sku, Math.max(0, Math.floor(Number(e.target.value) || 0)))}
                />
              </td>
              <td className="num">{money((quantities[r.sku] ?? 0) * r.unit_cost, form.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="total">Total for {supplier}: {money(total, form.currency)}</p>
      {onAdd && (
        <button type="button" className="primary" disabled={busy || total === 0} onClick={onAdd}>
          Add to purchase-order draft
        </button>
      )}
    </>
  );
}

function ReorderFormWidget() {
  const { app, outcome, connectionError } = useWidget<ReorderForm>("Reorder form");
  const form = outcome?.data;
  const firstSupplier = useMemo(() => (form ? ([...groupBySupplier(form.suggestions).keys()][0] ?? "") : ""), [form]);
  const [picked, setPicked] = useState<string | null>(null);
  const [edits, setEdits] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const supplier = picked ?? form?.supplier ?? firstSupplier;
  const quantities = useMemo(() => Object.fromEntries((form?.suggestions ?? []).map((s) => [s.sku, edits[s.sku] ?? s.suggested_qty])), [form, edits]);

  const add = async () => {
    if (!form) return;
    setBusy(true);
    setMessage(null);
    const lines = form.suggestions.filter((s) => (s.supplier ?? "No supplier") === supplier && (quantities[s.sku] ?? 0) > 0);
    let draft: DraftView | undefined;
    for (const l of lines) {
      const r = await callTool<{ draft: DraftView }>(app, "add_to_po_draft", { sku: l.sku, quantity: quantities[l.sku] });
      if (r.error) {
        setBusy(false);
        setMessage({ ok: false, text: `${l.sku}: ${r.error}` });
        return;
      }
      draft = r.data?.draft;
    }
    setBusy(false);
    setMessage({
      ok: true,
      text: `Added ${lines.length} products. The draft is now ${draft ? money(draft.total, draft.currency) : "updated"}. Ask the assistant to submit it (or to show the draft).`,
    });
  };

  return (
    <Frame title="Reorder form" waiting={!outcome && !connectionError} error={connectionError?.message ?? outcome?.error}>
      {form && (
        <ReorderFormView
          form={form}
          supplier={supplier}
          quantities={quantities}
          busy={busy}
          onSupplier={setPicked}
          onQuantity={(sku, qty) => setEdits((e) => ({ ...e, [sku]: qty }))}
          onAdd={() => void add()}
        />
      )}
      {message && (
        <p className={`notice ${message.ok ? "ok" : "error"}`} role="status">
          {message.text}
        </p>
      )}
    </Frame>
  );
}

const rootEl = typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <ReorderFormWidget />
    </StrictMode>,
  );
}
