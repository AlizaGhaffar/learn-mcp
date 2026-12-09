# Step 05: Relational Databases and Normal Forms — Notes

**Live MCP URL:** https://learn-mcp-step-05.alizaghaffar.workers.dev/mcp

## What I built

The step 04 server (OAuth sign-in, companies and roles, all unchanged) with its business data moved to **Neon Postgres**. Auth stays in D1. The KV notes tools, the `note://` resources and the notes prompt are **replaced** by sales data and three read-only tools:

| Tool | What it does |
| --- | --- |
| `describe_schema` | Tables, columns, primary/foreign keys, unique and check constraints. Structure only, never data |
| `answer_business_question` | One of **10 fixed questions** (`monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `largest_orders`, `products_never_sold`, `price_changes`) plus a `limit` (1–20) |
| `compare_designs` | Runs a comparison (`customer_cities`, `revenue_by_category`, `product_list`) on the flat sheet and on 3NF, and names the anomalies |
| `list_company_members` | Unchanged from step 04 (admin only, from D1) |

**The model never sends SQL.** Every query is fixed text in `src/sales.ts`, the company is always `$1` taken from the verified token, and every tool is `readOnlyHint`. A test checks that no tool has an input named like org, company, user, sql or query.

## Files

| Path | What |
| --- | --- |
| `db/migrations/0001…0005_*.sql` | Numbered Postgres migrations: the flat sheet → 1NF → 2NF → 3NF, plus the demo-copy function |
| `db/migrate-core.ts` | Runner: each file once, in order, in its own transaction, recorded in `schema_migrations` |
| `scripts/migrate.ts` | `npm run db:migrate` and `npm run db:seed -- <companyId>` |
| `scripts/show-anomalies.mjs` | `npm run db:anomalies`: shows the three anomalies on the database in `.env` (the delete is rolled back) |
| `src/sales.ts` | The fixed SQL behind the tools |
| `src/postgres.ts` | One lazy `pg` connection per request, closed when the request ends |
| `migrations/` | Still the **D1** (auth) schema from step 04, a different database |
| `test-db/` | 37 tests on **PGlite** (real Postgres in WebAssembly): migrations, anomalies, all questions, isolation |
| `test/` | 25 Worker tests: OAuth, discovery, roles, company picker, tool list, CIMD guard |

## Tables, rows and keys, using what we created

- A **table** stores one kind of thing: `customers`, `products`, `orders`… A **row** is one of them, such as Karachi Foods.
- A **primary key** names one row exactly. Here it always includes the company: `PRIMARY KEY (org_id, customer_id)`.
- A **foreign key** points at a row in another table: `orders (org_id, customer_id) → customers (org_id, customer_id)`. Because `org_id` is part of it, an order can only point at a customer **of the same company**. Postgres itself refuses the rest, and a test proves it.

## The walkthrough: from the flat sheet to 3NF

### 0001: the flat sheet, as it arrives
`staging.flat_sales`: one row per order line, a year of sales (Dec 2025 to Nov 2026), 184 orders and 364 rows, owned by `demo-company`. The customer's name, email and city and the product's name, category and price are **typed on every row**.

**Anomalies, shown on the Neon dev branch** (`npm run db:anomalies`):

| Anomaly | Query | Result |
| --- | --- | --- |
| **Update** | `SELECT customer_city, count(*) FROM staging.flat_sales WHERE customer_email = 'orders@karachifoods.pk' GROUP BY 1` | Karachi Foods is in **two cities**: Hyderabad (22 rows), Karachi (23). Someone corrected the city on only some rows |
| **Insert** | `INSERT … ('Honey 500g', …)` with no order | `ERROR: null value in column "order_ref" … violates not-null constraint`: a product can't exist until someone buys it |
| **Delete** | delete order `SO-0904`, then look for saffron | saffron rows **1 → 0**: its only order took every fact about saffron with it (rolled back afterwards) |

### 0002: First normal form (1NF)
- **Rule:** one value per cell, and no repeating groups.
- **Broken by:** `products`, `categories`, `unit_prices` and `quantities`, where 3 rows hold lists (`"Basmati Rice 5kg, Cooking Oil 5L"`).
- **Fix:** `staging.sales_1nf`, with one row per product per order and typed columns. `unnest(a, b, c, d)` walks the four lists side by side. Key: `(org_id, order_ref, product_name)`.

### 0003: Second normal form (2NF)
- **Rule:** with a composite key, every other column depends on the **whole** key.
- **Broken by:** `order_date` and the `customer_*` columns depend on `order_ref` **alone**, and `category` depends on `product_name` **alone**. Only `unit_price` and `quantity` depend on the whole key (this product in this order).
- **Fix:** `staging.orders_2nf`, `staging.products_2nf` and `staging.order_lines_2nf`.

### 0004: Third normal form (3NF), the design the server uses
- **Rule:** no non-key column depends on another non-key column (no transitive dependencies).
- **Broken by:** `orders_2nf` has `order_ref → customer_email → customer_name, customer_city`. That chain is exactly how one customer got two cities. And `category` is a thing of its own, repeated as text.
- **Fix:** `categories`, `customers`, `products`, `orders` and `order_items`. Every key includes `org_id`. Constraints: `NOT NULL`, `UNIQUE (org_id, email)`, `UNIQUE (org_id, order_ref)`, `CHECK (quantity > 0)`, `CHECK (list_price > 0)`, `CHECK (unit_price >= 0)`, and an email format check.
- **Data decision:** the sheet disagreed about Karachi Foods' city, so 3NF keeps the city on the customer's **latest** order. That was Hyderabad, which is why `revenue_by_city` ranks Hyderabad first. For a real client I would **ask which city is right** rather than guess. 3NF stores it once, so fixing it later is one `UPDATE customers`, not 45 rows.

### The copy we keep on purpose
`order_items.unit_price` repeats a price that also lives in `products.list_price`, so strictly it breaks 3NF. That's deliberate. Cooking oil went from **3,100 to 3,300** on 1 June 2026. An old invoice must keep the price it was **sold** at, while the catalog shows today's price. `price_changes` shows it: Cooking Oil 5L, list 3,300, also sold at 3,100.

**Proof nothing was lost:** sales total in 1NF = sales total in 3NF = **3,202,740.00** (tested, and checked on Neon).

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "has lines"
    products   ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        int  category_id PK
        text name "UNIQUE per company"
    }
    customers {
        text org_id PK
        int  customer_id PK
        text name
        text email "UNIQUE per company"
        text city
    }
    products {
        text    org_id PK
        int     product_id PK
        text    name "UNIQUE per company"
        int     category_id FK "(org_id, category_id)"
        numeric list_price "today's price, > 0"
    }
    orders {
        text org_id PK
        int  order_id PK
        text order_ref "UNIQUE per company"
        int  customer_id FK "(org_id, customer_id)"
        date order_date
    }
    order_items {
        text    org_id PK
        int     order_id PK "FK (org_id, order_id)"
        int     product_id PK "FK (org_id, product_id)"
        int     quantity "> 0"
        numeric unit_price "copy on purpose"
    }
```

## Neon setup and why one branch per step

- Project `learn-mcp` (AWS Singapore), branches **`step-05`** (production, graded) and **`dev`** (made from `step-05`, for experiments). Both are set to never auto-delete. Pooling is off: Neon's pooler can break multi-statement migrations, and Hyperdrive pools in step 06.
- Each later step gets its own branch, so its migrations never break step 05 while it's being graded.
- Secrets: the `dev` string lives in `.env` (git-ignored, written by me) and the `step-05` string in `wrangler secret put DATABASE_URL`. Claude never saw either; it only checked that they exist.

## How to run

```powershell
cd step-05-relational-databases
npm install
npm test              # 62 tests: 25 in the Workers runtime + 37 on PGlite (no Neon needed)
npm run db:migrate    # migrations on the database in .env (dev branch)
npm run db:anomalies  # shows the three anomalies on that database
npm run db:seed -- <companyId>   # copies the demo sales into my company
```

## Verified (1 Dec 2026)

- `tsc` passes. `npm test` 62/62.
  - **PGlite:** migrations in order, run once, failure rolled back; the three anomalies; 1NF/2NF/3NF; totals match; the cooking-oil copy; cross-company foreign keys refused; constraints refuse bad data; the seed copies everything and is safe to run twice; `describe_schema`; all 10 questions; the limit; `products_never_sold`; `price_changes`; another company's customer never shows; an unknown company sees nothing; the 3 comparisons.
  - **Workers:** OAuth flow, discovery, token checks, roles, company picker, pages and CIMD guard from step 04; the 4 tools listed, all read-only, none taking a company or SQL input.
- **Neon dev branch:** all 5 migrations applied, a second run applied nothing; anomalies shown (table above); all 10 questions answered (e.g. Dec 2025 revenue 268,610.00 from 15 orders; average order 17,406.20); a company with no data sees 0 rows.

## Deployment (done 1 Dec 2026)

- Own D1 `learn-mcp-step-05-auth` created, with the auth schema applied remotely. Migrations applied to the **step-05** branch by me (string entered in my own terminal). The Worker's own `BETTER_AUTH_SECRET` was generated on my machine. Deployed.
- **Live check over HTTPS:** full OAuth flow → `tools/list` = the 4 tools → `describe_schema` read the step-05 branch (5 tables, 20 constraints) → a brand-new company gets "No data … yet" and 0 flat rows, so isolation holds live too. One `smoke-test-…@example.com` account was left in this step's D1.

- **Seeded my company** (`npm run db:seed`, run by me): checked through my own Claude connector, `average_order_value` = 184 orders, 3,202,740.00, average 17,406.20.
- **Bug found while seeding:** the first seed landed on the **dev** branch. The pasted string came through empty, and `scripts/migrate.ts` silently fell back to `.env` (dev). Fixed: a value set in the terminal is always used, an empty one stops with an error, and the script prints which database and which source it's using before changing anything.
- **`describe_schema` fix:** Claude read only the text summary and said keys weren't shown, so the text now lists every primary key, foreign key, unique and check constraint (verified live).

### The checklist I followed

1. Step 05's **own D1** sign-in database (`wrangler.jsonc` has a placeholder id on purpose, so it can't share step 04's users by accident) and its schema.
2. Migrations on the **`step-05`** branch. I run this myself, because only I have that string: `$env:DATABASE_URL = "<step-05 string>"; npm run db:migrate; Remove-Item Env:DATABASE_URL`.
3. The Worker's own `BETTER_AUTH_SECRET` (`wrangler secret put`, generated on my machine).
4. Deploy, sign in once in Claude, then seed my company so I see sales.

## Tested in Claude (1 Dec 2026): `claude.png`, `claude-2.png`

- "Explain how my sales database is designed" → `describe_schema`: Claude listed every table's primary key, foreign keys (all including `org_id`), unique keys, the `ON DELETE CASCADE` on order lines, the check constraints, and why `unit_price` is kept separately from `list_price` (`claude.png`).
- "Who are my best customers?" → `answer_business_question` (`best_customers`): Quetta Mart 505,440, Peshawar Wholesale 472,160, … (`claude-2.png`).
- **Small finding:** Claude noted that the text answer didn't label the order-count column or name the currency. The structured data has the column names, but the text joins values with "·". Improvement for later: label the columns in the text and say amounts are in PKR. ChatGPT: _pending_.

## Defence pointers (not a milestone step, but good practice)

- Where the company comes from in `answer_business_question` (the token → `$1`), and why the model can't send SQL.
- 2NF vs 3NF in one sentence each, using `orders_2nf` as the example.
- Why `unit_price` is copied on purpose.
- The Karachi Foods city decision, and what I'd ask the client.

## What I would do differently next time

_To fill in._

## ChatGPT test (2 Dec 2026)

Connector *Stockroom 05 Sales* (OAuth, same account as in Claude). "Explain how my sales database is designed" → ChatGPT called `describe_schema` and explained the 5 normalized tables, their keys and why 3NF beats the spreadsheet (`chatgpt.png`). "Who are my best customers?" → `answer_business_question`, a ranked top 5 led by Quetta Mart, Rs. 505,440 (`chatgpt-2.png`, `chatgpt-3.png`). ✅

## Reflection

**Learned:** I understood table design from 1NF to 3NF, and that the model never sends SQL: only fixed queries run.
**Hard:** Understanding normalization was the hardest part for me. I split the tables so that each fact lives in only one place, and that is how I reached 3NF.
**Next on my own:** I will read about normalization again in the PostgreSQL docs and in the course lesson.
