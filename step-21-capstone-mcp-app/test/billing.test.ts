/**
 * Billing in the Workers runtime (real Durable Objects, real sign-in): the plan check on every
 * call, the usage counter, the Free plan's "no purchase orders" rule, upgrades, the webhook's
 * front door and the public pages. Neon isn't reachable here, so plans are set in the company's
 * object directly, the way the webhook leaves them.
 */
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { PLANS, type PlanState, signStripePayload, usageMonth } from "../src/billing";
import { companyStateFor } from "../src/user-state";
import { mcp } from "./helpers";
import { type SignedInUser, connectNewUser, registerClient } from "./oauth";

const call = (u: SignedInUser, name: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, caps: Record<string, unknown> = {}) =>
  mcp("tools/call", { name, arguments: args, ...extra }, 1, u.accessToken, caps);
const text = (r: Awaited<ReturnType<typeof call>>) => String(r.body.result?.content?.[0]?.text ?? r.body.error?.message ?? "");
const orgOf = (u: SignedInUser) => u.claims.org_id as string;
const company = (u: SignedInUser) => companyStateFor(env.USER_STATE, orgOf(u));
const setPlan = (u: SignedInUser, plan: PlanState["plan"], status: PlanState["status"] = "active") =>
  company(u).setPlan({ plan, status, eventAt: Date.now() });
const month = () => usageMonth(Date.now());
const useUp = (u: SignedInUser, used: number) => company(u).useUnits(month(), used, Number.MAX_SAFE_INTEGER);
// clear_po_draft needs no database: a cheap 1-unit call for counting.
const CHEAP = "clear_po_draft";

let clientId: string;
beforeAll(async () => {
  clientId = await registerClient();
}, 60_000);

describe("the plan check on every tool call", () => {
  it("a call over the monthly limit is refused with a clear, recoverable message and the pricing link; nothing runs", async () => {
    const u = await connectNewUser(clientId, "LimitHit");
    await setPlan(u, "free");
    await useUp(u, PLANS.free.monthlyUnits);
    const r = await call(u, CHEAP);
    expect(r.body.result?.isError).toBe(true);
    expect(text(r)).toMatch(/Monthly limit reached: this company has used 300 of 300 units on the Free plan/);
    expect(text(r)).toContain("http://localhost/pricing");
    expect(r.body.result?.structuredContent).toMatchObject({ limit_reached: true, plan: "free", used: 300, limit: 300 });
  });

  it("checking the plan still works at the limit (it costs nothing)", async () => {
    const u = await connectNewUser(clientId, "AtLimit");
    await setPlan(u, "free");
    await useUp(u, PLANS.free.monthlyUnits);
    const r = await call(u, "get_my_plan");
    expect(r.body.result?.isError).toBeFalsy();
    expect(r.body.result?.structuredContent).toMatchObject({ plan: "free", used: 300, limit: 300, can_upgrade: true });
  });

  it("each call is counted, and the dashboard costs 2", async () => {
    const u = await connectNewUser(clientId, "Counted");
    await setPlan(u, "team");
    await call(u, CHEAP);
    await call(u, CHEAP);
    await call(u, "show_inventory_dashboard", {}); // fails on data (no Neon here) but was counted
    expect(await company(u).getUsage(month())).toBe(4);
  });

  it("TWENTY calls at once can't go past the limit", async () => {
    const u = await connectNewUser(clientId, "Burst");
    await setPlan(u, "free");
    await useUp(u, PLANS.free.monthlyUnits - 5);
    const results = await Promise.all(Array.from({ length: 20 }, () => call(u, CHEAP)));
    // Some may be refused by the per-user rate limit instead; none may pass the monthly limit.
    expect(await company(u).getUsage(month())).toBe(PLANS.free.monthlyUnits);
    expect(results.filter((r) => /Monthly limit reached/.test(text(r))).length).toBeGreaterThanOrEqual(15);
  }, 60_000);

  it("usage is per company: one company at its limit doesn't touch another's", async () => {
    const full = await connectNewUser(clientId, "FullCo");
    const other = await connectNewUser(clientId, "OtherCo");
    await setPlan(full, "free");
    await setPlan(other, "free");
    await useUp(full, PLANS.free.monthlyUnits);
    expect(text(await call(full, CHEAP))).toMatch(/Monthly limit reached/);
    expect(text(await call(other, CHEAP))).not.toMatch(/Monthly limit reached/);
    expect(await company(other).getUsage(month())).toBe(1);
  });

  it("Free can't submit purchase orders (Team or Business), and nothing is counted", async () => {
    const u = await connectNewUser(clientId, "FreePO");
    await setPlan(u, "free");
    expect(text(await call(u, "submit_po_draft"))).toMatch(/need the Team or Business plan; this company is on Free. The draft is kept/);
    expect(await company(u).getUsage(month())).toBe(0);
  });

  it("a cancelled subscription is the Free plan, at once", async () => {
    const u = await connectNewUser(clientId, "Cancelled");
    await setPlan(u, "business", "canceled");
    expect((await call(u, "get_my_plan")).body.result?.structuredContent).toMatchObject({ plan: "free", status: "canceled", background_jobs: false });
    expect(text(await call(u, "submit_po_draft"))).toMatch(/need the Team or Business plan/);
  });

  it("an older plan copy can't overwrite a newer one in the object", async () => {
    const c = companyStateFor(env.USER_STATE, `org-order-${crypto.randomUUID()}`);
    await c.setPlan({ plan: "business", status: "active", eventAt: 2_000 });
    await c.setPlan({ plan: "free", status: "canceled", eventAt: 1_000 });
    expect(await c.getPlan()).toEqual({ plan: "business", status: "active", eventAt: 2_000 });
  });
});

describe("upgrading", () => {
  it("staff (not an owner or admin) are REFUSED, and nothing is created", async () => {
    const u = await connectNewUser(clientId, "JustStaff");
    await setPlan(u, "free");
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(orgOf(u), u.claims.sub).run();
    const r = await call(u, "upgrade_plan", { plan: "team" }, {}, { elicitation: { url: {} } });
    expect(r.body.result?.isError).toBe(true);
    expect(text(r)).toContain("Only a manager (company owner or admin) can change the plan");
    expect(JSON.stringify(r.body.result)).not.toContain("checkout.stripe.com");
  });

  it("without Stripe set up: a clear message, never a form for card details", async () => {
    const u = await connectNewUser(clientId, "NoStripe");
    await setPlan(u, "free");
    const r = await call(u, "upgrade_plan", { plan: "team" }, {}, { elicitation: { url: {}, form: {} } });
    expect(text(r)).toMatch(/Billing isn't set up on this server yet/);
    expect(JSON.stringify(r.body.result)).not.toMatch(/card number|cvc/i);
  });

  it("a forged sealed state on the retry is refused; the plan is unchanged", async () => {
    const u = await connectNewUser(clientId, "ForgedState");
    await setPlan(u, "free");
    const r = await call(u, "upgrade_plan", { plan: "team" }, { inputResponses: { checkout: { action: "accept" } }, requestState: "v1.forged.state" }, { elicitation: { url: {} } });
    expect(r.body.result?.isError).toBe(true);
    expect(await company(u).getPlan()).toMatchObject({ plan: "free" });
  });
});

describe("the webhook's front door", () => {
  const post = (body: string, sig: string | null) =>
    exports.default.fetch("http://localhost/stripe/webhook", { method: "POST", headers: sig ? { "stripe-signature": sig } : {}, body });
  const event = JSON.stringify({ id: "evt_test1", type: "customer.subscription.deleted", created: Math.floor(Date.now() / 1000), data: { object: { id: "sub_x" } } });
  const SECRET = "whsec_test_only_not_a_real_secret";

  it("no signature, a wrong one, one for another body, or an old one: 400", async () => {
    expect((await post(event, null)).status).toBe(400);
    expect((await post(event, await signStripePayload(event, "whsec_wrong", Date.now()))).status).toBe(400);
    expect((await post(event.replace("sub_x", "sub_y"), await signStripePayload(event, SECRET, Date.now()))).status).toBe(400);
    expect((await post(event, await signStripePayload(event, SECRET, Date.now() - 10 * 60_000))).status).toBe(400);
  });

  it("a live-mode event is refused even when signed", async () => {
    const live = JSON.stringify({ ...JSON.parse(event), livemode: true });
    expect((await post(live, await signStripePayload(live, SECRET, Date.now()))).status).toBe(400);
  });
});

describe("public pages (no sign-in)", () => {
  it("pricing lists the three plans and says test mode; privacy and terms exist", async () => {
    const pricing = await (await exports.default.fetch("http://localhost/pricing")).text();
    for (const s of ["Free", "Team", "Business", "$29 / month", "5,000", "test mode", "Stockroom Inventory"]) expect(pricing).toContain(s);
    expect((await exports.default.fetch("http://localhost/privacy")).status).toBe(200);
    expect((await exports.default.fetch("http://localhost/terms")).status).toBe(200);
  });
});
