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

## CI/CD status

The tests run on GitHub for every push. The deploy half of the pipeline is written and ready, but it needs a Cloudflare API token in the repository secrets (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`) and a required reviewer on the `production` environment. I haven't added those yet. Until I do, a small `secrets-check` job makes the deploy jobs **skip** instead of fail, and I deploy by hand with `npm run deploy:staging`, `npm run test:staging` and then `npm run deploy:production` (the same order the pipeline uses). Adding the two secrets and the reviewer switches automatic deploys on with no code change.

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

### Practice rollback (8 Dec 2026)

1. Production had version `8ad27a08` (the first deploy), then `5df4d1c7`. Setting `BETTER_AUTH_SECRET` made that second version: **a secret change is a new version**. Then I redeployed the same code as `17946f1e`.
2. `npx wrangler deployments list` showed all three. The obvious target, the previous *deploy* `8ad27a08`, was the wrong one: it is from **before the secret existed**, so rolling back to it would have broken sign-in.
3. `npx wrangler rollback 5df4d1c7… -m "practice rollback (step 18)"` moved 100% of traffic in seconds.
4. Checked: `POST /mcp` with no token gives 401, and the OAuth metadata gives 200. Production stays on `5df4d1c7` (the same code as `17946f1e`).

Lesson, now in RELEASE.md: pick the rollback target by **what it contains** (code *and* secrets and bindings), not by "the one before".

### Cross-client test

8 Dec 2026, connector **Stockroom 18** on production. The prompt was "How did sales go each month this year? Show me a chart." Both clients called `get_sales_summary` and showed the sales chart widget: [claude.png](claude.png), [chatgpt.png](chatgpt.png).

The account I connected with belongs to a **new company with no orders**, so both screens show "No sales, PKR 0", and the By month and By product switch still works. Isolation holds in production: a new company sees nothing from the other companies on the same shared tables. In Claude, the model then looked in my *other* connectors (Stockroom 17) to find sales. That is the client using several connectors at once, not a leak in this server: each connector only answers for the company it was signed in with.

## Defence video (milestone 5, steps 16–18)

https://youtu.be/EMTBJhkvVx8

## What I would do differently next time

_To fill in._

## Reflection

**Learned:** Rollback should be practised before it is needed, and the "obvious" target is not always the right one.
**Hard:** The obvious rollback target turned out to be wrong, because it was from before the secret existed. A real bug in the sign-up helper was also caught along the way.
**Next on my own:** I will read about versions and rollback in the Wrangler docs.
