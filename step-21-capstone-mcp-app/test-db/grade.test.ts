/**
 * The eval set and its grader, in Node (no model, no network). A wrong grader makes every eval
 * result wrong, so it gets tests of its own.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type EvalCase, type EvalSet, grade, passed } from "../evals/grade.ts";
import { WIDGET_URIS } from "../src/widgets.ts";

const set = JSON.parse(readFileSync("evals/tool-selection.json", "utf8")) as EvalSet;
// The tool list the server publishes (also checked against the live list in test/auth.test.ts).
const TOOLS = [
  "list_my_companies", "list_company_members", "invite_member", "remove_member", "get_company_settings", "update_company_settings", "list_stock", "get_product", "list_suppliers",
  "record_stock_movement", "open_reorder_form", "add_to_po_draft", "view_po_draft", "clear_po_draft", "submit_po_draft",
  "list_purchase_orders", "get_purchase_order", "approve_purchase_order", "cancel_purchase_order", "confirm_delivery",
  "show_inventory_dashboard", "get_my_plan", "upgrade_plan",
];

describe("the eval set", () => {
  it("has 25 prompts with unique ids, from both personas", () => {
    expect(set.prompts).toHaveLength(25);
    expect(new Set(set.prompts.map((p) => p.id)).size).toBe(25);
    expect(new Set(set.prompts.map((p) => p.persona))).toEqual(new Set(["manager", "staff"]));
  });

  it("names only real tools and real widgets, and covers every widget", () => {
    for (const p of set.prompts) for (const t of [p.expected_tool, ...(p.also_ok ?? [])]) expect(TOOLS, p.id).toContain(t);
    const uris = new Set<string>(Object.values(WIDGET_URIS));
    for (const u of Object.values(set.widgets)) expect(uris.has(u), u).toBe(true);
    const shown = new Set(set.prompts.map((p) => set.widgets[p.expected_tool]).filter(Boolean));
    expect(shown).toEqual(uris);
  });
});

describe("the grader", () => {
  const c: EvalCase = { id: "X", persona: "staff", prompt: "p", expected_tool: "record_stock_movement", expected_args: { kind: "sale", sku: "PEN-BL-50" }, also_ok: ["get_product"] };
  it("passes the right first tool with the right args (strings case-insensitive)", () => {
    expect(grade(c, [{ name: "record_stock_movement", input: { kind: "Sale", sku: "pen-bl-50", quantity: 3 } }], set.widgets).verdict).toBe("pass");
  });
  it("wrong args, wrong tool, no tool", () => {
    expect(grade(c, [{ name: "record_stock_movement", input: { kind: "adjust", sku: "PEN-BL-50" } }], set.widgets).verdict).toBe("wrong args");
    expect(grade(c, [{ name: "list_stock", input: {} }], set.widgets).verdict).toBe("wrong tool");
    expect(grade(c, [], set.widgets).verdict).toBe("no tool");
  });
  it("a look-up first is an alternative pass", () => {
    const g = grade(c, [{ name: "get_product", input: {} }, { name: "record_stock_movement", input: { kind: "sale", sku: "PEN-BL-50" } }], set.widgets);
    expect(passed(g)).toBe(true);
  });
  it("dashboard panels: every expected panel must be asked for", () => {
    const d: EvalCase = { id: "D", persona: "manager", prompt: "p", expected_tool: "show_inventory_dashboard", expected_panels: ["kpis", "low_stock"] };
    expect(grade(d, [{ name: "show_inventory_dashboard", input: { panels: ["low_stock", "kpis", "open_orders"] } }], set.widgets).verdict).toBe("pass");
    expect(grade(d, [{ name: "show_inventory_dashboard", input: { panels: ["kpis"] } }], set.widgets).verdict).toBe("wrong args");
  });
});
