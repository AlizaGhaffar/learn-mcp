/**
 * Step 20: plans, usage costs and the Stripe webhook's logic.
 *
 * Book lesson 17.9 and 20.15: the value lives on the server, the check of who has paid runs on
 * the server at the start of EVERY tool call, and payment happens on Stripe's own page. The
 * model never sees a card, a price id or a key, and nothing the client sends can change a plan:
 * only a Stripe event whose signature checks out, for a Checkout session the SERVER recorded
 * against a company.
 *
 * No Cloudflare imports: the Node and PGlite tests run this file directly.
 */
import { forTenant } from "./orders";
import type { Sql } from "./sales";

// ------------------------------------------------------------------------ plans

export type PlanId = "free" | "team" | "business";
export const PLAN_IDS = ["free", "team", "business"] as const;

export interface Plan {
  id: PlanId;
  name: string;
  /** Usage units per calendar month (UTC). Most tool calls cost 1. */
  monthlyUnits: number;
  priceUsd: number;
  /** Year-end reports (Workflows) and bulk imports (Queues). */
  backgroundJobs: boolean;
}

/**
 * The same three rows as the `plans` table (0014_billing.sql); a test checks they match.
 * Sized from the free tiers this server runs on: Free stays far inside them, and a paid
 * plan's price covers Workers Paid, Neon Launch and Workers AI at its full monthly usage.
 */
export const PLANS: Record<PlanId, Plan> = {
  free: { id: "free", name: "Free", monthlyUnits: 300, priceUsd: 0, backgroundJobs: false },
  team: { id: "team", name: "Team", monthlyUnits: 5_000, priceUsd: 29, backgroundJobs: true },
  business: { id: "business", name: "Business", monthlyUnits: 25_000, priceUsd: 99, backgroundJobs: true },
};

export type BillingStatus = "active" | "past_due" | "canceled";

/** What the company's Durable Object keeps, and what every check reads. */
export interface PlanState {
  plan: PlanId;
  status: BillingStatus;
  /** Stripe's time of the event that set it (ms), or 0 for the default. Newer wins. */
  eventAt: number;
}

/** A canceled subscription is the Free plan; past_due keeps the plan while Stripe retries the card. */
export function effectivePlan(state: PlanState | null, fallback: PlanId = "free"): Plan {
  if (!state) return PLANS[fallback];
  return state.status === "canceled" ? PLANS.free : PLANS[state.plan];
}

// ----------------------------------------------------------------- usage costs

/** Calls that never cost anything: seeing your plan, upgrading, and looking at or stopping work already paid for. */
export const FREE_TOOLS: ReadonlySet<string> = new Set([
  "get_my_plan",
  "upgrade_plan",
  "list_my_companies",
  "get_report_status",
  "get_import_status",
  "cancel_sales_report",
]);

/** Tools that start background work: only on plans with backgroundJobs. */
export const BACKGROUND_TOOLS: ReadonlySet<string> = new Set(["start_sales_report", "generate_sales_report", "bulk_import_orders"]);

/** A report costs 10 units per month of data it reads. */
export const UNITS_PER_REPORT_MONTH = 10;
/** At or above this many units, the tool asks the user to confirm first (with the share of the plan it uses). */
export const CONFIRM_UNITS = 100;

/**
 * Units one tool call costs. The arguments matter for the big jobs: a year-long report reads
 * twelve months, an import of 1,000 rows writes 1,000 rows. Unknown or malformed arguments
 * cost the default, never less.
 */
export function toolCost(tool: string, args: Record<string, unknown> = {}): number {
  if (FREE_TOOLS.has(tool)) return 0;
  switch (tool) {
    case "show_dashboard":
      return 2; // up to five queries in one call
    case "start_sales_report":
      return 12 * UNITS_PER_REPORT_MONTH;
    case "generate_sales_report": {
      const m = typeof args.months === "number" && Number.isInteger(args.months) ? Math.min(Math.max(args.months, 1), 24) : 12;
      return m * UNITS_PER_REPORT_MONTH;
    }
    case "bulk_import_orders": {
      const rows = typeof args.csv === "string" ? Math.max(args.csv.split(/\r?\n/).filter((l) => l.trim()).length - 1, 1) : 1;
      return Math.max(10, Math.ceil(rows / 10)); // 1 unit per 10 rows, at least 10
    }
    default:
      return 1;
  }
}

/** Which tools ask the user before spending a large share of the plan (their handler shows the form). */
export const CONFIRMING_TOOLS: ReadonlySet<string> = new Set(["start_sales_report"]);

/** The usage month, in UTC: "2026-12". Usage starts again at 0 on the 1st. */
export const usageMonth = (now: number): string => new Date(now).toISOString().slice(0, 7);

/** The first moment of the next usage month (for "resets on ..."). */
export function nextReset(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

export function usageShare(units: number, plan: Plan): string {
  return `${units} of ${plan.monthlyUnits.toLocaleString("en-US")} monthly units (${((units / plan.monthlyUnits) * 100).toFixed(1)}%)`;
}

// ------------------------------------------------------------ Neon: plan record

export async function readPlanState(tx: Sql, orgId: string): Promise<PlanState | null> {
  const { rows } = await tx.query<{ plan: PlanId; status: BillingStatus; last_event_at: Date | string | null }>(
    "SELECT plan, status, last_event_at FROM company_billing WHERE org_id = $1",
    [orgId],
  );
  const r = rows[0];
  if (!r) return null;
  return { plan: r.plan, status: r.status, eventAt: r.last_event_at ? new Date(r.last_event_at).getTime() : 0 };
}

/** Roles that may pay for the company. */
export const BILLING_ROLES = ["owner", "admin"] as const;
export const canManageBilling = (role: string): boolean => (BILLING_ROLES as readonly string[]).includes(role);

/**
 * Records a Checkout session the server just created, against the company that asked. Runs
 * inside forTenant(orgId), so row-level security makes the row this company's own.
 */
export async function recordCheckout(tx: Sql, orgId: string, sessionId: string, plan: Exclude<PlanId, "free">, userId: string): Promise<void> {
  await tx.query("INSERT INTO checkout_sessions (org_id, session_id, plan, created_by) VALUES ($1, $2, $3, $4)", [orgId, sessionId, plan, userId]);
}

// ------------------------------------------------- the company reference in Stripe

/**
 * A Stripe event arrives with no company. The server puts a reference it SIGNED into the
 * Checkout session (client_reference_id) and the subscription (metadata.stockroom_ref):
 * "<orgId>_<hmac>" (letters, digits and underscores only, as Stripe's
 * client_reference_id allows). The webhook reads it only as a CANDIDATE: an edited or invented reference
 * fails the HMAC, and even a valid one changes nothing unless that company's own rows (read
 * under row-level security) hold the session or subscription the event is about.
 * Plain metadata such as a company id or name is never read.
 */
export const REF_FIELD = "stockroom_ref";

export async function companyRef(secret: string, orgId: string): Promise<string> {
  return `${orgId}_${(await hmacHex(secret, `stockroom-billing-ref:${orgId}`)).slice(0, 32)}`;
}

export async function companyFromRef(secret: string, ref: unknown): Promise<string | null> {
  if (typeof ref !== "string" || ref.length > 200) return null;
  const dot = ref.lastIndexOf("_");
  if (dot < 1) return null;
  const orgId = ref.slice(0, dot);
  return sameHex(ref, await companyRef(secret, orgId)) ? orgId : null;
}

// --------------------------------------------------------- Stripe: signatures

const enc = new TextEncoder();

async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time compare of two hex strings. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Stripe's signature check: HMAC-SHA256 of "<t>.<raw body>" with the endpoint's secret, within 5 minutes. */
export const SIGNATURE_TOLERANCE_S = 300;

export async function verifyStripeSignature(rawBody: string, header: string | null, secret: string, nowMs: number): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim().split("="));
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const v1 = parts.filter(([k]) => k === "v1").map(([, v]) => v ?? "");
  if (!Number.isFinite(t) || v1.length === 0) return false;
  if (Math.abs(nowMs / 1000 - t) > SIGNATURE_TOLERANCE_S) return false;
  const expected = await hmacHex(secret, `${t}.${rawBody}`);
  return v1.some((v) => sameHex(v, expected));
}

/** Builds a valid header. For tests and the local webhook script only. */
export async function signStripePayload(rawBody: string, secret: string, nowMs: number): Promise<string> {
  const t = Math.floor(nowMs / 1000);
  return `t=${t},v1=${await hmacHex(secret, `${t}.${rawBody}`)}`;
}

// -------------------------------------------------------------- Stripe: events

/** The few fields of a Stripe event this server reads. Everything else is ignored. */
export interface StripeEvent {
  id: string;
  type: string;
  created: number; // seconds
  livemode?: boolean;
  data: { object: Record<string, unknown> };
}

export const HANDLED_EVENTS = ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"] as const;

export type ApplyResult =
  | { outcome: "applied"; orgId: string; state: PlanState }
  | { outcome: "duplicate" | "older" | "ignored"; orgId?: string; reason: string };

export interface ApplyDeps {
  /** Maps a Stripe price id (from env) to our plan. */
  planForPrice(priceId: string): PlanId | null;
  /** The key the company references were signed with. */
  refSecret: string;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length <= 255 ? v : null);

function subscriptionStatus(s: string | null): BillingStatus {
  if (s === "active" || s === "trialing") return "active";
  if (s === "past_due" || s === "unpaid" || s === "incomplete") return "past_due";
  return "canceled"; // canceled, incomplete_expired, paused, anything unknown: no paid access
}

function priceOf(sub: Record<string, unknown>): string | null {
  const items = (sub.items as { data?: { price?: { id?: unknown } }[] } | undefined)?.data;
  return str(items?.[0]?.price?.id);
}

/**
 * Applies ONE verified Stripe event. `db` is a plain connection as the connector role.
 *   1. A CANDIDATE company from the signed reference (client_reference_id on a session,
 *      metadata.stockroom_ref on a subscription). No valid reference: ignored.
 *   2. In ONE transaction for that company (row-level security on): the session must be one
 *      we recorded for it, or the subscription the one its billing row already holds.
 *      Otherwise ignored: a reference can't move another company's session or subscription.
 *   3. The event id is stored once (a duplicate changes nothing), and an event older than the
 *      last one applied is recorded but doesn't change the plan.
 * The plan bought comes from OUR session record, never from the event's metadata.
 */
export async function applyStripeEvent(db: Sql, event: StripeEvent, deps: ApplyDeps): Promise<ApplyResult> {
  if (!(HANDLED_EVENTS as readonly string[]).includes(event.type)) return { outcome: "ignored", reason: `event type ${event.type} not used` };
  const obj = event.data?.object ?? {};
  const objectId = str(obj.id);
  if (!objectId) return { outcome: "ignored", reason: "event has no object id" };

  const isCheckout = event.type === "checkout.session.completed";
  const ref = isCheckout ? obj.client_reference_id : (obj.metadata as Record<string, unknown> | undefined)?.[REF_FIELD];
  const orgId = await companyFromRef(deps.refSecret, ref);
  if (!orgId) return { outcome: "ignored", reason: "no valid Stockroom reference on the event" };

  const eventAt = event.created * 1000;
  return forTenant(db, orgId, async (tx): Promise<ApplyResult> => {
    const record = async (outcome: string) =>
      (
        await tx.query<{ event_id: string }>(
          "INSERT INTO stripe_events (org_id, event_id, type, event_at, outcome) VALUES ($1, $2, $3, to_timestamp($4), $5) ON CONFLICT (event_id) DO NOTHING RETURNING event_id",
          [orgId, event.id, event.type, event.created, outcome],
        )
      ).rows.length === 1;
    const seen = await tx.query("SELECT 1 FROM stripe_events WHERE event_id = $1", [event.id]);
    if (seen.rows.length > 0) return { outcome: "duplicate", orgId, reason: "event already processed" };

    const current = await readPlanState(tx, orgId);
    let next: PlanState;
    let customer: string | null = null;
    let subscription: string | null = null;
    if (isCheckout) {
      const s = await tx.query<{ plan: PlanId }>("SELECT plan FROM checkout_sessions WHERE org_id = $1 AND session_id = $2", [orgId, objectId]);
      const plan = s.rows[0]?.plan;
      if (!plan) return { outcome: "ignored", orgId, reason: "not a checkout session this server recorded for the company" };
      if (obj.payment_status !== "paid" && obj.status !== "complete") {
        await record("ignored: not paid");
        return { outcome: "ignored", orgId, reason: "checkout not paid" };
      }
      subscription = str(obj.subscription);
      customer = str(obj.customer);
      next = { plan, status: "active", eventAt };
    } else {
      const sub = await tx.query<{ stripe_subscription: string | null }>("SELECT stripe_subscription FROM company_billing WHERE org_id = $1", [orgId]);
      if (sub.rows[0]?.stripe_subscription !== objectId) return { outcome: "ignored", orgId, reason: "not the company's subscription" };
      const status = event.type === "customer.subscription.deleted" ? "canceled" : subscriptionStatus(str(obj.status));
      next = { plan: status === "canceled" ? "free" : (deps.planForPrice(priceOf(obj) ?? "") ?? current?.plan ?? "free"), status, eventAt };
      subscription = objectId;
    }

    if (current && eventAt < current.eventAt) {
      await record("ignored: older than the last change applied");
      return { outcome: "older", orgId, reason: "an older event arrived after a newer one" };
    }
    // Two deliveries racing: the primary key lets only one insert win; the other changes nothing.
    if (!(await record(`applied: ${next.plan} ${next.status}`))) return { outcome: "duplicate", orgId, reason: "event already processed" };
    await tx.query(
      `INSERT INTO company_billing (org_id, plan, status, stripe_customer, stripe_subscription, last_event_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, to_timestamp($6), now())
       ON CONFLICT (org_id) DO UPDATE SET plan = EXCLUDED.plan, status = EXCLUDED.status,
         stripe_customer = COALESCE(EXCLUDED.stripe_customer, company_billing.stripe_customer),
         stripe_subscription = COALESCE(EXCLUDED.stripe_subscription, company_billing.stripe_subscription),
         last_event_at = EXCLUDED.last_event_at, updated_at = now()`,
      [orgId, next.plan, next.status, customer, subscription, event.created],
    );
    if (isCheckout) await tx.query("UPDATE checkout_sessions SET completed_at = now() WHERE org_id = $1 AND session_id = $2", [orgId, objectId]);
    return { outcome: "applied", orgId, state: next };
  });
}
