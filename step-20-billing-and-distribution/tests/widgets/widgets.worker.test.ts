/**
 * MCP Apps contract (Workers runtime, real OAuth flow): which tool shows which
 * screen, that the screens are served as ui:// resources with the right mime type
 * and no outside access, that results stay small, and that the data behind each
 * screen is the signed-in company's only.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { mcp, useToken } from "../../test/helpers";
import { connectNewUser, registerClient } from "../../test/oauth";

type Tool = { name: string; description?: string; _meta?: { ui?: { resourceUri?: string } } };

beforeAll(async () => {
  useToken((await connectNewUser(await registerClient(), "Widgets")).accessToken);
}, 30_000);

describe("tools point at their screens", () => {
  it("list_orders → table, get_sales_summary → chart, open_order_form → form; the rest have no screen", async () => {
    const tools = (await mcp("tools/list")).body.result?.tools as Tool[];
    const uri = (n: string) => tools.find((t) => t.name === n)?._meta?.ui?.resourceUri;
    expect(uri("list_orders")).toBe("ui://stockroom/orders-table.html");
    expect(uri("get_sales_summary")).toBe("ui://stockroom/sales-chart.html");
    expect(uri("open_order_form")).toBe("ui://stockroom/order-form.html");
    const withScreens = tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => t.name).sort();
    // step 14: generate_sales_report shows the TaskStatus screen
    expect(uri("generate_sales_report")).toBe("ui://stockroom/task-status.html");
    // step 19: show_dashboard shows the composed dashboard
    expect(uri("show_dashboard")).toBe("ui://stockroom/dashboard.html");
    // step 20: get_my_plan shows the plan and usage (no checkout inside)
    expect(uri("get_my_plan")).toBe("ui://stockroom/my-plan.html");
    expect(withScreens).toEqual(["generate_sales_report", "get_my_plan", "get_sales_summary", "list_orders", "open_order_form", "show_dashboard"]);
  });

  it("descriptions tell the model which screen is for what", async () => {
    const tools = (await mcp("tools/list")).body.result?.tools as Tool[];
    const d = (n: string) => tools.find((t) => t.name === n)?.description ?? "";
    expect(d("list_orders")).toMatch(/ORDERS TABLE/);
    expect(d("get_sales_summary")).toMatch(/BAR CHART/);
    expect(d("open_order_form")).toMatch(/ORDER FORM/);
    // and how to choose between the form and a direct call
    expect(d("open_order_form")).toMatch(/call create_order directly/);
  });
});

describe("the screens are ui:// resources", () => {
  it.each([
    ["ui://stockroom/orders-table.html"],
    ["ui://stockroom/sales-chart.html"],
    ["ui://stockroom/order-form.html"],
  ])("%s is served as an MCP App, self-contained, with no outside access", async (uri) => {
    const listed = (await mcp("resources/list")).body.result?.resources as { uri: string; mimeType?: string }[];
    expect(listed.find((r) => r.uri === uri)?.mimeType).toBe("text/html;profile=mcp-app");

    const read = (await mcp("resources/read", { uri })).body.result?.contents as { uri: string; mimeType: string; text: string; _meta?: unknown }[];
    expect(read[0]?.mimeType).toBe("text/html;profile=mcp-app");
    const html = read[0]!.text;
    expect(html).toMatch(/<div id="root">/);
    expect(html.length).toBeGreaterThan(100_000); // React + ext-apps are inlined
    // Nothing is loaded from outside: no remote scripts, styles or images.
    expect(html).not.toMatch(/<script[^>]+src=["']https?:/i);
    expect(html).not.toMatch(/<link[^>]+href=["']https?:/i);
    // No client-specific APIs: only the standard ext-apps runtime.
    expect(html).not.toMatch(/window\.openai/);
  });

  it("the screens hold no company data: the HTML is identical for every caller", async () => {
    const other = await connectNewUser(await registerClient(), "Other");
    const uri = "ui://stockroom/orders-table.html";
    const mine = (await mcp("resources/read", { uri })).body.result?.contents?.[0]?.text;
    const theirs = (await mcp("resources/read", { uri }, 1, other.accessToken)).body.result?.contents?.[0]?.text;
    expect(mine).toBe(theirs);
  });

  it("a ui:// resource needs a signed-in user like everything else", async () => {
    const r = await mcp("resources/read", { uri: "ui://stockroom/order-form.html" }, 1, "bad-token");
    expect(r.status).toBe(401);
  });
});

// The data behind each screen (isolation, size, shape) is tested on a real Postgres in
// widgets.db.test.ts: the Worker tests deliberately have no database to reach.
