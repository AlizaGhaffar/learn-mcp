# Step 06: Production Data Tools on Neon — Notes

**Live MCP URL:** https://learn-mcp-step-06.alizaghaffar.workers.dev/mcp

## What I built

The step 05 sales server, made production-ready:

| Piece | What it does |
| --- | --- |
| **Hyperdrive** (`HYPERDRIVE` binding) | Pools the real connections to Neon; each request gets a short local connection. **Query caching is OFF** |
| **Two roles** | The **owner** (`neondb_owner`) runs migrations. The **connector** (`stockroom_app`) is the only role the Worker uses: it reads and writes business rows, **can't change the schema**, has **no `BYPASSRLS`** and **no `TRUNCATE`** |
| **Row-level security** (`0007`) | `ENABLE` + `FORCE` on `categories`, `customers`, `products`, `orders`, `order_items`, `staging.flat_sales`. Policy for the connector: `USING` and `WITH CHECK (org_id = current_setting('app.tenant_id', true))` |
| **`forTenant()`** (`src/orders.ts`) | `BEGIN` → `set_config('app.tenant_id', $1, true)` → the tool's queries → `COMMIT`/`ROLLBACK`. **Every** tool runs through it |
| **`list_orders`** | Filters (date range, customer, product), **keyset cursor** pagination, at most 25 per page |
| **`get_sales_summary`** | Totals by month, product or customer (at most 25 groups, says when it cut) |
| **`create_order`** | Strict input (1–20 products, whole quantities, no duplicates), **one transaction**, copies today's list price into `unit_price` |
| Step 05 tools | `describe_schema`, `answer_business_question` (now with labelled values and PKR), `compare_designs`, `list_company_members` |

## Why each choice

- **Why Hyperdrive:** a Worker runs per request, and opening a fresh TLS connection to Neon each time is slow and can exhaust Neon's connections. Hyperdrive keeps a warm pool near Neon and hands each request a fast local connection.
- **Why caching is off:** a query cache keys on the SQL text and parameters. It doesn't see `app.tenant_id`, which is set in the transaction, so a cached `SELECT … FROM orders` from company A could be served to company B (book lesson 19.9).
- **Why the connector role is created with SQL:** Neon gives every role made in its Console the `neon_superuser` privileges, and those include **`BYPASSRLS`** (verified in Neon's docs). A role created with SQL gets none of that. Migration `0006` creates it **without a password**; `scripts/setup-connector.mjs` generates one, sets it, and uses it only to create the Hyperdrive config, so no password is ever printed or in git.
- **Why `FORCE`:** without it the table's owner skips the policies. With it, only roles that have `BYPASSRLS` (the owner, for migrations) skip them.
- **Why `set_config(…, true)`:** `true` = local to the transaction. On a pooled connection the company **disappears at `COMMIT`**, so the next request on that connection starts with no company and sees nothing (tested).
- **Fails closed:** with no company set, `current_setting('app.tenant_id', true)` is NULL, and `org_id = NULL` is never true, so you get no rows.
- **Defence in depth:** the queries still say `WHERE org_id = $1`. RLS is the second guard, and the composite foreign keys from step 05 are a third (see bug 2).

## Gaps RLS doesn't cover (lesson 19.10) and how each is closed

| Gap | Closed by |
| --- | --- |
| Keys pointing at another company | `org_id` in every primary and foreign key (step 05) |
| Error messages that confirm another company's row exists | `create_order` gives the **identical** "No customer … found in your company" message for missing and foreign customers (tested) |
| Roles that skip RLS | The connector has no `BYPASSRLS` (tested). Only the owner, used for migrations, does |
| `SECURITY DEFINER` functions, views, materialized views | None exist in `public` or `staging` (tested). The owner's demo-copy function isn't executable by the connector |
| `TRUNCATE` (RLS doesn't apply to it) | Not granted to the connector (tested) |
| Caches | Hyperdrive query caching disabled |
| Logs | Tool failures log only the error's kind, never rows or SQL. The model gets a generic message |

## Data matrix (lesson 19.12) and the planted bugs

`test-db/matrix.ts` acts as company A **through the connector role**, exactly like the Worker, against every business table and tool. It checks that A:
- sees its own rows and none of B's;
- can't move its rows into B or delete B's rows;
- can't insert a row for B;
- sees nothing when no company is set;
- gets only its own data from `list_orders`, `get_sales_summary` and `answer_business_question`.

The matrix finds **nothing** for A→B and B→A.

| Planted bug | What happened |
| --- | --- |
| 1. A tool query with **no WHERE clause** | RLS still returned only A's customers: the second guard caught it |
| 2. A policy whose **WITH CHECK doesn't check the company** | The matrix reported "customers: can insert a row for org_b". **Learned:** in Postgres a `FOR ALL` policy *without* `WITH CHECK` reuses its `USING`, so the realistic bug is a `WITH CHECK (true)`. Moving an *existing* customer to B was still refused, by the composite foreign key |
| 3. A query **outside `forTenant`** | Failed closed: no rows. The matrix reported "list_orders: returns none of my own orders", a broken tool and not a leak |

Each bug is planted inside its test and removed again, and the matrix is clean afterwards.

**Which check catches which bug.** The data matrix catches bug 2 (the write leak) and bug 3 (the broken tool). It can't catch bug 1, because row-level security still hides company B's rows, so the matrix stays green while the code is wrong. That bug is caught by the **query check** (`test-db/query-check.ts`, run by `test-db/query-check.test.ts`): it reads every SQL string in `src/` that touches a business table and fails unless the statement compares `org_id` with a parameter (`org_id = $1`), or, for an `INSERT`, names `org_id` among its columns. It catches the planted `SELECT name FROM customers`, a filter on the wrong column, and an `INSERT` without `org_id`. I also removed `WHERE org_id = $1` from a real query in `src/sales.ts` for a moment: the check failed and named `sales.ts`, then I put it back. It can't see SQL built from pieces at run time, which is why the matrix and RLS stay as the other two guards.

## How to run

```powershell
cd step-06-neon-production
npm install
npm test     # 90 tests: 25 Worker + 65 on PGlite (roles, RLS, matrix, planted bugs, query check, new tools)
```

## Verified (1 Dec 2026)

`tsc` passes, `npm test` 90/90 (86 before the query check was added). Highlights: connector role attributes; 7 forbidden actions (create, alter or drop a table, `TRUNCATE`, read the migration log, read the 1NF table, run the owner's function); no definer functions or views; RLS enabled and forced on all 6 tables; company cleared after `COMMIT`; the matrix both ways; the 3 planted bugs; `list_orders` pages through all 184 orders in 8 pages with no duplicates; filters; a forged cursor is refused; summaries (12 months, total 3,202,740.00, Cooking Oil first); `create_order` copies the price, is all-or-nothing, gives identical not-found messages, and refuses unknown or duplicate products.

## Deployed (1 Dec 2026)

- Neon branches `step-06` (from `step-05`) and `dev` (from `step-06`), both set to never auto-delete. I ran migrations 0006–0007 and `db:setup-connector` on `step-06` myself.
- Hyperdrive `learn-mcp-step-06` (`02a286c0…`): user **stockroom_app**, caching **disabled** (checked with `wrangler hyperdrive list`).
- Own D1 `learn-mcp-step-06-auth` with its auth schema; the Worker's own `BETTER_AUTH_SECRET` was generated on my machine; deployed.
- **Live check over HTTPS** (a new, empty company): full OAuth flow → 7 tools listed → `describe_schema` worked **through Hyperdrive as stockroom_app** (so the role, its grants and the pool all work) → `list_orders` "No orders match" → `get_sales_summary` "No sales in that period" → `create_order` for **Quetta Mart** → "No customer … was found in your company", **although Quetta Mart exists for other companies on that branch**, so RLS and the identical not-found message work live → a forged cursor gives a recoverable error.
- **How to confirm Hyperdrive is used:** Cloudflare dashboard → Storage & Databases → Hyperdrive → `learn-mcp-step-06` → Metrics shows the queries; also, the Worker has no `DATABASE_URL` at all, so Hyperdrive is its only way to the database.

### The deploy steps I followed

1. Neon: branch `step-06` from `step-05`, and `dev` from `step-06` (never auto-delete).
2. I run, with the **owner** string of `step-06`: `npm run db:migrate` (0006, 0007) and `npm run db:setup-connector -- learn-mcp-step-06` (password + Hyperdrive, caching off).
3. Own D1 `learn-mcp-step-06-auth`, its schema, the Worker's own `BETTER_AUTH_SECRET`, the Hyperdrive id in `wrangler.jsonc`, deploy.
4. Sign in from Claude, and test paging, summaries and creating an order.

## Tested in Claude (1 Dec 2026): `claude.png`, `claude-2.png`

- First try (before seeding): every tool answered honestly with "No orders match", "No sales in that period" and a recoverable "No customer … found in your company". Then I seeded my company (`npm run db:seed`, 184 orders, on the `step-06` branch).
- "Show me my latest 5 orders, then the next page" → `list_orders` twice with the cursor: page 1 SO-0180…SO-0176, page 2 SO-0175…SO-0171, newest first, no overlap (`claude.png`).
- "Create an order for Quetta Mart: 2 Cooking Oil 5L and 1 Sugar 5kg" → `create_order`: **SO-20261201-D0BC**, 2 × 3,300 + 1 × 900 = **PKR 7,500**, using today's list price (`claude-2.png`). ChatGPT: _pending_.

## Defence pointers

- `forTenant` line by line, and why `true` in `set_config`.
- Why the connector role is made with SQL, not in the Neon Console.
- The three planted bugs: what caught each one.
- Why Hyperdrive caching is off.

## What I would do differently next time

_To fill in._

## ChatGPT test (2 Dec 2026)

Connector *Stockroom 06 Orders* (OAuth). "Show me my latest 5 orders, then the next page" → `list_orders` twice, with the cursor, 10 distinct orders and no overlap (`chatgpt.png`). "Create an order for Quetta Mart: 2 Cooking Oil 5L and 1 Sugar 5kg" → ChatGPT **asked me to confirm first**, then `create_order` saved SO-20261202-BB5F, Rs. 7,500 at current list prices (`chatgpt-2.png`, `chatgpt-3.png`). ✅

## Retired from the live server (6 Dec 2026)

To stay inside the Cloudflare free plan (at most 10 Hyperdrive configs), this step's Hyperdrive config(s) were deleted after it was tagged, screenshotted and tested in Claude and ChatGPT. The Worker and sign-in still answer at the live URL, but tools that read the database now fail. The Neon branch and its data are kept: running `npm run db:setup-connector` again in this folder recreates the config (then put the new id in `wrangler.jsonc` and redeploy).

The sign-in database `learn-mcp-step-06-auth` was also deleted (7 Dec 2026) to make room for step 14 on the free plan (10 D1 databases). The code, screenshots and the `step-06-done` tag are unchanged.

## Reflection

**Learned:** I learned that RLS "fails closed": if no company is set, no rows come back. That is not a bug, it is protection.
**Hard:** I hit a WITH CHECK bug. I added a WITH CHECK to the policy too, so that a new row can only belong to the caller's own company.
**Next on my own:** I will read about row security policies in the PostgreSQL docs.
