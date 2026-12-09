# Step 21 notes: Stockroom Inventory (capstone)

**Live MCP URL:** https://learn-mcp-step-21.alizaghaffar.workers.dev/mcp

Staging: https://learn-mcp-step-21-staging.alizaghaffar.workers.dev/mcp (own Worker, `BETTER_AUTH_SECRET` set with `--env staging`, inventory schema migrated into the `stockroom_staging` database; CI on main passes; see RELEASE.md)

## The brief

Stockroom's sales assistant is selling, and its customers (small distributors and retailers) now want **inventory and purchasing** too. Their staff should run the stockroom by asking Claude or ChatGPT: "what's running low?", "order 40 more from Karachi Paper Co.", "did the PO from last week arrive?". The right screen should appear in the chat.

Who uses it, per company:

| Role | Who | What they do |
| --- | --- | --- |
| **staff** (Better Auth `member`) | Stockroom workers | Look up stock, record stock counts and sales out, build purchase-order drafts, confirm deliveries |
| **manager** (Better Auth `owner` or `admin`) | Owner, purchasing lead | Everything staff do, plus approve or cancel purchase orders, change company settings and the plan |

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[Claude / Claude Desktop]
    G[ChatGPT]
  end
  C & G -- "Streamable HTTP /mcp + OAuth token" --> W
  subgraph W[Worker learn-mcp-step-21]
    A[Auth gate: token audience, company, current role] --> B[Billing gate: plan + units]
    B --> T[MCP tools + ui:// widgets]
    T --> WF[PurchaseOrderWorkflow]
  end
  A --- D1[(D1: sign-in, companies, roles)]
  T -- "forTenant: BEGIN, app.tenant_id, search_path=inventory" --> H[Hyperdrive] --> N[(Neon: schema inventory, RLS)]
  T --- DO[Durable Objects: PO draft, rate limit, plan + usage]
  WF --- N
  S[Stripe test mode] -- signed webhook --> W
```

### Tenants and isolation

- **Where the company comes from:** the verified token only (`org_id` claim, chosen when the user connects). Membership and role are re-read from D1 on every request, so a removed or demoted user loses access on the next call. No tool takes a company or user ID.
- **Data:** every inventory row carries `org_id`. Row-level security is forced on every table (`USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`), the company is set per transaction with `set_config(..., true)` through one helper (`forTenant`), and the Worker logs in as `stockroom_app`, which has no `BYPASSRLS`. Hyperdrive query caching is off.
- **Names:** Durable Objects are named `org:<orgId>:user:<userId>` (draft, rate limit) and `org:<orgId>:company` (plan and usage); Workflow instance IDs start with the company; log lines start with `org`.
- **Background work:** every purchase-order Workflow run carries the tenant envelope (`orgId`, `userId`, `requestId`) and re-checks the approver's **current** role in D1 right before it sends the order.
- **Proof:** a cross-tenant suite runs on every `npm test` against a real Postgres (PGlite) with two seeded sample companies: a stationery distributor (`paper` profile: Karachi Paper Co., Lahore Ink & Toner, Punjab Office Furniture) and a grocery wholesaler (`grocery` profile: Sindh Rice Mills, Clifton Cooking Oils, Hyderabad Spices). It checks every table and every tool function. The live companies are seeded the same way (`npm run db:seed -- <company id> paper|grocery`).

### Free-plan constraints (and why they don't weaken isolation)

My Cloudflare and Neon accounts are on free plans, and steps 1 to 20 already use every free Neon branch (10), Hyperdrive config (10) and D1 database (10). So instead of a new branch and D1:

- **Neon:** Stockroom Inventory lives in its **own Postgres schema, `inventory`**, in the same database the sales assistant uses (branch `step-13`, through step 14's Hyperdrive config). `forTenant` sets `search_path = inventory` for each transaction, so an inventory tool can't even name a sales table. Inventory has its own billing tables too, so a company's inventory plan is separate from its sales plan.
- **D1:** sign-in shares the step 14 auth database. That is realistic: a Stockroom customer uses one Stockroom account for both products. Tokens are still bound to this server's `/mcp` (audience check), so a step 20 token can't call step 21.

### Neon tables (schema `inventory`, 3NF)

| Table | Holds | Key points |
| --- | --- | --- |
| `company_settings` | Currency, default reorder level, the PO total above which a manager must approve | One row per company |
| `suppliers` | Name, email, lead time in days, payment terms | Unique name per company |
| `products` | SKU, name, unit, unit cost, reorder level, reorder quantity, preferred supplier | Unique SKU per company |
| `stock_movements` | Every change to stock: `receive`, `sale`, `adjust`, `count` with quantity (+/-), reason and who | Stock on hand is the SUM, never a stored number that can drift |
| `purchase_orders` | Supplier, status (`pending_approval`, `approved`, `sent`, `received`, `cancelled`), who created and approved, workflow ID | Status changes only through tools and the Workflow |
| `purchase_order_lines` | Product, quantity, unit cost | Unique product per PO |
| `po_activity` | What happened to a PO and when (created, approved, sent, reminder, received, cancelled) | The purchase-order card shows it |
| billing tables | `plans`, `company_billing`, `checkout_sessions`, `stripe_events` | As in step 20, in this schema |

### Core tools

| Tool | Who | Annotations | Screen |
| --- | --- | --- | --- |
| `list_my_companies` | all | read-only | |
| `list_company_members`, `invite_member`, `remove_member` | manager | read-only / write / destructive, confirmed by elicitation | |
| `list_stock` | all | read-only | **Stock table** (search, low-stock filter, paging) |
| `get_product` | all | read-only | |
| `list_suppliers` | all | read-only | |
| `record_stock_movement` | all | write, not destructive | |
| `open_reorder_form` | all | read-only | **Reorder form** (low-stock products, suggested quantities, supplier) |
| `add_to_po_draft`, `view_po_draft`, `clear_po_draft` | all | write / read-only | **Purchase-order card** (draft) |
| `submit_po_draft` | all | write | **Purchase-order card** |
| `list_purchase_orders`, `get_purchase_order` | all | read-only | **Purchase-order card** |
| `approve_purchase_order` | manager | write, confirmed by elicitation | |
| `cancel_purchase_order` | manager | destructive, confirmed by elicitation | |
| `confirm_delivery` | all | write | |
| `show_inventory_dashboard` | all | read-only | **KPI dashboard** (stock value, low stock, open POs, top movers; panels chosen from intent) |
| `get_company_settings`, `update_company_settings` | all / manager | read-only / write | |
| `get_my_plan`, `upgrade_plan` | all / manager | read-only / opens Stripe | My plan |

Errors are recoverable text the model can act on ("No product with SKU X. Call list_stock to see the SKUs."). Supplier and PO notes are wrapped as untrusted text (step 16), and an injection test covers them.

## Extras chosen (3) and why

### 1. Consistent per-user state: the purchase-order draft (Durable Objects, step 11)

- **Need:** staff build an order over several messages ("add 40 A4 reams", "and 10 toner", "actually make it 50"). The draft must survive between tool calls and be exactly right, and write tools need a per-user rate limit.
- **Why simpler isn't enough:** a Worker keeps nothing between requests. KV is eventually consistent (a second message can read the old draft). Putting drafts in Neon adds a half-finished order to the business tables and a transaction per edit.
- **Cost:** Durable Objects with SQLite storage are on the Workers free plan; one small object per active user, a few requests per message. Effectively $0 at this size.

### 2. Multi-step job with waiting: purchase-order approval (Workflows, step 13)

- **Need:** a PO above the company's approval limit waits for a manager. After approval the order is sent to the supplier, then the app waits days for the delivery, reminding the team daily, and stops when the delivery is confirmed.
- **Why simpler isn't enough:** a tool call can't wait for days, and a cron job would have to rebuild where each order was. A Workflow keeps each PO's place, retries each step, and waits with `step.waitForEvent` and `step.sleep` without running.
- **Cost:** Workflows are included in the Workers plan (billed as Worker requests and CPU). A PO run is a handful of steps over its life: well under a cent.
- **Fallback:** none needed for clients: the Workflow is server-side, and every state is visible through `get_purchase_order`.

### 3. Self-serve plans and billing (Stripe test mode, step 20)

- **Need:** Stockroom sells Inventory to many small companies, who sign up and upgrade on their own. No one at Stockroom should invoice them by hand.
- **Why simpler isn't enough:** a monthly invoice works for one bespoke client, not for hundreds of self-serve customers. Usage limits stop one heavy company from driving up the shared Neon and Workers costs.
- **Cost:** Stripe has no monthly fee (a per-payment fee only); the plan check is one Durable Object call per tool call.

### Extras left out

- **Reference data and prompts:** the catalog and supplier terms are live data behind tools; static resources would go stale.
- **Company SSO:** no customer has asked for it; Stockroom's customers are 2 to 30 person companies on email sign-in.
- **Enterprise tier:** no customer needs a dedicated database yet, and the free plan has no Hyperdrive config left for one.
- **Search by meaning:** the product answers from structured data (SKUs, quantities), not documents.
- **Fast, slightly stale data (KV):** settings are one small row read in the same transaction as the data; a cache would add staleness for no gain.
- **Skills:** the tools and widgets already guide the reorder review; a skill can come once customers ask for a written procedure.
- **Background bulk import (Queues):** customers start with tens to a few hundred products, entered through tools; a CSV import is the first thing to add when a bigger customer arrives.
- **Tasks:** no single operation runs long enough to need one; the long wait (PO delivery) is a Workflow the user checks with `get_purchase_order`.
- **Events:** clients still roll out Events support, and the low-stock view is already one question away.
- **Directory listing:** Stockroom will onboard its existing sales-assistant customers directly first.

## Tests

`npm test` runs three projects (about 110 tests):

| Project | What | Files |
| --- | --- | --- |
| worker | Sign-in, token audience, role re-check, tool list and annotations, billing gate and usage counter, Stripe webhook front door, PO draft object | `test/` |
| widgets | The five screens rendered to HTML, escaping of database text | `test-widgets/` |
| db | Migrations, least privilege, forced RLS, cross-tenant matrix, every tool function's isolation, stock and purchasing rules, confirmation sealing, the eval grader | `test-db/` |

Threat model and the test for each risk: [SECURITY.md](SECURITY.md). Releases and rollback: [RELEASE.md](RELEASE.md). CI: `.github/workflows/step-21-release.yml`.

## Evaluation (25 prompts)

The prompts, expected first tool, key arguments and screen are in `evals/tool-selection.json` (14 from stockroom staff, 11 from a manager). `npm run evals` runs them through the Claude API's MCP connector against a throwaway company; the manual pass is the same prompts typed into each client.

| Run | Client | Result | Notes |
| --- | --- | --- | --- |
| Automated | Claude API (MCP connector) | _not run yet_ | |
| Blind agent (dry run) | Claude Code, Opus 5.5, a separate agent that saw only the tool names, descriptions and schemas (not the expected answers or the repo) and called no tool | 25 / 25 (first-tool choice only; no screens shown, no arguments checked) | Run on 9 Dec 2026. Every prompt picked the expected tool first, including the write tools (I06 to I08, I17, I18, I22, I25). Answers: [evals/manual-agent.txt](evals/manual-agent.txt), graded with `npm run eval:manual -- agent`: [evals/results/manual-agent.md](evals/results/manual-agent.md). Not a substitute for the manual pass in claude.ai and ChatGPT below. |
| Manual | claude.ai | 25 / 25 | Details: [evals/results/manual-claude.md](evals/results/manual-claude.md) |
| Manual | ChatGPT | _not run yet_ | |

## Setup for a new client company

1. The company's owner connects Stockroom Inventory in Claude (Settings → Connectors → Add custom connector → the `/mcp` URL) or ChatGPT (custom MCP server), signs up, and creates the company. They are its manager.
2. The owner invites staff: "invite sana@example.com" gives a one-time link to send them (they join as staff, the Better Auth `member` role).
3. A manager sets the currency and approval limit: "set our approval limit to 75,000 rupees".
4. Products and suppliers: for a pilot, Stockroom loads them with the owner-only seed path; a CSV import is the first feature to add for larger customers (see Known limits).
5. Staff record an opening count per product ("I counted 37 A5 notebooks").
6. To buy Team or Business, a manager says "upgrade us to Team" and pays in Stripe Checkout (test mode here).

## Known limits and fallbacks

- **Sending to suppliers is recorded, not emailed** in this build; the activity log shows "Order emailed to the supplier".
- **No CSV import** of products or counts yet (Queues was left out); fine for tens to a few hundred SKUs.
- **One supplier per purchase order**: a mixed draft is refused with what to do.
- **Clients without elicitation** get a confirmation token on the first call of approve and cancel, and must call again with it.
- **Clients without MCP Apps** get the same data as text; every widget tool returns a text summary first.
- **Free plan:** no purchase orders (submit refuses with the upgrade path); 300 units a month.
- **Free-tier hosting:** shares the step 13 Neon branch (own schema) and the step 14 sign-in database; see "Free-plan constraints".

## Demo script (3 minutes)

1. (0:00) Claude, as a staff member of the paper company: "What's running low?" → **stock table** with low and out badges.
2. (0:30) "Help me reorder from Karachi Paper Co." → **reorder form**; adjust a quantity, add to the draft → **purchase-order card** (draft).
3. (1:00) "Submit it." → the PO is under the limit: approved and sent automatically; "show me PO-n" shows the timeline.
4. (1:30) Add five office chairs (over the 50,000 limit) and submit → waits for a manager. Switch to the manager: "approve PO-m" → the confirmation form → approved and sent.
5. (2:15) "The chairs arrived, but only 4" → `confirm_delivery` records 4 and the shortfall.
6. (2:30) ChatGPT, the grocery company: "Give me a dashboard of the stockroom" → **KPI dashboard** with only grocery data. "Do we stock A4 paper?" → no (the other company's products are invisible).

## Price

Suggested: **Team, $29 per company per month** (5,000 units, purchase orders included); Business $99 (25,000 units); Free for trying it (300 units, no purchase orders).

Reasoning: a typical 5-person distributor makes about 40 to 80 calls a working day, roughly 1,000 to 2,000 units a month, well inside Team. The running cost per company is small: Workers requests and CPU, a few Durable Object calls and Neon queries per message, and a handful of Workflow steps per purchase order, so under a dollar a month per company at this size. The fixed costs are shared across all customers: the Cloudflare Workers Paid plan ($5 a month for the account) and Neon's paid plan once the free limits are passed, plus Stripe's per-payment fee. At $29 the price is set by the value (an hour or two of a stock clerk's time saved a month, and fewer stock-outs), not the cost, and leaves room for support and onboarding. Details and the client's view: [CLIENT.md](CLIENT.md).

## Live test (2026-12-09)

Deployed to production; Neon migrated (`neondb`, schema `inventory`) and two companies seeded: adeel hussain's company (`paper`) and faiza imran's company (`grocery`). Tested signed in as the grocery company:

| Client | Prompt | Screen | Result |
| --- | --- | --- | --- |
| Claude | "What's running low in the stockroom?" | Stock table | 2 low (cooking oil 23/25, turmeric 38/40) |
| Claude | "Help me reorder from Karachi Paper Co" | Reorder form | Showed "nothing to reorder" for a supplier the company doesn't have. **Fixed:** unknown suppliers are now an error listing the company's own suppliers, and names match forgivingly ("Karachi Paper Co" finds "Karachi Paper Co."); test added, redeployed |
| Claude | "Give me a dashboard of the stockroom" | KPI dashboard | Stock value PKR 1,716,240, 2 low, PO-2 sent to Sindh Rice Mills, top sellers, value by supplier |
| ChatGPT | "What's running low in the stockroom?" | Stock table | Same 2 products |
| ChatGPT | "Help me reorder from Karachi Paper Co" | Reorder form | Same bug as above (before the fix) |
| ChatGPT | "Do we stock A4 paper?" | Stock table | **No products match**: the paper company's A4 reams are invisible to the grocery company (isolation, live) |

### Purchase order end to end (Claude, grocery company, as its manager)

| Step | What happened | Proof in the logs |
| --- | --- | --- |
| "Upgrade us to the Team plan" | URL elicitation opened Stripe Checkout (test mode); paid with Stripe's test card; the signed webhook set the plan | `stripe_event checkout.session.completed → applied, plan team, active`; `get_my_plan` shows Team |
| "Add 60 cooking oil tins OIL-CAN-16 to my purchase order" | Draft card; I pressed **Submit purchase order** in the card | `add_to_po_draft ok`, then `submit_po_draft ok` 23 s later, `workflow.create ok` |
| (Workflow) | PO-3, Clifton Cooking Oils, PKR 492,000 is above the PKR 100,000 limit: waits for a manager | status Waiting for approval |
| "Approve PO-3" | Confirmation form first, then approved; the Workflow sent it the same minute | `approve_purchase_order input_required`, then `ok`; history: created → approved → sent |
| "The delivery for PO-3 arrived but only 55 tins" | 55 received into stock, 5 short, PO closed | `confirm_delivery ok` |

Found and fixed during this run: after the card's Submit button, Claude still said "it hasn't been ordered yet" (the button acts outside the conversation). The card now tells the model what happened (`updateModelContext`).

Screenshots: `claude.png`, `claude-dashboard.png`, `claude-upgrade.png`, `claude-po-submitted.png`, `claude-po-approved.png`, `claude-po-delivery.png`, `chatgpt.png`, `chatgpt-isolation.png`.

Problems on the way: the first live calls failed with SQLSTATE 42P01 (no table) because the migration had been run against the wrong database (`enterprise`, step 7's dedicated database) after the clipboard held the wrong text. `scripts/migrate.ts` now refuses any database other than `neondb` or `stockroom_staging`, takes `--database`, and `npm run db:check` reports yes/no checks without data. Tool failures now log the Postgres SQLSTATE.

## Videos

- Project defence (milestone 6, capstone): https://youtu.be/jOYzGgIgbHI
- Demo (Claude and ChatGPT): https://youtu.be/0p7OmhB5Baw

## Reflection

**Learned:** I understood that a tool's answer must say clearly what happened, otherwise Claude guesses.
**Hard:** The migration went into the wrong database (enterprise) and gave a 42P01 error. A wrong supplier name gave "nothing to reorder". After Submit, Claude did not know the order had been placed. I made the card tell Claude what happened through updateModelContext, added resolveSupplier for supplier names, and added a database allow-list and db:check.
**Next on my own:** I will read about migrations in the PostgreSQL docs.
