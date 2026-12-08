import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import type { DraftView, PoCard, PurchaseOrder } from "../src/view-types";
import { Frame, callTool, money, useWidget } from "./shared";
import "./styles.css";

/**
 * The purchase-order card. Two faces:
 * - the user's DRAFT (lines, total, supplier) with "Submit" and "Clear", which call
 *   submit_po_draft and clear_po_draft through the host;
 * - a saved ORDER: its status, lines (with what was received) and its history.
 * Approving and cancelling are NOT buttons here: they need a manager's confirmation, which
 * the server asks for itself (elicitation), so the user asks the assistant to do them.
 */

const STATUS_TEXT: Record<PurchaseOrder["status"], string> = {
  pending_approval: "Waiting for approval",
  approved: "Approved",
  sent: "Sent to supplier",
  received: "Received",
  cancelled: "Cancelled",
};

export function DraftCardView({ draft, busy, onSubmit, onClear }: { draft: DraftView; busy?: boolean; onSubmit?: () => void; onClear?: () => void }) {
  if (draft.lines.length === 0) {
    return (
      <>
        <h2>Purchase-order draft</h2>
        <p className="notice">The draft is empty. Ask what needs reordering, or add a product by its SKU.</p>
      </>
    );
  }
  const mixed = draft.suppliers.length > 1;
  return (
    <>
      <h2>Purchase-order draft</h2>
      <p className="sub">{mixed ? `Mixed suppliers: ${draft.suppliers.join(", ")}. One order goes to one supplier.` : `Supplier: ${draft.suppliers[0] ?? "none"}`}</p>
      <table>
        <thead>
          <tr>
            <th>Product</th>
            <th className="num">Qty</th>
            <th className="num">Cost</th>
          </tr>
        </thead>
        <tbody>
          {draft.lines.map((l) => (
            <tr key={l.sku}>
              <td>
                {l.name}
                <div className="sub tight">
                  {l.sku}
                  {mixed ? ` · ${l.supplier ?? "no supplier"}` : ""}
                </div>
              </td>
              <td className="num">
                {l.quantity} {l.unit}
              </td>
              <td className="num">{money(l.quantity * l.unit_cost, draft.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {draft.missing.length > 0 && <p className="notice error">No longer in the catalog: {draft.missing.join(", ")}</p>}
      <p className="total">Total: {money(draft.total, draft.currency)}</p>
      <div className="row">
        {onSubmit && (
          <button type="button" className="primary" disabled={busy || mixed || draft.missing.length > 0} onClick={onSubmit}>
            Submit purchase order
          </button>
        )}
        {onClear && (
          <button type="button" disabled={busy} onClick={onClear}>
            Clear draft
          </button>
        )}
      </div>
    </>
  );
}

export function OrderCardView({ order, canManage }: { order: PurchaseOrder; canManage: boolean }) {
  return (
    <>
      <h2>
        {order.po} · {order.supplier}
      </h2>
      <p className="sub">
        <span className={`pill ${order.status}`}>{STATUS_TEXT[order.status]}</span> · {money(order.total, order.currency)} · created {order.created_at}
        {order.sent_at ? ` · sent ${order.sent_at}` : ""}
        {order.status === "sent" ? ` · lead time ${order.lead_time_days} days` : ""}
      </p>
      {order.needs_manager && (
        <p className="notice" role="status">
          {canManage ? `Above the approval limit. Ask the assistant to approve ${order.po}.` : "Above the approval limit: a manager must approve it."}
        </p>
      )}
      <table>
        <thead>
          <tr>
            <th>Product</th>
            <th className="num">Ordered</th>
            <th className="num">Received</th>
            <th className="num">Cost</th>
          </tr>
        </thead>
        <tbody>
          {order.lines.map((l) => (
            <tr key={l.sku}>
              <td>
                {l.name}
                <div className="sub tight">{l.sku}</div>
              </td>
              <td className="num">{l.quantity}</td>
              <td className="num">{l.received_qty ?? "–"}</td>
              <td className="num">{money(l.quantity * l.unit_cost, order.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {order.activity.length > 0 && (
        <>
          <h3>History</h3>
          <ol className="timeline">
            {order.activity.map((a, i) => (
              <li key={i}>
                <span className="sub tight">{a.at}</span> {a.kind.replace("_", " ")}
                {a.detail ? `: ${a.detail}` : ""}
              </li>
            ))}
          </ol>
        </>
      )}
    </>
  );
}

function PoCardWidget() {
  const { app, outcome, setData, connectionError } = useWidget<PoCard>("Purchase order");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const card = outcome?.data;
  const run = async (tool: "submit_po_draft" | "clear_po_draft") => {
    setBusy(true);
    setMessage(null);
    const r = await callTool<PoCard>(app, tool, {});
    setBusy(false);
    if (r.data) {
      setData(r.data);
      setMessage({ ok: true, text: tool === "submit_po_draft" ? "Submitted." : "Draft cleared." });
      // The button acted outside the conversation: tell the model, so its next answer isn't stale.
      const what =
        r.data.kind === "order"
          ? `The user pressed "Submit purchase order" in the widget: ${r.data.order.po} for ${r.data.order.supplier} was created (status: ${r.data.order.status}). The draft is now empty.`
          : "The user pressed \"Clear draft\" in the widget: the purchase-order draft is now empty.";
      await app?.updateModelContext({ content: [{ type: "text", text: what }] }).catch(() => undefined);
    } else setMessage({ ok: false, text: r.error ?? "That didn't work." });
  };
  return (
    <Frame title="Purchase order" waiting={!outcome && !connectionError} error={connectionError?.message ?? outcome?.error}>
      {card?.kind === "draft" && <DraftCardView draft={card.draft} busy={busy} onSubmit={() => void run("submit_po_draft")} onClear={() => void run("clear_po_draft")} />}
      {card?.kind === "order" && <OrderCardView order={card.order} canManage={card.can_manage} />}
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
      <PoCardWidget />
    </StrictMode>,
  );
}
