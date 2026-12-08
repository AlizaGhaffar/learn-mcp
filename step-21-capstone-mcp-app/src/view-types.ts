/**
 * The shapes the tools return as structuredContent and the widgets render. Types only (no
 * runtime code), so the widget bundles import them without pulling in server code.
 */
import type { Dashboard } from "./dashboard";
import type { ReorderSuggestion, StockRow } from "./inventory";
import type { PurchaseOrder } from "./purchasing";

export type { Dashboard, PurchaseOrder, ReorderSuggestion, StockRow };

export interface StockList {
  currency: string;
  filters: { search: string | null; low_only: boolean; supplier: string | null };
  totals: { products: number; low: number; out: number };
  rows: StockRow[];
  next_cursor: string | null;
}

export interface ReorderForm {
  currency: string;
  supplier: string | null;
  suggestions: ReorderSuggestion[];
  /** What is already in the caller's draft, so the form can show it. */
  draft: DraftView | null;
}

export interface DraftLineView {
  sku: string;
  name: string;
  unit: string;
  quantity: number;
  unit_cost: number;
  supplier: string | null;
}

export interface DraftView {
  currency: string;
  lines: DraftLineView[];
  notes: string | null;
  total: number;
  suppliers: string[];
  /** Lines whose SKU no longer exists (removed since they were added). */
  missing: string[];
}

/** The purchase-order card shows either the caller's draft or a saved order. */
export type PoCard = { kind: "draft"; draft: DraftView } | { kind: "order"; order: PurchaseOrder; can_manage: boolean };
