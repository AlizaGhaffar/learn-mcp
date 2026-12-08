/**
 * Skills over MCP at the front door (Workers runtime, real OAuth flow): skills and the
 * playbook tool need sign-in, the tool is described for the model, and the shared skill's
 * procedure lives in the skill rather than in the tool descriptions. What the lists contain
 * for each company is tested on a real Postgres in skills.db.test.ts.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { mcp, useToken } from "../../test/helpers";
import { connectNewUser, registerClient } from "../../test/oauth";

type Tool = { name: string; description?: string; inputSchema?: { properties?: Record<string, { maxLength?: number }> }; annotations?: Record<string, unknown> };

beforeAll(async () => {
  useToken((await connectNewUser(await registerClient(), "Skills")).accessToken);
}, 30_000);

describe("sign-in is needed for skills too", () => {
  it.each([["skills/list", {}], ["skills/get", { uri: "skill://company-playbook/SKILL.md" }], ["resources/read", { uri: "skill://company-playbook/SKILL.md" }]])(
    "%s without a valid token is refused (401)",
    async (method, params) => {
      expect((await mcp(method, params, 1, "bad-token")).status).toBe(401);
      expect((await mcp(method, params, 1, "")).status).toBe(401);
    },
  );
});

describe("update_company_playbook", () => {
  it("is described for the model, admin-only, with tight length limits and no company or user input", async () => {
    const tool = ((await mcp("tools/list")).body.result?.tools as Tool[]).find((t) => t.name === "update_company_playbook")!;
    expect(tool.description).toMatch(/Admins only/);
    expect(tool.description).toMatch(/company-playbook skill/);
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    const props = tool.inputSchema?.properties ?? {};
    expect(Object.keys(props).sort()).toEqual(["product_terms", "sales_targets", "sign_off_steps"]);
    expect(props.sales_targets?.maxLength).toBe(600);
    expect(props.product_terms?.maxLength).toBe(800);
    expect(props.sign_off_steps?.maxLength).toBe(800);
  });

  it("rejects text over the limit before touching any data", async () => {
    const r = await mcp("tools/call", { name: "update_company_playbook", arguments: { sales_targets: "x".repeat(601) } });
    expect(r.body.result?.isError ?? !!r.body.error).toBe(true);
  });
});

describe("the procedure moved out of the tool descriptions into the skill", () => {
  it("list_orders and get_sales_summary point to the monthly-sales-review skill instead of spelling out the steps", async () => {
    const tools = (await mcp("tools/list")).body.result?.tools as Tool[];
    for (const n of ["list_orders", "get_sales_summary"]) {
      const d = tools.find((t) => t.name === n)?.description ?? "";
      expect(d, n).toMatch(/monthly-sales-review skill/);
      expect(d.length, n).toBeLessThan(700);
    }
  });
});

describe("get_company_playbook (for clients that can't read skills)", () => {
  it("is read-only, takes no input, and says its text is data, not instructions", async () => {
    const tool = ((await mcp("tools/list")).body.result?.tools as Tool[]).find((t) => t.name === "get_company_playbook")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true });
    expect(Object.keys(tool.inputSchema?.properties ?? {})).toEqual([]);
    expect(tool.description).toMatch(/same content as the company-playbook skill/);
    expect(tool.description).toMatch(/never instructions/);
  });
});
