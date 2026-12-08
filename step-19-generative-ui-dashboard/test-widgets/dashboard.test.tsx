/**
 * Step 19: the dashboard screen rendered to HTML (no browser): it draws exactly the
 * panels it was given, in order, and data text never becomes markup.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Dashboard } from "../src/dashboard-types";
import { DashboardView } from "../widgets/dashboard";
import { change } from "../widgets/library";

const dash: Dashboard = {
  title: "Last quarter at a glance",
  from: "2026-09-01",
  to: "2026-11-30",
  currency: "PKR",
  panels: [
    {
      type: "kpis",
      data: { revenue: "1200.00", orders: 12, units: 30, avg_order_value: "100.00", previous: { from: "2026-06-02", to: "2026-08-31", revenue: "1000.00", orders: 12, units: 25, avg_order_value: "83.33" } },
    },
    { type: "trend", data: [{ month: "2026-09", revenue: "400.00", orders: 4 }, { month: "2026-10", revenue: "800.00", orders: 8 }] },
    { type: "breakdown", by: "customer", data: [{ name: "<img src=x onerror=alert(1)>", revenue: "700.00", orders: 7, units: 10 }] },
    { type: "forecast", history: [{ month: "2026-10", revenue: "800.00" }], data: [{ month: "2026-12", revenue: "900.00" }], method: "Straight-line trend." },
  ],
};

describe("Dashboard screen", () => {
  it("shows the title, the period and each chosen panel in order", () => {
    const html = renderToStaticMarkup(<DashboardView dash={dash} />);
    expect(html).toContain("Last quarter at a glance");
    expect(html).toContain("2026-09-01 to 2026-11-30");
    const order = ["Key figures", "Revenue by month", "Top customers", "Forecast"].map((t) => html.indexOf(t));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("KPI cards show the change against the previous period", () => {
    const html = renderToStaticMarkup(<DashboardView dash={dash} />);
    expect(html).toContain("PKR 1,200");
    expect(html).toContain("▲ 20.0% vs before");
    expect(change(5, 0)).toBeNull();
  });

  it("marks forecast columns as forecast, for eyes and screen readers", () => {
    const html = renderToStaticMarkup(<DashboardView dash={dash} />);
    expect(html).toContain('class="projected"');
    expect(html).toContain("(forecast)");
  });

  it("a customer name is text, never markup", () => {
    const html = renderToStaticMarkup(<DashboardView dash={dash} />);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});
