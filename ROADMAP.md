# Roadmap: Steps 00 to 21

_My own plan, built from each step's official README on 1 December 2026. Live status is in PROGRESS.md. Effort figures come from the bootcamp's milestone estimates (README "Milestones and pacing"), split per step by me. The official README of each step always wins over this file._

**Every graded step (1 to 21) shares the same completion criteria**, so they are listed once here and not repeated below:

- Code in `step-NN-*/`, copied from the previous step, Worker renamed `learn-mcp-step-NN`
- `npm run typecheck` and `npm test` pass
- Deployed to my Cloudflare account; `/mcp` URL reachable
- Works in claude.ai/Claude Desktop **and** ChatGPT; `claude.png` + `chatgpt.png` committed
- `NOTES.md` starts with the live `/mcp` URL and explains what, why and how to run
- No secrets in git (`.dev.vars.example` only)
- Committed by me in GitHub Desktop, tagged `step-NN-done`, pushed
- From step 4: every data access scoped to the signed-in user and company. From step 7: cross-tenant suite passes. From step 8: a `Tenant isolation:` checklist item met
- Milestone steps (4, 8, 10, 15, 18, 21): defence video link in `NOTES.md`

---

## Step 00: Readiness Check (not graded)

| | |
| --- | --- |
| **Learning objectives** | Confirm the 7 base skills: Git/GitHub Desktop, terminal, reading TypeScript, HTTP/JSON, SQL basics, secrets, working with Claude in a project |
| **Official requirements** | Fork + clone in GitHub Desktop; Claude project with the "never commit or push" instruction; bootcamp skills added; `NOTES.md` with tool versions and a 7-row results table; commit `step-00: readiness check`, tag `step-00-done`, push |
| **Implementation tasks** | Run version checks; take each of the 7 tests; record answers; close any gaps with the listed book sections |
| **Dependencies** | GitHub account, GitHub Desktop, Node 24+, Git, Claude Desktop (Pro+) |
| **Deliverables** | `step-00-readiness-check/NOTES.md`, tag `step-00-done` |
| **Testing** | The 7 self-tests (answers in the README's collapsed sections) |
| **Deployment** | None |
| **Effort** | ~1 hour if all pass; 1–10 h reading per failed check |
| **Completion** | All 7 passed (first or second try), NOTES.md committed, tagged and pushed by me |

## Step 01: Hello World (Milestone 1)

| | |
| --- | --- |
| **Learning objectives** | Remote (Streamable HTTP) vs local (stdio) MCP; stateless server; tools with name, description, schema; MCP Inspector; deploying a Worker; connecting Claude and ChatGPT |
| **Official requirements** | `greet` (required `name`) and `get_time` (optional IANA `timezone`) tools; `createMcpHandler` created once at module level, new `McpServer` per request in a factory; TS 7 `noEmit`, `moduleResolution: bundler`, `isolatedModules`, `@types/node`, `typecheck` = `wrangler types && tsc`; `compatibility_date` = today, no `nodejs_compat` |
| **Implementation tasks** | Scaffold package.json / tsconfig / wrangler config / `src/index.ts`; write the two tools; run locally; Inspector; Vitest + Workers pool test sending 20 concurrent `tools/call` to prove no shared state; deploy; connect clients |
| **Dependencies** | Step 00; Cloudflare account + `wrangler login`; ChatGPT plan that allows custom MCP servers |
| **Deliverables** | Worker `learn-mcp-step-01`, live `/mcp`, concurrency test, NOTES.md, 2 screenshots |
| **Testing** | Vitest concurrency test; Inspector `tools/list` and `tools/call`; model calls `greet` in both clients |
| **Deployment** | `wrangler deploy` (free plan) — needs my approval |
| **Effort** | 4–5 h |

## Step 02: Tool Design

| | |
| --- | --- |
| **Learning objectives** | Names, descriptions, tight schemas, structured output, granularity, annotations, recoverable errors |
| **Official requirements** | Notes toolset in Workers KV: `list_notes`, `get_note`, `create_note`, `delete_note`; structured content + text summary; `readOnlyHint` on reads, `destructiveHint` on delete; clear errors; a deliberately bad tool + markdown comparison |
| **Implementation tasks** | Copy step 1; create KV namespace + binding; build 4 tools with Zod; annotations; error handling; bad-vs-good comparison; 5 tool-selection prompts |
| **Dependencies** | Step 1 deployed; KV namespace (free) |
| **Deliverables** | `learn-mcp-step-02`, comparison doc, screenshots of correct tool selection |
| **Testing** | Unit tests per tool; 5 tool-selection prompts in both clients |
| **Deployment** | KV namespace create + deploy — needs approval |
| **Effort** | 4–5 h |

## Step 03: Resources and Prompts

| | |
| --- | --- |
| **Learning objectives** | The three MCP primitives and when to use each; why prompts fade and skills replace them |
| **Official requirements** | Each note as resource `note://{id}`; one prompt `summarize_notes` (optional tag); NOTES.md explaining tool vs resource vs prompt, and prompts vs skills |
| **Implementation tasks** | Copy step 2; resource template + list; prompt; NOTES write-up |
| **Dependencies** | Step 2 |
| **Deliverables** | `learn-mcp-step-03`, screenshots of a resource attached and the prompt run (or Inspector) |
| **Testing** | Inspector `resources/list`, `resources/read`, `prompts/get`; clients |
| **Deployment** | Deploy — needs approval |
| **Effort** | 3–4 h |

## Step 04: Auth with Better Auth + D1 (Milestone 1 end — defence)

| | |
| --- | --- |
| **Learning objectives** | OAuth-protected resource, discovery metadata, Client ID Metadata Documents, organizations/roles, per-user data, security review; optional SSO |
| **Official requirements** | Better Auth on D1 with organization plugin; personal company on first sign-in; roles `member`/`admin`; `/mcp` protected; KV keys `org:<orgId>:user:<userId>:note:<noteId>`; admin-only `list_company_members`; secrets via Wrangler |
| **Implementation tasks** | Copy step 3; create D1 + migrations; Better Auth config; token check on `/mcp`; per-user notes; secrets; security review |
| **Dependencies** | Step 3; D1 (free); auth secret generated by me |
| **Deliverables** | `learn-mcp-step-04`, screenshots of sign-in and own notes in both clients, **defence video** |
| **Testing** | Unauthenticated call → 401; user A can't see user B's notes; member refused `list_company_members` |
| **Deployment** | D1 create, `wrangler secret put`, deploy — needs approval |
| **Effort** | 8–10 h (highest-risk step of milestone 1: new OAuth flow against two clients) |

## Step 05: Relational Databases with Neon (Milestone 2)

| | |
| --- | --- |
| **Learning objectives** | 1NF/2NF/3NF, update/insert/delete anomalies, keys, parameterized queries, read-only data tools |
| **Official requirements** | Neon branches `step-05` + `dev`; KV notes replaced by sales data; seed script into my own company; `staging.flat_sales` migration with a year of messy sales; migrations to `customers`, `categories`, `products`, `orders`, `order_items` each with `org_id`; tools `describe_schema`, `answer_business_question` (enum of 10), `compare_designs`; never accept SQL from input; ER diagram + normalization walkthrough in NOTES.md |
| **Dependencies** | Step 4; **Neon account + project** (setup steps: guides/neon-setup-step-05.md); driver `pg` (Hyperdrive-ready for step 06); PGlite for offline tests |
| **Deliverables** | `learn-mcp-step-05`, migrations, NOTES with 1NF→3NF and ER diagram |
| **Testing** | Migrations run cleanly on a fresh branch; questions scoped by company |
| **Deployment** | Neon branch create + `NEON_URL` secret + deploy — needs approval |
| **Effort** | 7–8 h |

## Step 06: Neon Production

| | |
| --- | --- |
| **Learning objectives** | Hyperdrive pooling, branches per environment, least-privilege role, pagination, transactions, forced RLS |
| **Official requirements** | `list_orders` (filters + cursor), `get_sales_summary`, `create_order` (transactional, copies unit price); owner role for migrations, connector role without `BYPASSRLS`; ENABLE + FORCE RLS with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`; one `forTenant(ctx, fn)` helper using `set_config(..., true)`; Hyperdrive caching off; a data matrix test that catches planted bugs |
| **Dependencies** | Step 5; Hyperdrive config (free plan) |
| **Deliverables** | `learn-mcp-step-06`, RLS migrations, matrix test |
| **Testing** | RLS matrix; planted bugs caught; paging/creating in both clients |
| **Deployment** | Hyperdrive create, roles on Neon, deploy — needs approval |
| **Effort** | 7–9 h |

## Step 07: Multi-tenancy

| | |
| --- | --- |
| **Learning objectives** | Isolation models, one tenant context per request, membership re-check every request, tenant router (shared vs dedicated DB), tenant helpers |
| **Official requirements** | `TENANCY.md` decision record; `tenant` module resolving `{orgId,userId,role,tier}`; `tenantKey()`, `tenantObjectName()`, `TenantEnvelope`; tenants table + router; second (dedicated) Neon database; `list_my_companies`, `get_company_settings`, admin `update_company_settings` (KV cache), `invite_member`, `remove_member`; `tests/tenancy/` suite |
| **Dependencies** | Step 6; second Neon database + second Hyperdrive config |
| **Deliverables** | `learn-mcp-step-07`, TENANCY.md, passing cross-tenant suite |
| **Testing** | Guessed IDs, URIs, KV keys, missing `WHERE`, company switching, removed member — all must fail |
| **Deployment** | Extra Neon DB + Hyperdrive + deploy — needs approval |
| **Effort** | 8–10 h |

## Step 08: Semantic Search with pgvector (Milestone 2 end — defence)

| | |
| --- | --- |
| **Learning objectives** | Embeddings, vector search, cite-or-abstain, retrieval evaluation in CI |
| **Official requirements** | pgvector migration: `policy_documents`, `policy_passages` (`vector(1024)`), product embedding column, forced RLS; `embed()` via `@cf/baai/bge-m3` checking 1,024 dims; deterministic test embedder; policies for two companies; `npm run embed`; `search_sales_policy`, `find_products`, admin `add_policy_document`; `evals/retrieval.json` (12 Qs) + `npm run eval:retrieval` in CI |
| **Dependencies** | Step 7; Workers AI binding (free allowance) |
| **Deliverables** | `learn-mcp-step-08`, eval file + CI, threshold in NOTES, **defence video** |
| **Testing** | Retrieval eval; test that company A never retrieves B's passage |
| **Deployment** | Migrations on all tenant DBs + deploy — needs approval |
| **Effort** | 7–9 h |

## Step 09: Generative UI with MCP Apps (Milestone 3)

| | |
| --- | --- |
| **Learning objectives** | MCP Apps `ui://` resources, sandboxed iframes, widget → tool callbacks, payload/theming budget |
| **Official requirements** | React widgets via standard `@modelcontextprotocol/ext-apps` only: `OrdersTable` (list_orders), `SalesChart` (get_sales_summary), `OrderForm` (calls create_order); `build:widgets` script; model picks widget |
| **Dependencies** | Step 8 |
| **Deliverables** | `learn-mcp-step-09`, widget bundles, screenshots of widgets rendering in both clients |
| **Testing** | Rendering, theming, callbacks, error states in Claude web/Desktop and ChatGPT; tenant re-check on widget-called tools |
| **Deployment** | Deploy — needs approval |
| **Effort** | 6–7 h |

## Step 10: Skills over MCP (Milestone 3 end — defence)

| | |
| --- | --- |
| **Learning objectives** | Skills extension (beta), shared vs per-company skills, `cacheScope: "private"`, tools vs skills |
| **Official requirements** | Shared `monthly-sales-review` skill; per-company `company-playbook` built from Neon settings; admin `update_company_playbook` (tight limits, settings rendered as quoted data); move how-to text from tool descriptions into skills |
| **Dependencies** | Step 9; client support (Claude beta, ChatGPT partial) |
| **Deliverables** | `learn-mcp-step-10`, isolation tests via `skills/list`, `skills/get`, `resources/read`, **defence video** |
| **Testing** | Two companies each see only their playbook; Inspector fallback |
| **Deployment** | Deploy — needs approval |
| **Effort** | 4–5 h |

---

## Steps 11 to 21 (outline, detailed later)

| Step | Topic | Key deliverable | Effort |
| --- | --- | --- | --- |
| 11 | Durable Objects | Draft orders + rate limits per `org:<orgId>:user:<userId>` | 3–4 h |
| 12 | Queues | Bulk import with idempotent consumer + DLQ, authority re-check | 4–5 h |
| 13 | Workflows | Multi-step durable job with status tool | 4–5 h |
| 14 | Tasks | Long-running work via Tasks backed by step 13 | 3–5 h |
| 15 | Events (Milestone 4 end — defence) | Events with fallback | 3–5 h |
| 16 | Security hardening | Threat model, elicitation confirmations with sealed `requestState`, audit | 6–7 h |
| 17 | Testing & observability | Workers-runtime tests, tool-selection evals via Claude API, OTel | 5–6 h |
| 18 | Deploy & test (Milestone 5 end — defence) | Production deploy, cross-client test matrix | 5–7 h |
| 19 | Generative UI dashboard | Approved-parts dashboard composed by the model | 10–14 h |
| 20 | Billing & distribution | Stripe test-mode plans, per-company usage limits, directory listing | 10–14 h |
| 21 | Capstone: Stockroom Inventory & Purchasing (defence) | Required core + ≥2 justified extras, CLIENT.md, evals, demo + defence videos, commercial proposal | 15–22 h |

**Total:** ~125–164 hours (official estimate). With 12 days to the deadline that is 10–14 focused hours a day, so prioritisation matters: the hackathon form asks for "the last step completed", and each completed step must be fully verified.

---

## Technical findings that shape later steps (verified while building 01–03)

| Finding | Applies to |
| --- | --- |
| 2026-07-28 HTTP requests must carry `Mcp-Method` (and `Mcp-Name` for tools/resources/prompts) headers, besides `_meta` in the body | Every test helper and curl check |
| `@cloudflare/vitest-pool-workers` is deprecated → use `@cloudflare/vitest-plugin` 1.10.1 with Vitest 5 | Every step's tests |
| Import `../src/index` in `test/helpers.ts` so the ~3 s module load happens at collection, not inside the first test (Windows timeout fix) | Every step's tests |
| KV storage is **not** reset between tests in this plugin version → each test uses unique data | Steps 02–04 (and any KV/DO tests) |
| A request can't write to another request's stream inside the Vitest runtime → anything streamed across requests (notifications, `subscriptions/listen`) is tested with `unstable_startWorker` in `test-live/` | Steps 03, 14, 15 |
| Bindings are read with `import { env } from "cloudflare:workers"`, so the handler stays at module level and the factory takes no arguments | Every step |
| Each step gets its **own** KV namespace (and later D1/Neon branch), so a later step never changes data an earlier, still-graded step depends on | Steps 03, 04 and up |
| Stop `wrangler dev` with a process kill, not just the task, or `workerd` keeps holding the port | Local verification |
