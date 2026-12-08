/**
 * Step 17 — the eval set names only tools the server REALLY lists (over MCP, signed in), so a
 * renamed tool breaks CI here instead of silently failing every eval run.
 */
import { describe, expect, it } from "vitest";
import type { EvalSet } from "../../evals/grade";
import { mcp } from "../../test/helpers";
import { connectNewUser, registerClient } from "../../test/oauth";
import evalSet from "../../evals/tool-selection.json";

describe("the eval set against tools/list", () => {
  it("every expected and alternative tool exists, and each widget tool points at its ui:// screen", async () => {
    const set = evalSet as unknown as EvalSet;
    const user = await connectNewUser(await registerClient(), "EvalCheck");
    const list = await mcp("tools/list", {}, 1, user.accessToken);
    const tools = list.body.result?.tools as { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
    const names = new Set(tools.map((t) => t.name));
    for (const p of set.prompts) {
      expect(names, `${p.id} expected`).toContain(p.expected_tool);
      for (const alt of p.also_ok ?? []) expect(names, `${p.id} also_ok`).toContain(alt);
    }
    for (const [tool, uri] of Object.entries(set.widgets)) {
      expect(tools.find((t) => t.name === tool)?._meta?.ui?.resourceUri, tool).toBe(uri);
    }
  }, 30_000);
});
