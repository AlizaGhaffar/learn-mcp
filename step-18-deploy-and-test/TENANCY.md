# TENANCY.md — how Stockroom's sales server keeps companies apart

_Decision record for step 07. Status: **accepted** (1 Dec 2026)._

## Context

One deployment serves many customer companies (tenants): many small distributors on a shared plan, and one large retailer that wants **its own database** and, later, its own sign-in. One company seeing another's orders would end Stockroom's business, so isolation is the first design decision, not an add-on.

## The three isolation models

| | **Pool**: shared tables + row-level security | **Bridge**: a schema per company | **Silo**: a database (or Neon project) per company |
| --- | --- | --- | --- |
| **Isolation** | Logical: every row carries `org_id`; RLS (forced, step 06) filters every query | Separate tables per company, same database; still one set of roles | Physically separate database; a bug can't reach another company's tables at all |
| **Cost** | Lowest: one database for everyone | Low, but every company adds a set of tables | Highest: a database (and Hyperdrive config) per company |
| **Migrations** | Run once | Run once **per schema**; a failure halfway leaves companies on different versions | Run once **per database**; needs a runner that loops over all of them |
| **Noisy neighbours** | One heavy company slows everyone (same compute) | Same compute, same problem | Own database; on Neon its own branch or project means its own compute |
| **Backups / restore** | Restoring one company means filtering rows | Restore one schema | Restore one database; easy per-company point-in-time restore |
| **Compliance** | Hardest to argue "your data is separate" | Better, but still shared | Easiest: "your data lives in its own database"; can sit in another region |
| **When it fits** | Most customers | Rarely worth it: the costs of both, the benefits of neither | Paying or regulated customers who ask for it |

## Decision

- **Pool for most companies (tier `shared`):** the `step-07` Neon branch, database `neondb`, reached through the Hyperdrive binding `HYPERDRIVE`, with forced RLS as in step 06.
- **Silo for an enterprise tier (tier `enterprise`):** its own database `enterprise` (on the same Neon branch, its own Hyperdrive config `HYPERDRIVE_ENTERPRISE`). The **same numbered migrations** run on both, and RLS is on there too (defence in depth: even inside its own database, a query sees only its company).
- **No bridge:** schema-per-tenant gives the migration pain of a silo without its isolation or noisy-neighbour benefits.
- The **tier is decided by Stockroom, not by the customer or the model**: it lives in a `tenants` table that only the owner role can write. A company with no row is `shared`.

## One tenant context per request

`resolveTenant()` runs once per request, before any tool, and builds `{ orgId, userId, role, tier }`:

| Field | From | Why it can be trusted |
| --- | --- | --- |
| `userId` | the token's `sub` | signed by our auth server, checked by `requireMcpAuth` |
| `orgId` | the token's `org_id` claim | chosen by the user on `/select-company` when connecting; a token speaks for **one** company for its whole life |
| `role` | D1 `member` table, **every request** | a removed member or demoted admin loses access on the next call, not when the token expires |
| `tier` | Neon `tenants` table in the shared database, read through RLS by the **tenant router** on the request's first data access (so calls that need no data don't touch Neon) | written only by the owner role (`npm run tenant:set-tier`); the app has SELECT only, and a CHECK ties each tier to its one allowed binding |

No tool, resource or prompt takes an `org_id` or `user_id` as input (tested).

## Everywhere the server touches company data, and how it gets the tenant

| Place | How it is scoped |
| --- | --- |
| Sales tools (`describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order`) | `routerFor(tenant)` picks the database; `forTenant()` sets `app.tenant_id`; queries also say `WHERE org_id = $1`; RLS forced |
| Company settings (`get_company_settings`, `update_company_settings`) | Row in `company_settings` (RLS) in the company's own database; cached in KV under `tenantKey(ctx, "settings")` = `org:<orgId>:settings`, cleared on update |
| Members (`list_company_members`, `invite_member`, `remove_member`) | D1 queries always `WHERE organizationId = ctx.orgId`; admin only |
| `list_my_companies` | D1 memberships of `ctx.userId` only; it never switches company (reconnect to switch) |
| KV keys | Only built by `tenantKey(ctx, …)`, which always starts `org:<orgId>:` |
| Durable Object names (step 11 on) | Only built by `tenantObjectName(ctx)` = `org:<orgId>:user:<userId>` |
| Queue messages, Workflow params, tasks, events (steps 12–15) | Carry a `TenantEnvelope` `{ orgId, userId, requestId }`, re-checked by the handler |
| Logs | Only the error's kind is logged, never rows, SQL or company data |
| Hyperdrive | Query caching disabled on every config (a cache doesn't see `app.tenant_id`) |
| Resources / prompts | None in this server any more (the notes resources ended in step 05) |

## Results of the cross-tenant suite

`npm test` runs `tests/tenancy/` (24 tests), with two companies on the **shared** database (A, C) and one on its **own database** (B, enterprise). Every attempt to cross failed, as it must (1 Dec 2026, 24/24 passing):

| Attempt (acting as A unless stated) | Result |
| --- | --- |
| Route: A and C → shared database, B → its own database | ✅ routed correctly; the same tool code works on both tiers |
| A promotes itself to enterprise, or B demotes itself (writing `tenants`) | ❌ `permission denied` (the app can only read its row) |
| A routing row whose binding doesn't match its tier | ❌ refused by a CHECK constraint, and refused again by the router |
| Guessed order ids of B and C | ❌ nothing returned |
| A query with its `WHERE` clause removed | ❌ RLS still returns only A's customers |
| B's data in the shared database, or A's in B's | ❌ not there at all (silo) |
| Business questions naming another company's customers | ❌ never |
| Settings: A writes; C reads | C gets its own defaults; KV holds `org:A:settings` and `org:C:settings`, never one for both |
| Settings update | clears `org:<orgId>:settings`; the next read is fresh |
| A inserts a settings row for C | ❌ `row-level security` (WITH CHECK) |
| Guessed KV keys (`x:org:C:settings` as a part, or an orgId containing `:org:`) | ❌ `tenantKey` refuses them |
| An extra `org_id` argument naming B | ignored: A still sees only A (no tool has such an input) |
| A removes B's admin | ❌ "…is not a member of your company" (same text as for a stranger) |
| Reconnect and pick a company you don't belong to | ❌ no token for it (also in `test/auth.test.ts`: 403 and no token) |
| An invite link used by a **different** email | ❌ refused |
| The invite link used twice | ❌ refused the second time |
| A member calls `update_company_settings`, `invite_member`, `remove_member`, `list_company_members` | ❌ "Forbidden (403)…" |
| A removed member's **same, unexpired** token | ❌ 403 "no longer a member" on the very next call |
| Removing yourself / the last admin | ❌ refused |

## Not done

Per-company single sign-on (optional prompt 6) needs a real OIDC identity provider (an Okta or Entra developer tenant). It is left for later; the design point stands: an SSO provider would be linked to **one** organization, and a person who belongs to two companies still picks one company per connection.
