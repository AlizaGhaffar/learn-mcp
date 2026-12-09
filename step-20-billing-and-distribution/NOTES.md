# Step 20: Billing and Distribution — Notes

**Live MCP URL:** https://learn-mcp-step-20.alizaghaffar.workers.dev/mcp (deployed 2026-12-09, version 7e8c711e)

## What I built

The step 19 server plus **plans, usage limits and Stripe test-mode billing**, and the directory submission materials (`DISTRIBUTION.md`).

### The plans

| Plan | Price | Units a month | Reports and bulk imports |
| --- | --- | --- | --- |
| Free | $0 | 300 | No |
| Team | $29 | 5,000 | Yes |
| Business | $99 | 25,000 | Yes |

Most calls cost 1 unit, a dashboard 2, a year-long report 120 (10 per month of data), an import 1 per 10 rows. Checking the plan, upgrading and checking or cancelling a job already started are free. Why these numbers: Free fits inside Cloudflare's and Neon's free tiers with room for several companies; Team's $29 pays for Workers Paid ($5), a Neon Launch share and Workers AI at a full 5,000 units; Business is for heavy report users.

### Where each part lives (book 17.9 and 20.15: the check of who has paid stays on the server)

- **The record:** Neon (`db/migrations/0014_billing.sql`): `plans`, `company_billing`, `checkout_sessions`, `stripe_events`, all but `plans` with forced row-level security. Billing rows live in the **shared** database for every company.
- **The check on every call:** `src/plan-gate.ts`, run in `src/index.ts` before the MCP SDK and the Tasks extension see a `tools/call`. It reads the plan and counts usage in the **company's Durable Object** (`org:<orgId>:company`, from the verified token). The object handles one call at a time, so twenty calls at once can't pass the limit.
- **Over the limit:** a recoverable error (`isError`) that says how much was used, when it resets, what to do (admins: `upgrade_plan`; members: ask an admin) and links `/pricing`, a public page that opens outside the chat. Nothing runs.
- **Upgrading:** `upgrade_plan` (owners and admins only) creates a Stripe Checkout session on the server, records it against the company in Neon, then returns `input_required` with a **URL-mode elicitation** that opens Stripe's page. Clients without URL elicitation get the link instead. The retry after the browser step checks the sealed `requestState` (step 16's helper) and changes nothing: only the webhook changes a plan.
- **The webhook** (`POST /stripe/webhook`, `src/webhook.ts`, `src/billing.ts`):
  1. Stripe's signature over the raw body, within 5 minutes; live-mode events refused.
  2. A **candidate** company from a reference the server signed when it created the session (`<orgId>_<hmac>`, on the session and the subscription). Plain metadata is never read.
  3. In one transaction for that company: the session must be one we recorded for it (the plan comes from our record), or the subscription the one its billing row holds. A valid reference for company B on A's session changes nothing, because B has no such row.
  4. Each event id stored once; an event older than the last one applied is recorded and ignored.
  5. Neon updated, then the company's Durable Object copy (which also keeps only the newer copy).
- **Design change during the step:** my first version used a `SECURITY DEFINER` lookup function so the webhook could find the company. Step 6's RLS test (`no SECURITY DEFINER functions`, book lesson 19.10) failed it, rightly: such a function runs around row-level security. The signed reference plus the RLS check needs no such function.
- **Costly actions:** `start_sales_report` asks first (form elicitation or confirmation token) with the share of the plan it uses ("120 of 5,000 monthly units (2.4%)"). The first call only checks it would fit; the confirmed call is the one counted.
- **Cancellation stops queued work:** the report Workflow checks the plan before reading and again before publishing; the import consumer checks it before every batch. A cancelled company is on Free, which has no background jobs, so the next check stops the work and records why.
- **`get_my_plan`** and its screen `ui://stockroom/my-plan.html`: plan, usage meter, reset date, whether reports are included. No checkout in the screen; "See plans" opens `/pricing` through `app.openLink`.

### A bug found and fixed on the way

The queue consumer compared queue names with strings hard-coded for step 17 (`events-step-17`, `order-imports-dlq-step-17`). Steps 18 and 19 renamed their queues, so **event messages went to the import consumer** (and were dropped as "not an import message"), and dead-lettered imports were retried as normal ones. The tests passed because they used the old names too. Now the names are matched by prefix, here and in step 19.

## Tenant isolation

- Plans and usage are per company: the Durable Object is named from the verified company, and a test fills one company to its limit and checks that another is untouched.
- No tool takes a company or user id (`test/auth.test.ts`); `upgrade_plan` takes only the plan.
- Row-level security on every billing table: company B can't read A's billing, sessions or Stripe events, or write a plan for A (`tests/billing/billing.db.test.ts`).
- The webhook can't be steered to another company by a reference or metadata (tests above).

## Verified (9 Dec 2026, local)

- `npm run typecheck` passes. `npm test` **394/394**: the 355 from step 19 plus 39 new: 20 in the Workers runtime (limits, 20 parallel calls, per-company usage, Free can't start background work, a cancelled plan is Free, the confirmation with the plan share, a non-admin upgrade refused, the webhook's signature checks, public pages), 15 on Postgres (the webhook rules, RLS, a cancellation stopping a queued import, costs, signatures, the Checkout request) and 4 for the screen.

## Shared resources (free plan)

Like steps 14 to 19: the `step-13` Neon branch (all 10 branches used, so no `step-20` branch), step 14's Hyperdrive configs and sign-in database. Own KV `SETTINGS-step-20`, queues `*-step-20` and Workflow `sales-report-step-20`. One new migration: `0014_billing`.

## Live test

Tested in claude.ai on 2026-12-09 with the custom connector **Stockroom 20**, signed in as the admin of a test company. Stripe was in test mode, with the Team and Business prices set in `wrangler.jsonc`. All three secrets (`BETTER_AUTH_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`) were set with `wrangler secret put` and checked with `wrangler secret list`. Migration `0014_billing.sql` was run on the Neon branch first.

1. **Free plan** (`claude-1-plan-free.png`). "What plan are we on?" called `get_my_plan`. The widget showed Free, 0 of 300 units, and "Reports and bulk imports: not on this plan".
2. **Hitting a limit** (`claude-2-limit.png`). Asking for the 2025 year-end report called `start_sales_report`. The plan gate refused it before any work started, because background jobs are not on Free, and the answer pointed to `upgrade_plan`.
3. **Upgrade through URL elicitation** (`claude-3-upgrade-url.png`). "Upgrade to Team" called `upgrade_plan`. Claude showed "Stockroom 20 wants to open a URL" with the `checkout.stripe.com` test-mode link. The Stripe page opened in a new tab, and I paid there with a Stripe test card.
4. **Webhook updated the plan** (`claude-4-plan-team.png`, also saved as `claude.png` for the checklist). After paying I asked "What plan are we on now?". `get_my_plan` now shows **Team, $29/month, 0 of 5,000 units, reports and bulk imports included**, and Claude offered to start the report. The `checkout.session.completed` and subscription events reached `/stripe/webhook`. The server verified the signature and the signed company reference, then confirmed the company under row-level security before setting the plan.

**What I learned from the test.** The first URL prompt timed out while I was on the Stripe page, so that tool call showed "Failed". The payment still went through, because the plan changes only when the signed webhook arrives, never when the chat returns. That is the reason the upgrade is driven by the webhook and not by the tool result.

**ChatGPT** (same day, the same server added as a custom MCP server in ChatGPT Plugins, same company):

1. **Plan and usage** (`chatgpt.png`). "What plan are we on, and how much have we used this month?" opened the **My plan and usage** widget. It showed Team, $29/month, 0 of 5,000 units, resets on 2027-01-01, so ChatGPT read the plan that the Stripe webhook set during the Claude test.
2. **Upgrade link** (`chatgpt-2.png`). "Upgrade us to the Business plan." called `upgrade_plan`. ChatGPT showed "Checkout created" with a "Proceed to secure checkout" button for the Stripe test-mode page, and said the plan changes only after Stripe confirms payment. I did not pay, so the company stays on Team.
3. **Confirmation before spending** (`chatgpt-3.png`). "Start the 2025 year-end sales report." made the server ask for confirmation first, showing the cost: **120 units, 2.4% of the 5,000-unit limit**. It started nothing until I answered.

## Reflection

**Learned:** The plan changes after payment through the webhook, not when the user comes back from the Stripe page.
**Hard:** My first design used SECURITY DEFINER, and step 6's test failed it. A wrong queue name sent events to the wrong consumer. The Stripe page timed out, but the payment still went through via the webhook.
**Next on my own:** I will read about webhooks and test mode in the Stripe docs.
