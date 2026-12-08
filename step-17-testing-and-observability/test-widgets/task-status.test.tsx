/**
 * Step 14 — the TaskStatus screen rendered to HTML (no browser): progress, the confirmation
 * question, the finished report, a stopped report, and that data can never become markup.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type ReportState, TaskStatusView, progressOf, questionOf } from "../widgets/task-status";

const base: ReportState = { report_id: "rpt-org-1", status: "running", stage: "queued", summary: null };
const summary = {
  year: 2025,
  period: { from: "2025-07", to: "2026-12", months: 18 },
  currency: "PKR",
  orders: 169,
  units: 2216,
  revenue: "2934130.00",
  best_month: "2026-07",
  top_products: [{ name: "Cooking Oil 5L", revenue: "758000.00" }],
  top_customers: [{ name: "Quetta Mart", revenue: "430940.00" }],
};

describe("TaskStatus", () => {
  it("reads progress and the question out of the stage", () => {
    expect(progressOf("reading orders, month 5 of 18 (2025-07 to 2026-12)")).toEqual({ done: 5, total: 18 });
    expect(questionOf("waiting for your confirmation: 18-month report, 2025-07 to 2026-12")).toEqual({ months: 18, label: "2025-07 to 2026-12" });
    expect(questionOf("queued")).toBeNull();
  });

  it("while working: the stage, a progress bar and a Cancel button", () => {
    const html = renderToStaticMarkup(<TaskStatusView report={{ ...base, stage: "reading orders, month 5 of 18 (2025-07 to 2026-12)" }} onCancel={() => {}} />);
    expect(html).toContain('<progress max="18" value="5"');
    expect(html).toContain("Cancel report");
    expect(html).toContain('role="status"');
  });

  it("waiting for confirmation: the size, and Yes / No buttons", () => {
    const html = renderToStaticMarkup(
      <TaskStatusView report={{ ...base, stage: "waiting for your confirmation: 18-month report, 2025-07 to 2026-12" }} onAnswer={() => {}} />,
    );
    expect(html).toContain("18 months of orders (2025-07 to 2026-12)");
    expect(html).toContain("Yes, build it");
    expect(html).toContain("No, cancel");
  });

  it("finished: the period, totals and top products", () => {
    const html = renderToStaticMarkup(<TaskStatusView report={{ ...base, status: "awaiting_approval", stage: "x", summary }} />);
    expect(html).toContain("Sales report 2025-07 to 2026-12");
    expect(html).toContain("PKR 2,934,130");
    expect(html).toContain("Cooking Oil 5L");
    expect(html).toContain("Waiting for a company admin");
    expect(html).not.toContain("Cancel report");
  });

  it("stopped: the reason, announced as an alert; and text from data stays text", () => {
    const html = renderToStaticMarkup(
      <TaskStatusView report={{ ...base, status: "refused", stop_reason: "<img src=x onerror=alert(1)> was removed" }} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});
