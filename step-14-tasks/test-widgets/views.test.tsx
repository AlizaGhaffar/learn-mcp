/**
 * The three screens rendered to HTML (react-dom/server), without a browser or a host.
 * Checks what a person (and a screen reader) gets, the empty and error states,
 * and that text from the data can never become markup.
 */
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OrderFormView } from "../widgets/order-form";
import { OrdersTableView } from "../widgets/orders-table";
import { SalesChartView } from "../widgets/sales-chart";
import { callTool, readResult } from "../widgets/shared";

const page = {
  currency: "PKR",
  next_cursor: "abc",
  orders: [
    { order_ref: "SO-0180", date: "2026-11-26", customer: "Multan Grocers", lines: 1, total: "2400.00" },
    { order_ref: "SO-0179", date: "2026-11-24", customer: "Faisalabad Supply", lines: 3, total: "32280.00" },
  ],
};

describe("OrdersTable", () => {
  it("renders a real table with a caption, column headers and one row per order", () => {
    const html = renderToStaticMarkup(<OrdersTableView page={page} onNext={() => {}} />);
    expect(html).toContain("<caption>Orders, newest first</caption>");
    expect((html.match(/<th scope="col"/g) ?? []).length).toBe(5);
    expect((html.match(/<tr>/g) ?? []).length).toBe(3); // header + 2 orders
    expect(html).toContain("SO-0180");
    expect(html).toContain("PKR 32,280");
  });

  it("shows 'Next page' only when there is more, and says how many are shown", () => {
    expect(renderToStaticMarkup(<OrdersTableView page={page} onNext={() => {}} />)).toContain("Next page");
    const last = renderToStaticMarkup(<OrdersTableView page={{ ...page, next_cursor: null }} onNext={() => {}} />);
    expect(last).not.toContain("Next page");
    expect(last).toContain("that&#x27;s all");
  });

  it("has an empty state and an error notice that screen readers announce", () => {
    expect(renderToStaticMarkup(<OrdersTableView page={{ ...page, orders: [], next_cursor: null }} />)).toContain("No orders match.");
    expect(renderToStaticMarkup(<OrdersTableView page={page} error="Connection lost" />)).toMatch(/role="alert"[^>]*>Connection lost/);
  });

  it("disables the button while loading", () => {
    expect(renderToStaticMarkup(<OrdersTableView page={page} busy onNext={() => {}} />)).toMatch(/<button[^>]*disabled[^>]*>Loading…/);
  });

  it("TEXT FROM DATA NEVER BECOMES MARKUP: a hostile customer name is escaped", () => {
    const evil = { ...page, orders: [{ ...page.orders[0]!, customer: '<img src=x onerror="alert(1)"><script>steal()</script>' }] };
    const html = renderToStaticMarkup(<OrdersTableView page={evil} />);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=");
  });
});

describe("SalesChart", () => {
  const summary = {
    group_by: "product" as const,
    currency: "PKR",
    total_revenue: "3202740.00",
    truncated: false,
    rows: [
      { group: "Cooking Oil 5L", orders: 80, units: 254, revenue: "813800.00" },
      { group: "Sugar 5kg", orders: 40, units: 100, revenue: "90000.00" },
    ],
  };

  it("draws a bar per group, the longest at 100%, with the numbers readable as text", () => {
    const html = renderToStaticMarkup(<SalesChartView summary={summary} onGroup={() => {}} />);
    expect(html).toContain('style="width:100%"');
    expect(html).toMatch(/width:11(\.\d+)?%/); // 90,000 / 813,800
    expect(html).toContain("PKR 813,800");
    expect(html).toContain("254 units"); // spoken by screen readers, hidden visually
    expect(html).toContain("PKR 3,202,740");
  });

  it("marks the current grouping with aria-pressed and offers all three", () => {
    const html = renderToStaticMarkup(<SalesChartView summary={summary} onGroup={() => {}} />);
    expect(html).toMatch(/aria-pressed="true"[^>]*>By product/);
    expect(html).toMatch(/aria-pressed="false"[^>]*>By month/);
    expect(html).toMatch(/aria-pressed="false"[^>]*>By customer/);
  });

  it("copes with no sales, with all-zero revenue, and says when it cut at 25 groups", () => {
    expect(renderToStaticMarkup(<SalesChartView summary={{ ...summary, rows: [] }} />)).toContain("No sales in that period.");
    const zero = renderToStaticMarkup(<SalesChartView summary={{ ...summary, rows: [{ group: "X", orders: 0, units: 0, revenue: "0.00" }] }} />);
    expect(zero).toContain("width:2%"); // a sliver, never NaN
    expect(zero).not.toContain("NaN");
    expect(renderToStaticMarkup(<SalesChartView summary={{ ...summary, truncated: true }} />)).toContain("top 25 groups only");
  });
});

describe("OrderForm", () => {
  const options = {
    currency: "PKR",
    customers: ["Karachi Foods", "Quetta Mart"],
    products: [
      { name: "Cooking Oil 5L", list_price: "3300.00" },
      { name: "Sugar 5kg", list_price: "900.00" },
    ],
  };

  it("has labelled fields, today's prices in the menu and a live total", () => {
    const html = renderToStaticMarkup(<OrderFormView options={options} initial={{ customer: "Quetta Mart", lines: [{ product: "Cooking Oil 5L", quantity: 2 }] }} />);
    expect(html).toContain('aria-label="New order"');
    expect(html).toMatch(/<label[^>]*>Customer<select/);
    expect(html).toContain("Cooking Oil 5L (PKR 3,300)");
    expect(html).toContain("Total at today&#x27;s prices: PKR 6,600");
  });

  it("can't submit with a duplicate product or a bad quantity, and says why", () => {
    const dup = renderToStaticMarkup(
      <OrderFormView options={options} initial={{ lines: [{ product: "Sugar 5kg", quantity: 1 }, { product: "Sugar 5kg", quantity: 2 }] }} />,
    );
    expect(dup).toContain("Each product can appear only once");
    expect(dup).toMatch(/<button type="submit"[^>]*disabled/);
    const bad = renderToStaticMarkup(<OrderFormView options={options} initial={{ lines: [{ product: "Sugar 5kg", quantity: 0 }] }} />);
    expect(bad).toMatch(/<button type="submit"[^>]*disabled/);
  });

  it("enables 'Place order' for a valid order", () => {
    const ok = renderToStaticMarkup(<OrderFormView options={options} initial={{ lines: [{ product: "Sugar 5kg", quantity: 3 }] }} />);
    expect(ok).not.toMatch(/<button type="submit"[^>]*disabled/);
  });

  it("shows a friendly empty state when the company has no customers or products", () => {
    expect(renderToStaticMarkup(<OrderFormView options={{ ...options, customers: [] }} />)).toContain("nothing to order");
  });

  it("hostile product names are escaped in the menu", () => {
    const html = renderToStaticMarkup(
      <OrderFormView options={{ ...options, products: [{ name: '"><script>x()</script>', list_price: "1.00" }] }} />,
    );
    expect(html).not.toContain("<script>x()");
  });
});

describe("tool results and callbacks (shared.tsx)", () => {
  it("readResult turns a server error into a readable message, and missing data into a clear one", () => {
    expect(readResult({ isError: true, content: [{ type: "text", text: "Forbidden (403): admins only" }] })).toEqual({ error: "Forbidden (403): admins only" });
    expect(readResult({ content: [{ type: "text", text: "x" }] }).error).toMatch(/without data/);
    expect(readResult(undefined).error).toMatch(/no answer/);
    expect(readResult<{ a: number }>({ structuredContent: { a: 1 } })).toEqual({ data: { a: 1 } });
  });

  it("callTool sends exactly the tool name and arguments, and never a company or user", async () => {
    const seen: unknown[] = [];
    const fakeApp = {
      callServerTool: async (req: unknown) => {
        seen.push(req);
        return { structuredContent: { ok: true } };
      },
    };
    const r = await callTool(fakeApp as never, "list_orders", { cursor: "c1", customer: "Quetta Mart" });
    expect(r).toEqual({ data: { ok: true } });
    expect(seen).toEqual([{ name: "list_orders", arguments: { cursor: "c1", customer: "Quetta Mart" } }]);
  });

  it("callTool never throws: a failed callback becomes a calm message", async () => {
    const broken = { callServerTool: async () => { throw new Error("socket closed: secret detail"); } };
    const r = await callTool(broken as never, "create_order", {});
    expect(r.error).toBe("The request couldn't be completed. Try again.");
    expect(r.error).not.toMatch(/secret/);
    expect((await callTool(null, "create_order", {})).error).toMatch(/Not connected/);
  });
});

// Two problems that only showed up in the real clients (Claude screenshots), kept from coming back.
describe("stylesheet regressions found in the real clients", () => {
  const css = readFileSync("widgets/styles.css", "utf8");

  it("bars use a solid colour, not the host's very pale background-info (faint bars in Claude)", () => {
    expect(css).not.toMatch(/--w-bar:\s*var\(--color-background-info/);
    expect(css).toMatch(/--w-bar:\s*var\(--color-text-info/);
  });

  it("form controls stay inside their grid cell (the Remove button overlapped the quantity box)", () => {
    expect(css).toMatch(/select,\s*input\s*\{[^}]*width:\s*100%[^}]*min-width:\s*0/);
    expect(css).toMatch(/\.line\s*\{[^}]*minmax\(0,\s*1fr\)/);
  });
});
