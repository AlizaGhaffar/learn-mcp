/**
 * The plan check that runs at the start of EVERY tool call, before the MCP SDK sees the request.
 *
 * The company's plan and this month's usage live in ONE Durable Object per company
 * (org:<orgId>:company, named from the verified token). Neon keeps the billing record; the
 * object keeps the copy the check reads, so a call costs one object round trip, not a query.
 */
import { env } from "cloudflare:workers";
import {
  BACKGROUND_TOOLS,
  CONFIRMING_TOOLS,
  CONFIRM_UNITS,
  type Plan,
  type PlanId,
  type PlanState,
  PLAN_IDS,
  effectivePlan,
  nextReset,
  readPlanState,
  toolCost,
  usageMonth,
} from "./billing";
import { type Sql, forTenant } from "./db";
import { connectionForRequest } from "./postgres";
import type { TenantContext } from "./tenant";
import { companyStateFor } from "./user-state";

/** The plan a company has before it ever pays (vars: "free"; the test config may set another). */
export const defaultPlan = (): PlanId => {
  const p = (env as unknown as { DEFAULT_PLAN?: string }).DEFAULT_PLAN;
  return (PLAN_IDS as readonly string[]).includes(p ?? "") ? (p as PlanId) : "free";
};

/** A public page (no sign-in) with the plans and how to upgrade. Opens outside the chat. */
export const pricingUrl = (): string => `${env.BASE_URL}/pricing`;

/** A JSON-RPC request, as much of it as the gate reads. */
export interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown> & { name?: unknown; arguments?: unknown; inputResponses?: unknown };
}

/** Billing rows (inventory schema, 0103) are reached through the shared Hyperdrive config. */
export async function withBillingDb<T>(fn: (db: Sql) => Promise<T>): Promise<T> {
  const conn = connectionForRequest(env.HYPERDRIVE.connectionString);
  try {
    return await fn(await conn.get());
  } finally {
    await conn.close();
  }
}

/**
 * The company's plan: the object's copy, or (first time only) the Neon record, which is then
 * copied into the object. If Neon can't be reached, the default plan is used for this call
 * only and nothing is cached: a database blip never downgrades or upgrades anyone for good.
 */
export async function planStateFor(orgId: string): Promise<PlanState | null> {
  const company = companyStateFor(env.USER_STATE, orgId);
  const cached = await company.getPlan();
  if (cached) return cached;
  try {
    const stored = await withBillingDb((db) => forTenant(db, orgId, (tx) => readPlanState(tx, orgId)));
    return await company.setPlan(stored ?? { plan: defaultPlan(), status: "active", eventAt: 0 });
  } catch {
    console.error(JSON.stringify({ org: orgId, event: "plan_lookup_failed" }));
    return null;
  }
}

export async function currentPlan(orgId: string): Promise<Plan> {
  return effectivePlan(await planStateFor(orgId), defaultPlan());
}

/** For the purchase-order Workflow at run time: does the company's plan STILL include purchase orders? */
export async function planAllowsBackground(orgId: string): Promise<boolean> {
  return (await currentPlan(orgId)).backgroundJobs;
}

function refusal(id: RpcRequest["id"], text: string, structured: Record<string, unknown>) {
  return { jsonrpc: "2.0" as const, id: id ?? null, result: { isError: true, content: [{ type: "text" as const, text }], structuredContent: structured } };
}

/**
 * Returns null when the call may go ahead (and has been counted), or the JSON-RPC answer to
 * send instead: a clear, recoverable message with the pricing link and what to do next.
 */
export async function billingGate(tenant: TenantContext, rpc: RpcRequest, now = Date.now()) {
  const name = typeof rpc.params?.name === "string" ? rpc.params.name : "";
  const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
  const cost = toolCost(name, args);
  if (cost === 0) return null;

  const plan = await currentPlan(tenant.orgId);
  const upgradeHint =
    tenant.role === "admin"
      ? "You are an admin: call upgrade_plan to open Stripe Checkout for a bigger plan."
      : "Ask a company owner or admin to upgrade (they can ask the assistant to upgrade the plan).";

  if (BACKGROUND_TOOLS.has(name) && !plan.backgroundJobs) {
    return refusal(rpc.id, `Purchase orders (${name}) need the Team or Business plan; this company is on ${plan.name}. The draft is kept. ${upgradeHint} Plans: ${pricingUrl()}`, {
      plan_required: "team",
      plan: plan.id,
      pricing_url: pricingUrl(),
    });
  }

  // A big job asks the user first (its handler shows the form with the share of the plan).
  // The first call only checks that it would fit; the confirmed retry is the one that counts.
  const confirmed = rpc.params?.inputResponses !== undefined || args.confirmation_token !== undefined;
  const count = !(CONFIRMING_TOOLS.has(name) && cost >= CONFIRM_UNITS && !confirmed);

  const month = usageMonth(now);
  const r = await companyStateFor(env.USER_STATE, tenant.orgId).useUnits(month, cost, plan.monthlyUnits, count);
  if (r.allowed) return null;

  console.log(JSON.stringify({ audit: "usage_limit", org: tenant.orgId, user: tenant.userId, tool: name, used: r.used, limit: r.limit, request: tenant.requestId }));
  const text =
    `Monthly limit reached: this company has used ${r.used.toLocaleString("en-US")} of ${r.limit.toLocaleString("en-US")} units on the ${plan.name} plan ` +
    `and ${name} needs ${cost}. Nothing was done. Usage resets on ${nextReset(now)}. ${upgradeHint} Plans: ${pricingUrl()}`;
  return refusal(rpc.id, text, { limit_reached: true, plan: plan.id, used: r.used, limit: r.limit, cost, resets_on: nextReset(now), pricing_url: pricingUrl() });
}
