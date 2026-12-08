/**
 * Step 17 — the eval set and its grader, in Node (no model, no network).
 * A grader that is wrong makes every eval result wrong, so it gets tests of its own.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type EvalCase, type EvalSet, argsMatch, grade, panelsMatch, passed, resultsTable } from "../../evals/grade";

const set = JSON.parse(readFileSync("evals/tool-selection.json", "utf8")) as EvalSet;
const c: EvalCase = { id: "X", persona: "staff", prompt: "p", expected_tool: "list_orders", expected_args: { customer: "Quetta Mart" }, also_ok: ["find_products"] };

describe("the eval set", () => {
  it("has 31 prompts (step 19 added E31, the dashboard) with unique ids, from both personas", () => {
    expect(set.prompts).toHaveLength(31);
    expect(new Set(set.prompts.map((p) => p.id)).size).toBe(31);
    expect(new Set(set.prompts.map((p) => p.persona))).toEqual(new Set(["manager", "staff"]));
  });

  it("covers every widget", () => {
    const expected = new Set(set.prompts.map((p) => p.expected_tool));
    for (const tool of Object.keys(set.widgets)) expect(expected, tool).toContain(tool);
  });
});

describe("grading", () => {
  const W = { list_orders: "ui://stockroom/orders-table.html" };

  it("the right tool with the right arguments passes (strings compared case-insensitively), and names its widget", () => {
    const g = grade(c, [{ name: "list_orders", input: { customer: "quetta mart ", limit: 25 } }], W);
    expect(g.verdict).toBe("pass");
    expect(g.widget).toBe("ui://stockroom/orders-table.html");
  });

  it("the right tool with a wrong or missing argument is 'wrong args'", () => {
    expect(grade(c, [{ name: "list_orders", input: { customer: "Lahore Traders" } }], W).verdict).toBe("wrong args");
    expect(grade(c, [{ name: "list_orders", input: {} }], W).verdict).toBe("wrong args");
    expect(argsMatch(undefined, null)).toBe(true);
  });

  it("an allowed look-up first passes as an alternative; any other first tool fails", () => {
    const alt = grade(c, [{ name: "find_products", input: {} }, { name: "list_orders", input: { customer: "Quetta Mart" } }], W);
    expect(alt.verdict).toBe("pass (alternative)");
    expect(passed(alt)).toBe(true);
    const wrong = grade(c, [{ name: "get_sales_summary", input: {} }, { name: "list_orders", input: { customer: "Quetta Mart" } }], W);
    expect(wrong.verdict).toBe("wrong tool");
    expect(passed(wrong)).toBe(false);
  });

  it("no tool at all fails, and the table counts passes", () => {
    const rows = [grade(c, [], W), grade(c, [{ name: "list_orders", input: { customer: "Quetta Mart" } }], W)];
    expect(rows[0]!.verdict).toBe("no tool");
    const t = resultsTable("T", rows);
    expect(t).toContain("**1 / 2 passed** (50%)");
    expect(t).toContain("| X | `list_orders` | — | no tool |");
  });
});

describe("step 19: dashboard panels", () => {
  const c: EvalCase = { id: "D", persona: "manager", prompt: "forecast", expected_tool: "show_dashboard", expected_panels: ["kpis", "forecast"] };
  const W = { show_dashboard: "ui://stockroom/dashboard.html" };

  it("passes when every expected panel is there (extra panels are fine)", () => {
    const input = { title: "t", panels: [{ type: "kpis" }, { type: "trend" }, { type: "forecast" }] };
    expect(panelsMatch(c.expected_panels, input)).toBe(true);
    expect(grade(c, [{ name: "show_dashboard", input }], W)).toMatchObject({ verdict: "pass", widget: "ui://stockroom/dashboard.html" });
  });

  it("a missing panel is 'wrong args', and says which panels were expected", () => {
    const g = grade(c, [{ name: "show_dashboard", input: { title: "t", panels: [{ type: "kpis" }] } }], W);
    expect(g.verdict).toBe("wrong args");
    expect(g.note).toContain("kpis, forecast");
  });
});
