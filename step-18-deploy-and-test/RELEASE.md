# Release checklist (step 18)

## Environments

| | dev | staging | production |
| --- | --- | --- | --- |
| How | `npm run dev` | `npm run deploy:staging` (CI on main) | `npm run deploy:production` (CI, after approval) |
| Worker | local | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Sign-in (D1) | local | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-14-auth` (shared with steps 14 to 17) |
| Business data (Neon, step-13 branch) | `.dev.vars` | database `stockroom_staging` | databases `neondb` and `enterprise` |
| KV, queues, Workflow, Durable Objects | local | `*-step-18-staging` | `*-step-18` |
| `BETTER_AUTH_SECRET` | `.dev.vars` | `wrangler secret put … --env staging` | `wrangler secret put …` (different value) |

Nothing is shared between staging and production: a staging account, company, token, draft, setting, queue message or report never reaches production (`npm run test:staging` checks the token part live).

## Before a release

1. **Version and changelog.** Add an entry to `CHANGELOG.md` (what changed, for whom, any migration). Tag the commit `step-18-vX.Y.Z` after it reaches production.
2. **Database first.** If the release adds a Neon migration, it must be *additive* (new tables or columns, never drop or rename in the same release), so the old code keeps working on the new schema and a rollback needs no database change. Run it on staging (`npm run db:create-staging` re-applies pending migrations), then on production (`npm run db:migrate-all`), with the owner connection string pasted into that terminal only.
3. **Push to main.** CI runs the tests (with the cross-tenant suite), deploys staging, then runs the live isolation check and the eval gate (90%, when the API key secret is set).
4. **Approve.** In GitHub → Actions → the run → **Review deployments** → production → Approve. Only after both staging checks are green.

## Gradual rollout

For a risky change, deploy to production as a new **version** without sending all traffic to it:

```
npx wrangler versions upload
npx wrangler versions deploy <new-version-id>@10% <current-version-id>@90%
```

Watch for 15 minutes (below), then move to 50% and 100%. A user's requests can hit either version during the rollout, which is safe here because the server is stateless and the database changes are additive.

## After a release: what to watch (Workers & Pages → learn-mcp-step-18 → Observability)

| Watch | Query | Act if |
| --- | --- | --- |
| Tool errors | `audit = "tool_call"` and `outcome = "error"`, grouped by `error_type` | more than before the release, or any new `error_type` |
| Database | `span = "db.tx"` and `ok = false` | any rise: check Neon and Hyperdrive |
| Refused confirmations | `audit = "confirmation_refused"` by `reason` | any `other_company` |
| Speed | Traces, and the average of `ms` per tool | clearly slower than the last release |
| Sign-in | 4xx/5xx on `/api/auth/*`, 401 rate on `/mcp` | a jump in 401s right after the release (keys, secret, audience) |
| Queues and Workflows | DLQ `order-imports-dlq-step-18`, the `sales-report-step-18` instances | messages in the DLQ, stuck instances |

## Rollback

The code goes back; the data stays (migrations are additive, so the previous version still works).

```
npx wrangler deployments list            # find the last good version
npx wrangler rollback <version-id> -m "why"
```

Choose the target by what it **contains**, not by position. Changing a secret also makes a new version, so an older version may be missing a secret (it is from before `BETTER_AUTH_SECRET` was set, for example) and would break sign-in.

Or in the dashboard: Workers & Pages → learn-mcp-step-18 → Deployments → the good version → **Rollback**. Then fix forward on main; the next release goes through staging and approval as usual. A rollback does not undo secrets or bindings changed in the dashboard: change those back by hand.
