/**
 * Step 17 — through /mcp, in the Workers runtime: every tool call leaves ONE structured line
 * with the tool, the user, the time and how it ended, and no argument values or tokens.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mcp } from "../../test/helpers";
import { type SignedInUser, connectNewUser, registerClient } from "../../test/oauth";

let user: SignedInUser;
beforeAll(async () => {
  user = await connectNewUser(await registerClient(), "LogCheck");
}, 60_000);
afterEach(() => vi.restoreAllMocks());

const toolLines = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls
    .map((c) => String(c[0]))
    .filter((s: string) => s.startsWith("{"))
    .map((s) => JSON.parse(s) as Record<string, unknown>)
    .filter((l) => l.audit === "tool_call");

describe("one structured line per tool call", () => {
  it("a successful call: tool, user, company, duration, outcome ok", async () => {
    const log = vi.spyOn(console, "log");
    await mcp("tools/call", { name: "view_draft", arguments: {} }, 1, user.accessToken);
    const [line] = toolLines(log);
    expect(line).toMatchObject({ tool: "view_draft", user: user.claims.sub, org: user.claims.org_id, outcome: "ok", error_type: null, ms: expect.any(Number) });
    expect(typeof line!.request).toBe("string");
  });

  it("a failing call says what KIND of failure, and never logs the argument values or the token", async () => {
    const log = vi.spyOn(console, "log");
    // Worker tests never reach Neon, so a database tool fails: exactly the case logs are for.
    await mcp("tools/call", { name: "list_orders", arguments: { customer: "Quetta Mart" } }, 1, user.accessToken);
    const [line] = toolLines(log);
    expect(line).toMatchObject({ tool: "list_orders", outcome: "error", error_type: "database", arg_names: ["customer"] });
    const all = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(all).not.toContain("Quetta Mart");
    expect(all).not.toContain(user.accessToken);
  });

  it("calls that aren't tool calls (tools/list) add no tool line", async () => {
    const log = vi.spyOn(console, "log");
    await mcp("tools/list", {}, 1, user.accessToken);
    expect(toolLines(log)).toEqual([]);
  });
});
