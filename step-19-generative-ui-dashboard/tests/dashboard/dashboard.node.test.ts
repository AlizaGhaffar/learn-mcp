/**
 * Step 19: the dashboard's pure parts, in Node: periods, the forecast maths, the input the
 * model may send (the approved panels only) and the text summary.
 */
import { describe, expect, it } from "vitest";
import { DashboardInput, addMonths, dashboardText, linearForecast, previousPeriod } from "../../src/dashboard";

describe("periods", () => {
  it("the previous period has the same length and ends the day before", () => {
    expect(previousPeriod("2026-10-01", "2026-12-31")).toEqual({ from: "2026-07-01", to: "2026-09-30" });
    expect(previousPeriod("2026-01-01", "2026-01-31")).toEqual({ from: "2025-12-01", to: "2025-12-31" });
  });

  it("months add across the year", () => {
    expect(addMonths("2026-11", 3)).toBe("2027-02");
    expect(addMonths("2026-01", -12)).toBe("2025-01");
  });
});

describe("forecast", () => {
  it("a straight line continues: 100, 200, 300 → 400, 500", () => {
    const h = [
      { month: "2026-01", revenue: 100 },
      { month: "2026-02", revenue: 200 },
      { month: "2026-03", revenue: 300 },
    ];
    expect(linearForecast(h, 2)).toEqual([
      { month: "2026-04", revenue: 400 },
      { month: "2026-05", revenue: 500 },
    ]);
  });

  it("never forecasts below zero, and refuses with fewer than 3 months", () => {
    const falling = [
      { month: "2026-01", revenue: 300 },
      { month: "2026-02", revenue: 100 },
      { month: "2026-03", revenue: 0 },
    ];
    expect(linearForecast(falling, 2).every((f) => f.revenue >= 0)).toBe(true);
    expect(linearForecast(falling.slice(0, 2), 3)).toEqual([]);
  });
});

describe("what the model may ask for", () => {
  it("accepts approved panels with their options, and fills defaults", () => {
    const ok = DashboardInput.parse({ title: "Last quarter", panels: [{ type: "kpis" }, { type: "breakdown", by: "product" }, { type: "forecast" }] });
    expect(ok.panels[1]).toEqual({ type: "breakdown", by: "product", top: 5 });
    expect(ok.panels[2]).toEqual({ type: "forecast", months: 3 });
  });

  it("refuses an unknown panel, a raw SQL field, too many panels, or none", () => {
    expect(DashboardInput.safeParse({ title: "x y z", panels: [{ type: "sql", query: "SELECT 1" }] }).success).toBe(false);
    expect(DashboardInput.safeParse({ title: "x y z", panels: [] }).success).toBe(false);
    expect(DashboardInput.safeParse({ title: "x y z", panels: Array(6).fill({ type: "kpis" }) }).success).toBe(false);
    expect(DashboardInput.safeParse({ title: "x y z", panels: [{ type: "breakdown", by: "supplier" }] }).success).toBe(false);
  });

  it("has no way to name a company: the input schema has no company or user field", () => {
    const fields = Object.keys(DashboardInput.shape);
    expect(fields).toEqual(["title", "from", "to", "panels"]);
  });
});

describe("text for the model", () => {
  it("gives the same numbers, with the change vs the previous period", () => {
    const text = dashboardText({
      title: "Q4",
      from: "2026-10-01",
      to: "2026-12-31",
      currency: "PKR",
      panels: [
        {
          type: "kpis",
          data: { revenue: "1100.00", orders: 11, units: 20, avg_order_value: "100.00", previous: { from: "2026-07-01", to: "2026-09-30", revenue: "1000.00", orders: 10, units: 18, avg_order_value: "100.00" } },
        },
        { type: "forecast", history: [], data: [], method: "" },
      ],
    });
    expect(text).toContain("revenue PKR 1,100 (10.0%");
    expect(text).toContain("not enough complete months");
  });
});
