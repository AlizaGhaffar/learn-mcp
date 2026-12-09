# Step 07: Multi-Tenant MCP Servers and Databases — Notes

**Live MCP URL:** https://learn-mcp-step-07.alizaghaffar.workers.dev/mcp

The decision record, with the comparison of the three isolation models, the choice, everywhere the server touches company data and the cross-tenant results, is **[TENANCY.md](TENANCY.md)**.

## What I built

| Piece | File |
| --- | --- |
| **Tenant context** `{ orgId, userId, role, requestId }` once per request; membership and role re-read from D1 on every call | `src/tenant.ts` |
| **Tenant-scoped names** for every later step: `tenantKey()` (KV), `tenantObjectName()` (Durable Objects), `TenantEnvelope` (queues, Workflows, tasks, events). Parts can't contain `:`, so a key can't forge another company's | `src/tenant-keys.ts` |
| **Tenant router**: shared tier → `HYPERDRIVE` (database `neondb`), enterprise tier → `HYPERDRIVE_ENTERPRISE` (database `enterprise`). Tier read once per request from `tenants` (RLS, read-only for the app) | `src/router.ts` |
| **Migration 0008**: `tenants` (owner-written, CHECK tier ↔ binding) and `company_settings` (RLS), both forced RLS | `db/migrations/` |
| **Migrations across every tenant database** (`npm run db:migrate-all`), **tier changes** (`npm run tenant:set-tier`) and seeding into a chosen database | `scripts/migrate.ts` |
| **One connector password, one Hyperdrive per database**, caching off | `scripts/setup-connector.mjs` |
| **Settings** in the company's database, cached in KV under `org:<orgId>:settings`, cleared on update | `src/settings.ts` |
| **Members**: `list_my_companies`, `invite_member` (a one-time link), `remove_member`, plus the `/invite/<id>` page | `src/members.ts`, `src/pages.ts` |
| **Cross-tenant suite**: 12 data tests (two PGlite databases as shared and enterprise) and 12 sign-in tests (real OAuth flow, D1) | `tests/tenancy/` |

New tools: `list_my_companies`, `get_company_settings`, `update_company_settings` (admin), `invite_member` (admin), `remove_member` (admin, destructive). All step 06 tools are unchanged and don't know which tier they use.

## Key decisions

- **Pool + silo, no bridge:** see TENANCY.md.
- **Tier resolved lazily:** the router reads `tenants` on the first data access, so `list_my_companies`, `list_company_members` and admin checks never touch Neon. Once read, it's cached for the request.
- **A company can't change its own tier:** the app has `SELECT` only on `tenants`, the row must match a fixed tier → binding pair (CHECK), and the router checks the pair again.
- **Invitations without email verification:** the invite link's long random id is the proof, and the admin sends it themselves. Better Auth also checks pending, not expired, and the **exact** email, and the link works only once (all tested). Before production, email verification should be turned on (step 04 gap).
- **Switching company = reconnecting:** a token speaks for one company for its whole life. `list_my_companies` only tells the user to reconnect, and `/select-company` refuses a company you don't belong to.
- **Same "not found" for missing and other-company people** (`remove_member`), so errors never confirm another company's data exists.

## How to run

```powershell
cd step-07-multi-tenancy
npm install
npm test    # 110 tests: worker 37 + db 73, including tests/tenancy (24)
```

## Verified (1 Dec 2026)

- `tsc` passes. `npm test` **110/110**. All step 06 tests still pass (86), plus 24 cross-tenant tests (TENANCY.md has the table of attempts and results).
- The scripts refuse an empty paste and malformed arguments without changing anything.

## Deployed and tested (1 Dec 2026)

- Neon branch `step-07` (from `step-06`) with a second database **`enterprise`**; `npm run db:migrate-all` ran 0001–0008 on **both**; `db:setup-connector` set one connector password and made two Hyperdrives, `learn-mcp-step-07` → `neondb` and `learn-mcp-step-07-enterprise` → `enterprise` (both `stockroom_app`, caching disabled). Own D1 and KV `SETTINGS-step-07`, my `BETTER_AUTH_SECRET`, deployed.
- **First run of setup failed** because the `enterprise` database hadn't been created on the `step-07` branch yet. A re-run would have changed the password and broken the first Hyperdrive, so the script now **updates** an existing config instead of creating it again (safe to run twice).
- **Live check (new company):** 12 tools; settings default PKR / July / 0, tier shared → update to USD / 25,000 → read back `source: database` (cache cleared) → again `source: cache`; invite link created.
- **Two real accounts** (my test): *Nazia Ghaffar's company* seeded on the shared database; *arisha ghaffar's company* set to **enterprise** (`tenant:set-tier`) and seeded into its **own** `enterprise` database.
  - `chatgpt.png`: Nazia in **ChatGPT**, `get_company_settings` → "Database tier: **Shared database**".
  - `claude.png`: arisha in **Claude**, → "Data tier: **Enterprise database**". Which database each company reached is shown by the tier the router resolved, and the two Hyperdrive configs' metrics show their own queries.
  - `claude-2.png`: arisha sees **her own** SO-0180 (from the enterprise database).
  - `chatgpt-2.png`: Nazia asks for "order SO-0180 **of arisha's company**" → refused: the connection is linked to Nazia's company only; reconnect to work elsewhere.
  - Both companies have an SO-0180 because both got the demo data: order refs are unique **per company**, and each company only ever sees its own.

### The deploy steps I followed

1. Neon: branch `step-07` from `step-06` (never auto-delete), and in it a new **database `enterprise`** (owner `neondb_owner`).
2. Me, with the step-07 **owner** string: `npm run db:migrate-all` (0001–0008 on both databases) and `npm run db:setup-connector -- learn-mcp-step-07=neondb learn-mcp-step-07-enterprise=enterprise`.
3. Own D1 + KV `SETTINGS`, my `BETTER_AUTH_SECRET`, deploy.
4. Two accounts: mine (shared tier) and a second one made **enterprise** (`tenant:set-tier` + seed into `enterprise`). Test both, then confirm which database each company's queries reached (`get_company_settings` shows the tier, and the Hyperdrive metrics show which config was used).

## Defence pointers (milestone 2 ends at step 08)

- The tenant router: how a request reaches the shared or the enterprise database, and why the tools don't know.
- Why the tier lives in a table only the owner can write.
- The invite link: what proves the right person accepted it.
- One cross-tenant test: a removed member's unexpired token → 403.

## What I would do differently next time

_To fill in._

## Retired from the live server (6 Dec 2026)

To stay inside the Cloudflare free plan (at most 10 Hyperdrive configs), this step's Hyperdrive config(s) were deleted after it was tagged, screenshotted and tested in Claude and ChatGPT. The Worker and sign-in still answer at the live URL, but tools that read the database now fail. The Neon branch and its data are kept: running `npm run db:setup-connector` again in this folder recreates the config (then put the new id in `wrangler.jsonc` and redeploy).

## Reflection

**Learned:** Now I understand what a tenant context is, and the difference between a shared and a dedicated database.
**Hard:** Setup failed the first time because the enterprise database had not been created yet. I also hit the free plan's limit of 10 Hyperdrive configs. I created the enterprise database first and then ran the setup again.
**Next on my own:** I will read about the limits in the Cloudflare Hyperdrive docs.
