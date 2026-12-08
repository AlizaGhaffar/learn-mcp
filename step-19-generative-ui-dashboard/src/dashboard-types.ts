/**
 * Step 19: what the dashboard tool returns and the widget draws. No imports, so the widget
 * (widgets/dashboard.tsx) can share these types without pulling in Worker code.
 */
export interface Kpis {
  revenue: string;
  orders: number;
  units: number;
  avg_order_value: string;
  previous: { from: string; to: string; revenue: string; orders: number; units: number; avg_order_value: string };
}
export type Panel =
  | { type: "kpis"; data: Kpis }
  | { type: "trend"; data: { month: string; revenue: string; orders: number }[] }
  | { type: "breakdown"; by: "product" | "customer"; data: { name: string; revenue: string; orders: number; units: number }[] }
  | { type: "recent_orders"; data: { order_ref: string; date: string; customer: string; lines: number; total: string }[] }
  | { type: "forecast"; history: { month: string; revenue: string }[]; data: { month: string; revenue: string }[]; method: string };

export interface Dashboard {
  title: string;
  from: string;
  to: string;
  currency: "PKR";
  panels: Panel[];
}
