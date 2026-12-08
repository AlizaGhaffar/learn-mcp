/**
 * Step 20: the one Stripe API call this server makes: create a Checkout session.
 *
 * Plain fetch to Stripe's REST API (form-encoded), so there is no SDK to pin and the Worker
 * stays small. Test mode only: the key must start with sk_test_ (or rk_test_), and anything
 * else is refused before a request is sent.
 *
 * No Cloudflare imports: the Node tests run this file directly with a fake fetch.
 */
import { type PlanId, REF_FIELD } from "./billing";

export interface CheckoutRequest {
  priceId: string;
  /** The company reference the server signed (billing.companyRef), never a bare company id. */
  ref: string;
  plan: Exclude<PlanId, "free">;
  successUrl: string;
  cancelUrl: string;
  /** Idempotency key: the same request retried never makes a second session. */
  idempotencyKey: string;
}

export interface CheckoutSession {
  id: string;
  url: string;
}

export const isTestKey = (key: string | undefined): key is string => typeof key === "string" && /^(sk|rk)_test_[A-Za-z0-9]+$/.test(key);

export async function createCheckoutSession(key: string | undefined, req: CheckoutRequest, fetchFn: typeof fetch = fetch): Promise<CheckoutSession> {
  if (!isTestKey(key)) throw new Error("Stripe is not set up for test mode (STRIPE_SECRET_KEY must be a sk_test_ key)");
  const form = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": req.priceId,
    "line_items[0][quantity]": "1",
    success_url: req.successUrl,
    cancel_url: req.cancelUrl,
    // The SIGNED company reference, on the session and on the subscription it creates, so
    // every later event can name a candidate company. The webhook still confirms it against
    // the company's own rows before changing anything.
    client_reference_id: req.ref,
    [`subscription_data[metadata][${REF_FIELD}]`]: req.ref,
    "metadata[plan]": req.plan, // for people reading the Stripe dashboard; the webhook never reads it
  });
  const res = await fetchFn("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/x-www-form-urlencoded",
      "idempotency-key": req.idempotencyKey,
    },
    body: form.toString(),
  });
  // Never put Stripe's error body in a tool result or a log: log the status only.
  if (!res.ok) throw new Error(`Stripe answered ${res.status}`);
  const body = (await res.json()) as { id?: unknown; url?: unknown };
  if (typeof body.id !== "string" || !/^cs_test_/.test(body.id) || typeof body.url !== "string" || !body.url.startsWith("https://checkout.stripe.com/")) {
    throw new Error("Stripe returned an unexpected Checkout session");
  }
  return { id: body.id, url: body.url };
}
