/**
 * Step 17 — the eval sets name only tools the server REALLY lists (over MCP, signed in), so a
 * renamed tool breaks CI here instead of silently failing every eval run.
 * Step 19 — the dashboard set too, and its expected panels are real panel types.
 */
import { describe, expect, it } from "vitest";
import type { EvalSet } from "../../evals/grade";
import { PANEL_TYPES } from "../../src/dashboard";
import { mcp } from "../../test/helpers";
import { connectNewUser, registerClient } from "../../test/oauth";
import dashboardSet from "../../evals/dashboard.json";
import evalSet from "../../evals/tool-selection.json";

describe("the eval sets against tools/list", () => {
  it("every expected and alternative tool exists, and each widget tool points at its ui:// screen", async () => {
    const user = await connectNewUser(await registerClient(), "EvalCheck");
    const list = await mcp("tools/list", {}, 1, user.accessToken);
    const tools = list.body.result?.tools as { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
    const names = new Set(tools.map((t) => t.name));
    for (const set of [evalSet, dashboardSet] as unknown as EvalSet[]) {
      for (const p of set.prompts) {
        expect(names, `${p.id} expected`).toContain(p.expected_tool);
        for (const alt of p.also_ok ?? []) expect(names, `${p.id} also_ok`).toContain(alt);
        for (const panel of p.expected_panels ?? []) expect(PANEL_TYPES as readonly string[], `${p.id} panel`).toContain(panel);
      }
      for (const [tool, uri] of Object.entries(set.widgets)) {
        expect(tools.find((t) => t.name === tool)?._meta?.ui?.resourceUri, tool).toBe(uri);
      }
    }
    expect((dashboardSet as unknown as EvalSet).prompts).toHaveLength(20);
  }, 30_000);
});
