/**
 * Public pages, no sign-in, no JavaScript. The usage-limit message links /pricing so
 * the upgrade path opens OUTSIDE the chat, and a directory reviewer needs /privacy and /terms.
 * Stripe Checkout returns the buyer to /billing/success or /billing/cancel. These pages never
 * change a plan: only the signed webhook does.
 */
import { PLANS } from "./billing";

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "public, max-age=300",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

function page(title: string, body: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Stockroom Inventory</title>
<style>
body{font:16px/1.55 system-ui,sans-serif;background:#f6f7f9;color:#1d2330;margin:0;padding:32px 16px}
main{max-width:760px;margin:0 auto;background:#fff;border:1px solid #dde1e8;border-radius:12px;padding:28px 32px}
h1{font-size:24px;margin:0 0 8px} h2{font-size:18px;margin:24px 0 8px} p,li{color:#3b4352}
table{border-collapse:collapse;width:100%;margin:12px 0} th,td{border-bottom:1px solid #e5e8ee;padding:8px;text-align:left}
.note{background:#fff8e1;border-radius:8px;padding:10px 12px;font-size:14px}
</style></head><body><main>${body}</main></body></html>`,
    { headers: HEADERS },
  );
}

export function pricingPage(): Response {
  const rows = Object.values(PLANS)
    .map(
      (p) =>
        `<tr><td><strong>${p.name}</strong></td><td>${p.priceUsd === 0 ? "Free" : `$${p.priceUsd} / month`}</td><td>${p.monthlyUnits.toLocaleString("en-US")}</td><td>${p.backgroundJobs ? "Yes" : "No"}</td></tr>`,
    )
    .join("");
  return page(
    "Plans",
    `<h1>Stockroom Inventory plans</h1>
<p>Plans are per company. Every member's tool calls count towards the company's monthly units, which reset on the 1st (UTC).</p>
<table><thead><tr><th>Plan</th><th>Price</th><th>Units per month</th><th>Purchase orders (approval, sending, delivery reminders)</th></tr></thead><tbody>${rows}</tbody></table>
<h2>What a unit is</h2>
<ul><li>Most tool calls (looking up stock, recording a count, editing a draft): 1 unit.</li>
<li>The inventory dashboard: 2 units (3 with more than three panels).</li>
<li>Submitting a purchase order: 5 units. That covers its approval, sending and daily delivery reminders.</li>
<li>Free: checking your plan, upgrading, and listing your companies.</li></ul>
<h2>How to upgrade</h2>
<p>A company owner or admin asks the assistant to "upgrade our Stockroom Inventory plan". The assistant opens Stripe's own payment page in your browser; card details never pass through the chat. The new plan starts as soon as Stripe confirms the payment.</p>
<p class="note">This is a bootcamp project running in <strong>Stripe test mode</strong>: no real payments are taken. Use Stripe's test card 4242 4242 4242 4242.</p>`,
  );
}

const PAGES: Record<string, [string, string]> = {
  "/billing/success": [
    "Payment received",
    `<h1>Thank you</h1><p>Stripe is confirming your payment. Your company's new plan starts within a minute. Go back to the chat and ask "what plan are we on?" to check.</p>`,
  ],
  "/billing/cancel": ["Checkout cancelled", `<h1>No change</h1><p>You left the checkout. Nothing was charged and your plan is unchanged. You can close this tab.</p>`],
  "/privacy": [
    "Privacy policy",
    `<h1>Privacy policy (draft)</h1>
<p><strong>Who we are.</strong> Stockroom Inventory, an MCP server built as a bootcamp project. Contact: the owner of this deployment (see the repository).</p>
<h2>What we store</h2>
<ul><li>Your account: name, email, a hashed password, and the companies you belong to (Cloudflare D1).</li>
<li>Your company's business data that you or your colleagues enter: products, suppliers, stock movements and purchase orders (Neon Postgres, isolated per company by row-level security).</li>
<li>Billing: your company's plan, Stripe customer and subscription ids, and usage counts. Card details are handled by Stripe and never reach this server.</li>
<li>Logs: tool name, company id, user id, timing and outcome. Never stock rows, notes or prompts.</li></ul>
<h2>What we don't do</h2>
<ul><li>We don't sell or share your data, and we don't use it to train models.</li>
<li>One company's data is never shown to another company.</li>
<li>The AI assistant (Claude or ChatGPT) receives only the tool results you ask for; its own privacy policy covers your chat.</li></ul>
<h2>Keeping and deleting</h2>
<p>Data stays until a company admin deletes it or asks us to delete the company. Logs are kept for 7 days.</p>`,
  ],
  "/terms": [
    "Terms of service",
    `<h1>Terms of service (draft)</h1>
<ul><li>The service is provided as is, as a learning project, in Stripe test mode. No real payment is taken.</li>
<li>Plans renew monthly until cancelled. Cancelling ends paid features at the end of the period Stripe reports; open purchase orders are then not sent at their next check.</li>
<li>Usage limits are per company and reset monthly. A call over the limit is refused, never charged.</li>
<li>You are responsible for the data your company enters and for who you invite.</li>
<li>Don't use the service to break the law, attack it, or reach another company's data.</li></ul>`,
  ],
};

export function billingPage(pathname: string): Response {
  const p = PAGES[pathname];
  return p ? page(p[0], p[1]) : new Response("Not found", { status: 404 });
}
