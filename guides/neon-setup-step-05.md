# Step 05 — what's needed to begin, and Neon setup

## What Step 05 asks for (official README, summarised)

- Copy step 04 → `step-05-relational-databases/`, Worker `learn-mcp-step-05`. **Auth stays in D1**; the KV notes tools (and the `NOTES` binding) are **replaced by sales data in Neon Postgres**.
- Neon branches: **`step-05`** (this step, graded) and **`dev`** from it (to experiment on).
- Connection string as a **Wrangler secret** (+ `.dev.vars` locally); a project-local migration runner applying `db/migrations/NNNN_*.sql` **in order, once**, recording what ran.
- Migration 1: `staging.flat_sales` — a year of messy sales (customer + product details repeated on every line, some cells with several products). Show an **update, insert and delete anomaly** with queries.
- Migrations 2–4: normalise **1NF → 2NF → 3NF**, ending with `customers`, `categories`, `products`, `orders`, `order_items`, **every row owned by `org_id`, the company in every key** (e.g. PK `(org_id, order_id)`, FKs that include `org_id`), `NOT NULL` / `CHECK` / `UNIQUE`. Keep `order_items.unit_price` as a **copy on purpose**.
- Demo company data + a **seed script** that copies it into **my** company (so my signed-in account sees it).
- Read-only tools, scoped to my company, **never accepting SQL**: `describe_schema`, `answer_business_question` (enum of **10** named, parameterised questions), `compare_designs` (flat vs normalised, shows anomalies).
- `NOTES.md`: 1NF/2NF/3NF walkthrough + **Mermaid ER diagram**; checklist also needs migrations that run cleanly on a **fresh** branch.
- Not graded with a defence (milestone 2 ends at step 08).

## Technical plan (Claude does this part)

| Decision | Choice | Why |
| --- | --- | --- |
| Driver | `pg` (node-postgres) over TCP | Works on Workers (Node compat is on by default), and step 06 only swaps the connection string for **Hyperdrive** — no driver change |
| Migration runner | `scripts/migrate.ts` + table `schema_migrations(version, applied_at)` | Simple, lives in the project, each file runs once in a transaction |
| Tests without network | Local Postgres in WASM (PGlite) for migration/anomaly/query tests | CI and `npm test` need no Neon; the live run uses the real branch |
| Company in every key | `PRIMARY KEY (org_id, id)` and `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, id)` | A row can't point at another company's row, enforced by Postgres itself |

## What only I (Aliza) do — Neon account setup (~10 minutes)

> Accounts and secrets are mine to create and type. Claude never sees the connection string.

1. **Sign up** at <https://console.neon.tech/signup> (GitHub or Google sign-in is fine). Plan: **Free**. Use an account just for the bootcamp.
2. **Create project**: name `learn-mcp`, Postgres version = the default, **region: AWS Asia Pacific (Singapore)** (closest to Pakistan and to most Cloudflare traffic here). Database name: `neondb` (default).
3. **Create branches** (left menu → **Branches** → **Create branch**):
   - `step-05` from `main`
   - `dev` from `step-05`
4. **Copy the connection strings** (Dashboard → **Connect** → choose branch → role `neondb_owner` → keep **"Connection pooling" OFF** for migrations): one for `dev`, one for `step-05`. Don't paste them in chat.
5. **Put them in place yourself** (Claude will have created the files; you only paste values):
   - `step-05-relational-databases/.dev.vars` → `DATABASE_URL=<dev connection string>` (git-ignored)
   - Production secret, in PowerShell from the step folder:
     ```powershell
     npx wrangler secret put DATABASE_URL
     ```
     then paste the **`step-05`** connection string when it asks.
6. Tell Claude **"Neon ready"**. It will run the migrations on `dev`, show the anomalies, then (with my OK) apply them to `step-05` and deploy.

**Free-plan note:** Neon Free allows **10 branches per project**. The bootcamp uses one per step from 05 to 20, so after a step's grade is in, delete its branch **yourself** in the Neon Console (Branches page) — a deleted branch can't be restored ([docs/costs-and-cleanup.md](../docs/costs-and-cleanup.md)).
