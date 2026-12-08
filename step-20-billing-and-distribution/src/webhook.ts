/**
 * Step 20: POST /stripe/webhook, where Stripe tells the server a payment or subscription changed.
 *
 * Order of checks: the signature over the RAW body first (nothing is parsed or trusted before
 * it passes), then the company from the server-signed reference CONFIRMED by that company's own
 * rows (src/billing.ts), then once-only and
 * newest-wins in Neon, and finally the company's Durable Object copy of the plan.
 * Stripe retries anything that isn't a 2xx, so a database failure answers 500 on purpose.
 */
import { env } from "cloudflare:workers";
import { type PlanId, type StripeEvent, applyStripeEvent, verifyStripeSignature } from "./billing";
import { withBillingDb } from "./plan-gate";
import { companyStateFor } from "./user-state";

/** Stripe events are small; anything far bigger isn't one. */
const MAX_BODY = 256 * 1024;

/** Price ids are configuration (wrangler vars), not secrets: they map a subscription to our plan. */
export function planForPrice(priceId: string): PlanId | null {
  const v = env as unknown as { STRIPE_PRICE_TEAM?: string; STRIPE_PRICE_BUSINESS?: string };
  if (priceId && priceId === v.STRIPE_PRICE_TEAM) return "team";
  if (priceId && priceId === v.STRIPE_PRICE_BUSINESS) return "business";
  return null;
}

export async function handleStripeWebhook(request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const secret = (env as unknown as { STRIPE_WEBHOOK_SECRET?: string }).STRIPE_WEBHOOK_SECRET ?? "";
  if (!secret) return new Response("Billing is not set up", { status: 503 });

  const raw = await request.text();
  if (raw.length > MAX_BODY) return new Response("Too large", { status: 413 });
  if (!(await verifyStripeSignature(raw, request.headers.get("stripe-signature"), secret, Date.now()))) {
    console.log(JSON.stringify({ audit: "stripe_signature_refused" }));
    return new Response("Bad signature", { status: 400 });
  }

  let event: StripeEvent;
  try {
    event = JSON.parse(raw) as StripeEvent;
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  if (typeof event?.id !== "string" || typeof event.type !== "string" || typeof event.created !== "number" || !/^evt_[A-Za-z0-9]{1,100}$/.test(event.id)) {
    return new Response("Not a Stripe event", { status: 400 });
  }
  if (event.livemode === true) return new Response("Live mode is not accepted by this server", { status: 400 });

  try {
    const r = await withBillingDb((db) => applyStripeEvent(db, event, { planForPrice, refSecret: env.BETTER_AUTH_SECRET }));
    // Neon has the record; now the copy the per-call check reads. setPlan keeps the newer one.
    if (r.outcome === "applied") await companyStateFor(env.USER_STATE, r.orgId).setPlan(r.state);
    console.log(JSON.stringify({ audit: "stripe_event", org: r.orgId, event: event.id, type: event.type, outcome: r.outcome, ...(r.outcome === "applied" ? { plan: r.state.plan, status: r.state.status } : {}) }));
    return Response.json({ received: true, outcome: r.outcome });
  } catch (err) {
    console.error(JSON.stringify({ event: "stripe_event_failed", id: event.id, error: (err as Error)?.name }));
    return new Response("Try again", { status: 500 });
  }
}

