# Release checklist: Stockroom Inventory

## Environments

| | dev | staging | production |
| --- | --- | --- | --- |
| How | `npm run dev` | `npm run deploy:staging` (CI on main) | `npm run deploy` (CI, after approval) |
| Worker | local | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| Sign-in (D1) | local | `learn-mcp-step-18-staging-auth` (shared with step 18's staging) | `learn-mcp-step-14-auth` (shared: one Stockroom account for both products) |
| Business data (Neon, branch step-13) | `.dev.vars` | database `stockroom_staging`, schema `inventory` | database `neondb`, schema `inventory` |
| Workflow, Durable Objects | local | `purchase-orders-step-21-staging`, own objects | `purchase-orders-step-21`, own objects |
| Secrets | `.dev.vars` | `wrangler secret put … --env staging` | `wrangler secret put …` (different values) |

## Before a release

1. **Database first.** A new migration must be additive (new tables or columns, never drop or rename in the same release), so the previous code still runs on the new schema and a rollback needs no database change. Run `npm run db:migrate` with the owner connection string for `stockroom_staging`, then for `neondb`, pasted into that terminal only.
2. **Push to main.** CI type-checks, runs every test (including the cross-tenant matrix), deploys staging and runs the 25 evals with a 90% gate (when the API key secret is set).
3. **Approve.** GitHub → Actions → the run → **Review deployments** → production → Approve.
4. **Smoke check.** CI checks that `POST /mcp` without a token returns 401. Then one real call in Claude: "what's running low?".

## After a release: what to watch (Workers & Pages → learn-mcp-step-21 → Observability)

| Watch | Query | Act if |
| --- | --- | --- |
| Tool errors | `audit = "tool_call"` and `outcome = "error"` | more than before, or a new error type |
| Database | `span = "db.tx"` and `ok = false` | any rise: check Neon and Hyperdrive |
| Purchase orders | Workflows → `purchase-orders-step-21` | errored or stuck instances; `workflow_start_failed` log lines |
| Refused confirmations | `audit = "confirmation_refused"` by reason | any `other_company` |
| Billing | `/stripe/webhook` 4xx | a run of 400s (wrong webhook secret) |

## Rollback

The code goes back; the data stays.

```
npx wrangler deployments list
npx wrangler rollback <version-id> -m "why"
```

Choose the version by what it contains (an older version may be from before a secret was set). Running Workflow instances keep running on the class they started with; if a release changed `PurchaseOrderWorkflow`, check its instances after a rollback. Then fix forward on main through staging and approval.
