/**
 * Step 18: `npm run test:staging` — the LIVE cross-tenant check, run against the deployed
 * staging Worker before every production release (CI runs it between the two deploys).
 *
 * The cross-tenant suite in tests/tenancy proves isolation in the Workers runtime and on
 * Postgres. This one proves it on the real deployment: real OAuth, real Durable Objects, real
 * KV, real Neon (the staging database). Two throwaway users sign up, so two separate companies;
 * nothing touches a real company, and no secret is needed.
 *
 *   npm run test:staging [-- --server <staging /mcp>] [-- --production <production /mcp>]
 */
import { callMcp, signUpThrowaway } from "./live-client.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const STAGING = arg("server") ?? "https://learn-mcp-step-18-staging.alizaghaffar.workers.dev/mcp";
const PRODUCTION = arg("production") ?? "https://learn-mcp-step-18.alizaghaffar.workers.dev/mcp";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
}
const sc = (r: Awaited<ReturnType<typeof callMcp>>) => r.body.result?.structuredContent ?? {};

// 0. No token, no data.
const anon = await callMcp(STAGING, undefined, "tools/list");
check("no token → 401", anon.status === 401, `got ${anon.status}`);

// 1. Two companies.
const a = await signUpThrowaway(STAGING, "StagingA");
const b = await signUpThrowaway(STAGING, "StagingB");
check("two throwaway users signed up on staging", Boolean(a && b));

const listed = await callMcp(STAGING, a, "tools/list");
check("tools/list works with a token", (listed.body.result?.tools?.length ?? 0) > 0, `${listed.body.result?.tools?.length ?? 0} tools`);

// 2. Per-user state (Durable Objects): A's draft is invisible to B.
await callMcp(STAGING, a, "tools/call", { name: "add_to_draft", arguments: { product: "Staging Check Rice 5kg", quantity: 2, customer: "Staging Check Customer" } });
const draftA = await callMcp(STAGING, a, "tools/call", { name: "view_draft", arguments: {} });
const draftB = await callMcp(STAGING, b, "tools/call", { name: "view_draft", arguments: {} });
check("A sees A's draft", JSON.stringify(sc(draftA)).includes("Staging Check Rice 5kg"));
check("B does NOT see A's draft", !JSON.stringify(draftB.body).includes("Staging Check"));

// 3. Per-company settings (Neon with row-level security, cached in KV): A's change stays in A.
const setA = await callMcp(STAGING, a, "tools/call", { name: "update_company_settings", arguments: { sales_threshold: 424242 } });
check("A (admin of A's company) can change A's settings", !setA.body.result?.isError, setA.body.result?.isError ? setA.body.result.content?.[0]?.text?.slice(0, 120) : "");
const getA = await callMcp(STAGING, a, "tools/call", { name: "get_company_settings", arguments: {} });
const getB = await callMcp(STAGING, b, "tools/call", { name: "get_company_settings", arguments: {} });
check("A reads its new threshold", JSON.stringify(sc(getA)).includes("424242"));
check("B does NOT get A's threshold", !JSON.stringify(getB.body).includes("424242"));

// 4. Business rows: neither new company sees any other company's orders.
const ordersB = await callMcp(STAGING, b, "tools/call", { name: "list_orders", arguments: {} });
const rows = (sc(ordersB).orders as unknown[] | undefined) ?? [];
check("B's new company sees no orders from any other company", !ordersB.body.result?.isError && rows.length === 0, `${rows.length} rows`);

// 5. Environments don't share sign-in: a staging token is refused by production.
const cross = await callMcp(PRODUCTION, a, "tools/list");
check("a staging token is refused by PRODUCTION", cross.status === 401, `got ${cross.status}`);

console.log(failures ? `\n${failures} check(s) FAILED: do not release.` : "\nAll staging isolation checks passed.");
process.exit(failures ? 1 : 0);
