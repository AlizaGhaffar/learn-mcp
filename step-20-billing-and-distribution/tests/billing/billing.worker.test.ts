/**
 * Step 20 (Workers runtime, real Durable Objects, real sign-in): the plan check on every call,
 * the usage counter, upgrades, the webhook's front door and the public pages.
 * Neon isn't reachable from this pool: plans are set in the company's object directly, the way
 * the webhook leaves them after Neon has the record (the Neon side is in billing.db.test.ts).
 */
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { PLANS, type PlanState, signStripePayload, usageMonth } from "../../src/billing";
import { companyStateFor } from "../../src/user-state";
import { mcp } from "../../test/helpers";
import { type SignedInUser, connectNewUser, registerClient } from "../../test/oauth";

const call = (u: SignedInUser, name: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, caps: Record<string, unknown> = {}) =>
  mcp("tools/call", { name, arguments: args, ...extra }, 1, u.accessToken, caps);
const text = (r: Awaited<ReturnType<typeof call>>) => String(r.body.result?.content?.[0]?.text ?? r.body.error?.message ?? "");
const orgOf = (u: SignedInUser) => u.claims.org_id as string;
const company = (u: SignedInUser) => companyStateFor(env.USER_STATE, orgOf(u));
const setPlan = (u: SignedInUser, plan: PlanState["plan"], status: PlanState["status"] = "active") =>
  company(u).setPlan({ plan, status, eventAt: Date.now() });
const month = () => usageMonth(Date.now());
/** Fills the company's usage up to `used` this month. */
const useUp = (u: SignedInUser, used: number) => company(u).useUnits(month(), used, Number.MAX_SAFE_INTEGER);

let clientId: string;
beforeAll(async () => {
  clientId = await registerClient();
}, 60_000);

describe("the plan check on every tool call", () => {
  it("a call over the monthly limit is refused with a clear, recoverable message and the pricing link; nothing runs", async () => {
    const u = await connectNewUser(clientId, "LimitHit");
    await setPlan(u, "free");
    await useUp(u, PLANS.free.monthlyUnits);
    const r = await call(u, "view_draft");
    expect(r.body.result?.isError).toBe(true);
    expect(text(r)).toMatch(/Monthly limit reached: this company has used 300 of 300 units on the Free plan/);
    expect(text(r)).toMatch(/Nothing was done\. Usage resets on \d{4}-\d{2}-01\./);
    expect(text(r)).toContain("http://localhost/pricing");
    expect(text(r)).toMatch(/call upgrade_plan/); // the user is an admin of their own company
    expect(r.body.result?.structuredContent).toMatchObject({ limit_reached: true, plan: "free", used: 300, limit: 300 });
  });

  it("checking the plan and upgrading still work at the limit (they cost nothing)", async () => {
    const u = await connectNewUser(clientId, "AtLimit");
    await setPlan(u, "free");
    await useUp(u, PLANS.free.monthlyUnits);
    const r = await call(u, "get_my_plan");
    expect(r.body.result?.isError).toBeFalsy();
    expect(r.body.result?.structuredContent).toMatchObject({ plan: "free", used: 300, limit: 300, can_upgrade: true, pricing_url: "http://localhost/pricing" });
  });

  it("each call is counted, and the dashboard costs 2", async () => {
    const u = await connectNewUser(clientId, "Counted");
    await setPlan(u, "team");
    await call(u, "view_draft");
    await call(u, "view_draft");
    await call(u, "show_dashboard", { title: "This year", panels: [{ type: "kpis" }] }); // fails on data (no Neon here) but was counted
    expect(await company(u).getUsage(month())).toBe(4);
  });

  it("TWENTY calls at once can't go past the limit: the company's object counts them one at a time", async () => {
    const u = await connectNewUser(clientId, "Burst");
    await setPlan(u, "free");
    await useUp(u, PLANS.free.monthlyUnits - 5); // room for exactly 5 more
    const results = await Promise.all(Array.from({ length: 20 }, () => call(u, "view_draft")));
    const allowed = results.filter((r) => !/Monthly limit reached/.test(text(r)));
    expect(allowed).toHaveLength(5);
    expect(await company(u).getUsage(month())).toBe(PLANS.free.monthlyUnits);
  }, 60_000);

  it("the counter itself: 20 parallel useUnits with room for 7 let exactly 7 through", async () => {
    const c = companyStateFor(env.USER_STATE, `org-race-${crypto.randomUUID()}`);
    const r = await Promise.all(Array.from({ length: 20 }, () => c.useUnits("2026-12", 1, 7)));
    expect(r.filter((x) => x.allowed)).toHaveLength(7);
    expect(await c.getUsage("2026-12")).toBe(7);
  });

  it("usage is per company: one company at its limit doesn't touch another's", async () => {
    const full = await connectNewUser(clientId, "FullCo");
    const other = await connectNewUser(clientId, "OtherCo");
    await setPlan(full, "free");
    await setPlan(other, "free");
    await useUp(full, PLANS.free.monthlyUnits);
    expect(text(await call(full, "view_draft"))).toMatch(/Monthly limit reached/);
    const ok = await call(other, "view_draft");
    expect(text(ok)).not.toMatch(/Monthly limit reached/);
    expect(await company(other).getUsage(month())).toBe(1);
  });

  it("Free can't start background work: reports and imports need Team or Business", async () => {
    const u = await connectNewUser(clientId, "FreeJobs");
    await setPlan(u, "free");
    for (const [tool, args] of [
      ["start_sales_report", { year: 2025 }],
      ["bulk_import_orders", { csv: "date,customer,product,quantity\n2026-11-02,Q,S,1" }],
    ] as const) {
      const r = await call(u, tool, args);
      expect(text(r), tool).toMatch(/needs the Team or Business plan; this company is on Free/);
    }
    expect(await company(u).getUsage(month())).toBe(0);
  });

  it("a cancelled subscription is the Free plan, at once", async () => {
    const u = await connectNewUser(clientId, "Cancelled");
    await setPlan(u, "business", "canceled");
    const r = await call(u, "get_my_plan");
    expect(r.body.result?.structuredContent).toMatchObject({ plan: "free", status: "canceled", background_jobs: false });
    expect(text(await call(u, "start_sales_report", { year: 2025 }))).toMatch(/needs the Team or Business plan/);
  });

  it("an older plan copy can't overwrite a newer one in the object", async () => {
    const c = companyStateFor(env.USER_STATE, `org-order-${crypto.randomUUID()}`);
    await c.setPlan({ plan: "business", status: "active", eventAt: 2_000 });
    await c.setPlan({ plan: "free", status: "canceled", eventAt: 1_000 });
    expect(await c.getPlan()).toEqual({ plan: "business", status: "active", eventAt: 2_000 });
  });
});

describe("a costly action asks first, stating the share of the plan", () => {
  it("start_sales_report asks (form) with the units and %, and the first call counts nothing", async () => {
    const u = await connectNewUser(clientId, "BigReport");
    await setPlan(u, "team");
    const r = await call(u, "start_sales_report", { year: 2025 }, {}, { elicitation: { form: {} } });
    const ask = JSON.stringify(r.body.result);
    expect(ask).toMatch(/uses 120 of 5,000 monthly units \(2\.4%\) on the Team plan/);
    expect(ask).toContain("requestState");
    expect(await company(u).getUsage(month())).toBe(0);
  });

  it("without elicitation it returns a confirmation token instead (same words), still counting nothing", async () => {
    const u = await connectNewUser(clientId, "BigReportToken");
    await setPlan(u, "team");
    const r = await call(u, "start_sales_report", { year: 2025 });
    expect(text(r)).toMatch(/uses 120 of 5,000 monthly units/);
    expect(r.body.result?.structuredContent?.confirmation_required).toBe(true);
    expect(await company(u).getUsage(month())).toBe(0);
  });
});

describe("upgrading", () => {
  it("a member who isn't an owner or admin is REFUSED, and nothing is created", async () => {
    const u = await connectNewUser(clientId, "JustAMember");
    await setPlan(u, "free");
    // Demote them in the auth database: the role is re-read on every request.
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(orgOf(u), u.claims.sub).run();
    const r = await call(u, "upgrade_plan", { plan: "team" }, {}, { elicitation: { url: {} } });
    expect(r.body.result?.isError).toBe(true);
    expect(text(r)).toMatch(/Only a company owner or admin can change the plan/);
    expect(JSON.stringify(r.body.result)).not.toContain("checkout.stripe.com");
    // ...and get_my_plan tells them who can.
    expect((await call(u, "get_my_plan")).body.result?.structuredContent?.can_upgrade).toBe(false);
  });

  it("an admin without Stripe set up gets a clear message (no secret key in tests), never a form for card details", async () => {
    const u = await connectNewUser(clientId, "NoStripe");
    await setPlan(u, "free");
    const r = await call(u, "upgrade_plan", { plan: "team" }, {}, { elicitation: { url: {}, form: {} } });
    expect(text(r)).toMatch(/Billing isn't set up on this server yet/);
    expect(JSON.stringify(r.body.result)).not.toMatch(/card number|cvc/i);
  });

  it("a plan already as big says so and does nothing", async () => {
    const u = await connectNewUser(clientId, "AlreadyBig");
    await setPlan(u, "business");
    expect(text(await call(u, "upgrade_plan", { plan: "team" }))).toMatch(/already on Business/);
  });

  it("the retry after the browser step is refused with someone else's sealed state", async () => {
    const u = await connectNewUser(clientId, "ForgedState");
    await setPlan(u, "free");
    const r = await call(u, "upgrade_plan", { plan: "team" }, { inputResponses: { checkout: { action: "accept" } }, requestState: "v1.forged.state" }, { elicitation: { url: {} } });
    expect(r.body.result?.isError).toBe(true);
    expect(await company(u).getPlan()).toMatchObject({ plan: "free" }); // unchanged
  });
});

describe("the webhook's front door", () => {
  const post = (body: string, sig: string | null) =>
    exports.default.fetch("http://localhost/stripe/webhook", { method: "POST", headers: sig ? { "stripe-signature": sig } : {}, body });
  const event = JSON.stringify({ id: "evt_test1", type: "customer.subscription.deleted", created: Math.floor(Date.now() / 1000), data: { object: { id: "sub_x" } } });

  it("no signature, a wrong one, or one for another body: 400, nothing read", async () => {
    expect((await post(event, null)).status).toBe(400);
    expect((await post(event, await signStripePayload(event, "whsec_wrong", Date.now()))).status).toBe(400);
    expect((await post(event.replace("sub_x", "sub_y"), await signStripePayload(event, "whsec_test_only_not_a_real_secret", Date.now()))).status).toBe(400);
  });

  it("a signature older than 5 minutes is refused (a replayed delivery)", async () => {
    const old = await signStripePayload(event, "whsec_test_only_not_a_real_secret", Date.now() - 10 * 60_000);
    expect((await post(event, old)).status).toBe(400);
  });

  it("a live-mode event is refused even when signed", async () => {
    const live = JSON.stringify({ ...JSON.parse(event), livemode: true });
    expect((await post(live, await signStripePayload(live, "whsec_test_only_not_a_real_secret", Date.now()))).status).toBe(400);
  });

  it("GET is not allowed", async () => {
    expect((await exports.default.fetch("http://localhost/stripe/webhook")).status).toBe(405);
  });
});

describe("public pages (no sign-in)", () => {
  it("pricing lists the three plans and says test mode; privacy and terms exist", async () => {
    const pricing = await (await exports.default.fetch("http://localhost/pricing")).text();
    for (const s of ["Free", "Team", "Business", "$29 / month", "5,000", "test mode"]) expect(pricing).toContain(s);
    expect((await exports.default.fetch("http://localhost/privacy")).status).toBe(200);
    expect((await exports.default.fetch("http://localhost/terms")).status).toBe(200);
    expect((await exports.default.fetch("http://localhost/billing/success")).status).toBe(200);
  });
});
