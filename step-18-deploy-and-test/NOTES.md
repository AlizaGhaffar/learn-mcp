# Step 18: Deploy and Test — Notes

**Live MCP URL (production):** https://learn-mcp-step-18.alizaghaffar.workers.dev/mcp
**Staging:** https://learn-mcp-step-18-staging.alizaghaffar.workers.dev/mcp

## What I built

The step 17 server, released through **staging and production** environments with a CI/CD pipeline that tests before it deploys.

- **Environments** (`wrangler.jsonc`, `env.staging`): dev (local), staging and production. Wrangler doesn't inherit bindings into an environment, so staging lists every binding again with its own resources. The table is in [RELEASE.md](RELEASE.md).
- **Deploy scripts:** `npm run deploy:staging`, `npm run deploy:production`. Plain `npm run deploy` refuses, so nobody deploys to the wrong place by habit.
- **CI/CD** (`.github/workflows/step-18-release.yml`): tests (type-check, cross-tenant suite, all tests, retrieval set) on every push. On main: deploy staging, then **two gates** against the live staging Worker: `npm run test:staging` (two throwaway companies: drafts, settings and orders stay apart, no token gets in, and a staging token is refused by production) and the step 17 **eval gate** (`npm run evals -- --min-pass 0.9`, run only when the `ANTHROPIC_API_KEY` secret exists, because it costs a little). Production deploys only after both pass **and** I approve in GitHub (a required reviewer on the `production` environment), then a smoke check.
- **Release checklist** with versioning, the changelog, gradual rollout (`wrangler versions deploy …@10%`), what to watch in logs and traces, and rollback: [RELEASE.md](RELEASE.md), [CHANGELOG.md](CHANGELOG.md).
- **Cross-client test plan** for every tool and widget in claude.ai, Claude Desktop and ChatGPT: [TEST-PLAN.md](TEST-PLAN.md).

## Free-plan choices

- **No custom domain:** that needs a domain bought on the account. The `workers.dev` URLs are used, and RELEASE.md says what to add for one.
- **Staging gets its own Neon *database*** (`stockroom_staging` on the step-13 branch), not a branch: all 10 free branches are in use. It has its own tables and rows, so no tenant data is shared; only the server (and the `stockroom_app` role) is.
- **Making room:** D1 and Hyperdrive were at the free limit of 10, so I deleted step 4's sign-in database (`learn-mcp-step-04-auth`) and step 10's enterprise Hyperdrive config, with the owner's approval. Step 4's live server can no longer sign anyone in, and step 10's enterprise route is gone; their code and tags are unchanged.
- **Production** shares step 14's sign-in database and Hyperdrive configs with steps 14 to 17, as those steps do. Its tokens only work on its own `/mcp`.

## Verified (8 Dec 2026)

- Locally: `npm run typecheck` passes, `npm test` **335/335**.
- Deployed: staging version `eac4fd84`, production version `8ad27a08`, each with its own `BETTER_AUTH_SECRET`.
- `npm run test:staging` against the live staging Worker: **10/10 checks pass**. No token gets a 401; two throwaway companies sign up; A's draft (Durable Object) and settings (Neon and KV) are invisible to B; B's new company sees 0 orders; and **a staging token is refused by production** (401).
- The first run found a real bug in the shared sign-up helper (step 17's `npm run evals` had it too, but was never run live). Better Auth answers a `fetch()` to `/oauth2/authorize` with JSON `{redirect, url}`, not a 302, so the script posted the sign-up form to the wrong page. Fixed in `scripts/live-client.ts`, which accepts both now.
- Rotating the `stockroom_app` password for the staging Hyperdrive config also updated steps 13 and 14's configs in the same command. A step 14 to 17 server still read today's orders from Neon afterwards.

## Live test

_To fill after deploying: cross-client test plan results, CI run, a practice rollback._

## Defence video (milestone 5, steps 16–18)

_To record._

## What I would do differently next time

_To fill in._
