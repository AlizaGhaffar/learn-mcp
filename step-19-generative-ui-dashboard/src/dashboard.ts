/**
 * Step 19: the intent-driven sales dashboard ("approved parts" generative UI, book lesson 20.10).
 *
 * The MODEL designs the screen: from the user's words it picks a title, a period and 1 to 5
 * panels from a fixed menu (PANEL_TYPES). The SERVER fills every panel with live data for the
 * signed-in company only, and the widget (widgets/dashboard.tsx) draws each panel with a
 * component from the widget library. So the model chooses WHAT to show, never the SQL, the data
 * or the HTML: each panel type maps to one fixed query, and the company comes from the token.
 *
 * Every function here runs inside forTenant(), one transaction with app.tenant_id set, so
 * row-level security also filters every row by company, as a second lock behind `org_id = $1`.
 */
import { z } from "zod";
import { type Grouping, ToolInputError, getSalesSummary, listOrders } from "./orders";
import type { Sql } from "./sales";

export const PANEL_TYPES = ["kpis", "trend", "breakdown", "recent_orders", "forecast"] as const;
export type PanelType = (typeof PANEL_TYPES)[number];

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

/** One panel the model asks for. A discriminated union: each type has only its own options. */
export const PanelRequest = z.discriminatedUnion("type", [
  z.object({ type: z.literal("kpis") }).describe("KPI cards: revenue, orders, units, average order value, each with the change vs the previous period of the same length"),
  z.object({ type: z.literal("trend") }).describe("Column chart of revenue per month in the period"),
  z
    .object({
      type: z.literal("breakdown"),
      by: z.enum(["product", "customer"]).describe("Rank products or customers"),
      top: z.number().int().min(3).max(10).default(5).describe("How many to show, 3 to 10"),
    })
    .describe("Bar list of the top products or customers by revenue in the period"),
  z
    .object({ type: z.literal("recent_orders"), limit: z.number().int().min(3).max(10).default(5).describe("How many orders, 3 to 10") })
    .describe("Table of the latest orders in the period"),
  z
    .object({ type: z.literal("forecast"), months: z.number().int().min(1).max(6).default(3).describe("Months ahead, 1 to 6") })
    .describe("Revenue forecast for the next months from the trend of the last 12 complete months"),
]);
export type PanelRequest = z.infer<typeof PanelRequest>;

export const DashboardInput = z.object({
  title: z.string().trim().min(3).max(80).describe('A short title in the user\'s words, e.g. "Last quarter at a glance"'),
  from: IsoDate.optional().describe("Period start, YYYY-MM-DD. Default: 1 January of this year"),
  to: IsoDate.optional().describe("Period end, YYYY-MM-DD. Default: today"),
  panels: z
    .array(PanelRequest)
    .min(1)
    .max(5)
    .describe("1 to 5 panels, in the order to show them. Pick only what answers the question; don't add panels the user didn't ask for"),
});
export type DashboardInput = z.infer<typeof DashboardInput>;

// ------------------------------------------------------------------ what the widget receives

import type { Dashboard, Panel } from "./dashboard-types";
export type { Dashboard, Kpis, Panel } from "./dashboard-types";

// ------------------------------------------------------------------ dates (UTC, YYYY-MM-DD)

const day = (d: Date) => d.toISOString().slice(0, 10);
const parse = (s: string) => new Date(`${s}T00:00:00Z`);

/** The period before [from, to] with the same number of days, ending the day before `from`. */
export function previousPeriod(from: string, to: string): { from: string; to: string } {
  const f = parse(from);
  const days = Math.round((parse(to).getTime() - f.getTime()) / 86_400_000) + 1;
  const prevTo = new Date(f.getTime() - 86_400_000);
  const prevFrom = new Date(prevTo.getTime() - (days - 1) * 86_400_000);
  return { from: day(prevFrom), to: day(prevTo) };
}

/** "2026-11" + n months → "2027-02". */
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}

/**
 * Least-squares straight line through the monthly revenues, extended `months` ahead. Simple on
 * purpose: a learner can check it by hand, and the widget labels it as a trend, not a promise.
 * Fewer than 3 months of history gives no forecast (an empty list), rather than a guess.
 */
export function linearForecast(history: { month: string; revenue: number }[], months: number): { month: string; revenue: number }[] {
  const n = history.length;
  if (n < 3) return [];
  const xs = history.map((_, i) => i);
  const ys = history.map((h) => h.revenue);
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  const sxy = xs.reduce((a, x, i) => a + (x - mx) * (ys[i]! - my), 0);
  const sxx = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
  const slope = sxx === 0 ? 0 : sxy / sxx;
  const last = history[n - 1]!.month;
  return Array.from({ length: months }, (_, k) => ({
    month: addMonths(last, k + 1),
    revenue: Math.max(0, my + slope * (n + k - mx)), // never a negative forecast
  }));
}

// ------------------------------------------------------------------ the queries (fixed SQL)

async function totals(tx: Sql, orgId: string, from: string, to: string) {
  const { rows } = await tx.query<{ orders: number; units: number; revenue: string }>(
    `SELECT count(DISTINCT o.order_id)::int AS orders, coalesce(sum(i.quantity), 0)::int AS units,
            coalesce(sum(i.quantity * i.unit_price), 0)::numeric(14,2)::text AS revenue
       FROM orders o
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date <= $3::date`,
    [orgId, from, to],
  );
  const r = rows[0] ?? { orders: 0, units: 0, revenue: "0.00" };
  const aov = r.orders > 0 ? (Number(r.revenue) / r.orders).toFixed(2) : "0.00";
  return { ...r, avg_order_value: aov };
}

async function monthlyRevenue(tx: Sql, orgId: string, from: string, to: string) {
  const { rows } = await tx.query<{ month: string; revenue: string; orders: number }>(
    `SELECT to_char(o.order_date, 'YYYY-MM') AS month, count(DISTINCT o.order_id)::int AS orders,
            sum(i.quantity * i.unit_price)::numeric(14,2)::text AS revenue
       FROM orders o
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date <= $3::date
      GROUP BY 1 ORDER BY 1`,
    [orgId, from, to],
  );
  return rows;
}

/** Builds the whole dashboard in ONE tenant transaction. `today` is passed in so tests can fix it. */
export async function buildDashboard(tx: Sql, orgId: string, input: DashboardInput, today: string): Promise<Dashboard> {
  const from = input.from ?? `${today.slice(0, 4)}-01-01`;
  const to = input.to ?? today;
  if (from > to) throw new ToolInputError("The period starts after it ends: check from and to.");
  const panels: Panel[] = [];

  for (const p of input.panels) {
    if (p.type === "kpis") {
      const prev = previousPeriod(from, to);
      const [now, before] = [await totals(tx, orgId, from, to), await totals(tx, orgId, prev.from, prev.to)];
      panels.push({ type: "kpis", data: { ...now, previous: { ...prev, ...before } } });
    } else if (p.type === "trend") {
      panels.push({ type: "trend", data: await monthlyRevenue(tx, orgId, from, to) });
    } else if (p.type === "breakdown") {
      const s = await getSalesSummary(tx, orgId, { group_by: p.by as Grouping, from, to });
      panels.push({ type: "breakdown", by: p.by, data: s.rows.slice(0, p.top).map((r) => ({ name: r.group, revenue: r.revenue, orders: r.orders, units: r.units })) });
    } else if (p.type === "recent_orders") {
      const page = await listOrders(tx, orgId, { from, to, limit: p.limit });
      panels.push({ type: "recent_orders", data: page.orders });
    } else {
      // History: the 12 COMPLETE months before the current month (a half month would drag it down).
      const thisMonth = today.slice(0, 7);
      const histFrom = `${addMonths(thisMonth, -12)}-01`;
      const histTo = day(new Date(parse(`${thisMonth}-01`).getTime() - 86_400_000));
      const rows = await monthlyRevenue(tx, orgId, histFrom, histTo);
      const history = rows.map((r) => ({ month: r.month, revenue: Number(r.revenue) }));
      panels.push({
        type: "forecast",
        history: rows.map((r) => ({ month: r.month, revenue: r.revenue })),
        data: linearForecast(history, p.months).map((f) => ({ month: f.month, revenue: f.revenue.toFixed(2) })),
        method: `Straight-line trend of the last ${history.length} complete months (${histFrom.slice(0, 7)} to ${histTo.slice(0, 7)}).`,
      });
    }
  }
  return { title: input.title, from, to, currency: "PKR", panels };
}

/** The same dashboard as short text, for the model and for clients without screens. */
export function dashboardText(d: Dashboard): string {
  const pkr = (v: string | number) => `PKR ${Number(v).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  const pct = (now: number, before: number) => (before === 0 ? "n/a" : `${(((now - before) / before) * 100).toFixed(1)}%`);
  const lines = [`${d.title} (${d.from} to ${d.to})`];
  for (const p of d.panels) {
    if (p.type === "kpis") {
      const k = p.data;
      lines.push(
        `KPIs: revenue ${pkr(k.revenue)} (${pct(Number(k.revenue), Number(k.previous.revenue))} vs ${k.previous.from} to ${k.previous.to}), ` +
          `orders ${k.orders} (${pct(k.orders, k.previous.orders)}), units ${k.units}, average order ${pkr(k.avg_order_value)}.`,
      );
    } else if (p.type === "trend") {
      lines.push(p.data.length ? `Revenue by month: ${p.data.map((m) => `${m.month} ${pkr(m.revenue)}`).join(", ")}.` : "Revenue by month: no sales in the period.");
    } else if (p.type === "breakdown") {
      lines.push(p.data.length ? `Top ${p.by}s: ${p.data.map((r) => `${r.name} ${pkr(r.revenue)}`).join(", ")}.` : `Top ${p.by}s: none in the period.`);
    } else if (p.type === "recent_orders") {
      lines.push(p.data.length ? `Latest orders: ${p.data.map((o) => `${o.order_ref} ${o.date} ${o.customer} ${pkr(o.total)}`).join("; ")}.` : "Latest orders: none in the period.");
    } else {
      lines.push(
        p.data.length
          ? `Forecast (${p.method}): ${p.data.map((f) => `${f.month} ${pkr(f.revenue)}`).join(", ")}. A trend line, not a promise.`
          : "Forecast: not enough complete months of history (needs 3).",
      );
    }
  }
  return lines.join("\n");
}
