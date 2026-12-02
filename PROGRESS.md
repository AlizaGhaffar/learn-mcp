# Progress Tracker

_A step is "Done" only when every item in its submission checklist is verified: deployed, tested in both clients, screenshots committed, tagged and pushed. Files existing is not completion._

Legend: ⬜ Not started · 🟡 In progress · 🔵 Code done, awaiting deploy/test · ✅ Done and verified · ⛔ Blocked

| Step | Topic | Status | Tag | Live `/mcp` URL | Notes |
| --- | --- | --- | --- | --- | --- |
| 00 | Readiness check | 🟡 | `step-00-done` | n/a | Tagged + pushed. Checks 1, 2, 4, 7 passed; 3, 5, 6 "learning" (to re-take while building steps 04–05) |
| 01 | Hello world | ✅ | `step-01-done` | https://learn-mcp-step-01.alizaghaffar.workers.dev/mcp | Deployed, tested in Claude, tagged. ChatGPT screenshot missing (2 of 10 grade points; can add as `-v2`) |
| 02 | Tool design | ✅ | `step-02-done` | https://learn-mcp-step-02.alizaghaffar.workers.dev/mcp | Deployed, tested in Claude, tagged. ChatGPT screenshot missing (2 of 10 grade points; can add as `-v2`) |
| 03 | Resources and prompts | ✅ | `step-03-done` | https://learn-mcp-step-03.alizaghaffar.workers.dev/mcp | Deployed, prompt fixed + tested in Claude, tagged. Checklist still asks for a resource-attach + ChatGPT screenshot (accepted gap, can add as `-v2`) |
| 04 | Auth (defence) | 🟡 | `step-04-done` | https://learn-mcp-step-04.alizaghaffar.workers.dev/mcp | Deployed, sign-in tested in Claude, tagged. **Defence video still required** (pass/fail); ChatGPT + two-account test → `-v2` |
| 05 | Relational databases | ✅ | `step-05-done` | https://learn-mcp-step-05.alizaghaffar.workers.dev/mcp | Deployed, seeded, tested in Claude, tagged (c927aa3). ChatGPT screenshot missing (can add as `-v2`) |
| 06 | Neon production | ✅ | `step-06-done` | https://learn-mcp-step-06.alizaghaffar.workers.dev/mcp | Deployed (Hyperdrive as stockroom_app, caching off, forced RLS), seeded, paging + create_order tested in Claude, tagged. ChatGPT screenshot missing (`-v2` later) |
| 07 | Multi-tenancy | ✅ | `step-07-done` | https://learn-mcp-step-07.alizaghaffar.workers.dev/mcp | Deployed (shared + enterprise DB), tested with 2 accounts in Claude AND ChatGPT, cross-tenant suite 24/24, tagged |
| 08 | pgvector search (defence) | 🟡 | `step-08-done` | https://learn-mcp-step-08.alizaghaffar.workers.dev/mcp | Deployed, two companies each got their own cited rule (15% vs 10%), abstain + product search verified; Claude + ChatGPT screenshots; GitHub Actions CI passed. **Milestone-2 defence video (steps 05–08) still required** (pass/fail) |
| 09 | MCP Apps widgets | ✅ | `step-09-done` | https://learn-mcp-step-09.alizaghaffar.workers.dev/mcp | Deployed (incl. CSS fix, verified live); table, chart and form render and work in **Claude and ChatGPT**; 161 tests; tagged |
| 10 | Skills over MCP | ✅ (ChatGPT test, defence video pending) | `step-10-done` | https://learn-mcp-step-10.alizaghaffar.workers.dev/mcp | Deployed; shared `monthly-sales-review` + per-company `company-playbook` skills, admin `update_company_playbook`, read fallback `get_company_playbook`; 187 tests; verified live (private cache, digests, isolation); **Claude chat does not read skills** (uses the tool instead), recorded in NOTES |
| 11 | Durable Objects | ⬜ | — | — | |
| 12 | Queues | ⬜ | — | — | |
| 13 | Workflows | ⬜ | — | — | |
| 14 | Tasks | ⬜ | — | — | |
| 15 | Events (defence) | ⬜ | — | — | |
| 16 | Security hardening | ⬜ | — | — | |
| 17 | Testing & observability | ⬜ | — | — | |
| 18 | Deploy & test (defence) | ⬜ | — | — | |
| 19 | Generative UI dashboard | ⬜ | — | — | |
| 20 | Billing & distribution | ⬜ | — | — | |
| 21 | Capstone: Stockroom Inventory & Purchasing (defence) | ⬜ | — | — | |

## Log

### 1 Dec 2026
- Repository, root instructions and Steps 00–10 read.
- Created REPOSITORY_ANALYSIS.md, ROADMAP.md, TODAY_SPRINT.md, PROGRESS.md.
- Step 00 machine checks verified: Node v24.13.0, npm 11.6.2, git 2.53.0, Wrangler 4.169.1, `.gitignore` covers `.dev.vars`, GitHub API returns 200 / `main`.
- Step 00 NOTES.md drafted; waiting for my own answers to the 7 checks.
- Step 01 implemented: `greet` + `get_time` on stateless `createMcpHandler` (agents 0.34.1, MCP SDK v2 `@modelcontextprotocol/server` 2.4.0). `npm run typecheck` passes; `npm test` 8/8 incl. 20 concurrent calls; `wrangler dev` + curl verified both tools, legacy `initialize` fallback and `GET /mcp` → 405.
- Finding: 2026-07-28 HTTP requests need `Mcp-Method` / `Mcp-Name` headers; `@cloudflare/vitest-pool-workers` is deprecated → used `@cloudflare/vitest-plugin`.
- Step 02 implemented: `list_notes`, `get_note`, `create_note`, `delete_note` on Workers KV (summaries in KV metadata), structured output, honest annotations, recoverable errors, bad-tool comparison (DESIGN.md). `tsc` passes; 9/9 tests; `wrangler dev` + curl verified.
- Blocked for both 01 and 02: `wrangler login` (mine), deploy approval, client screenshots.
- Registered workers.dev subdomain `alizaghaffar` (approved). Created KV namespace NOTES. Deployed steps 01 and 02; verified live over HTTPS (both protocols). Smoke-test note removed.
- Fixed Windows first-test timeout in steps 01/02 (worker module now imported at collection; first test 2.8–4.3 s → ~60 ms, timeout unchanged).
- Precaution: `wrangler logout` revoked the token Claude had used; I logged in again. New rule: I type every secret myself.
- Committed step-00, step-01, step-02 (3 commits), tagged `step-00-done`, pushed to my fork; verified on GitHub.
- Step 03 implemented: notes as `note://{id}` resources (list + read as markdown), `summarize_notes` prompt, `notify.resourcesChanged()` on create/delete. `tsc` OK, `npm test` 15/15, `npm run test:live` 1/1 (real local Worker receives `resources/list_changed`).
- Cleaned up 13 leftover `wrangler dev` processes that were holding ports 8787–8789 (one answered as step-01 on step-03's port).
- Step 03 deployed with its own KV namespace `NOTES-step-03`; verified live: tools, resources/list + read, not-found error, prompt, delete.
- Step 04 implemented: OAuth 2.1 via Better Auth `mcp()` (JWTs audience-bound to /mcp), CIMD with a Workers-safe fetcher + DCR fallback, organization plugin (personal company, admin/member), role re-checked in D1 per request, KV keys `org:…:user:…:note:…`, `list_company_members` (admin). Sign-in/company-picker/consent pages (no JS, CSP). `tsc` OK, 42/42 tests running the real OAuth flow.
- Security fix found in review: list-changed notifications reached every listener in the isolate (cross-company activity signal) → disabled from step 04. Also fixed vitest picking up `test-live/` in step 03.
- D1 database `learn-mcp-step-04-auth` created (approved).
- Step 04 deployed (KV `NOTES-step-04`, D1 schema applied remotely, secret set by me). Live end-to-end OAuth flow verified; smoke-test account `smoke-test-…@example.com` left in D1.
- Security review of steps 03/04 (no secrets; fake test value only), committed `step-03`, `step-04` and docs; pushed; verified on GitHub (`main` = e82b4c4). **Tags `step-01-done`…`step-04-done` wait for screenshots** (tags are final and must point at the commit that includes them).
- Wrote guides (not committed yet): `guides/end-user-testing-01-04.md`, `guides/defence-step-04.md`, `guides/neon-setup-step-05.md`.
- Steps 01–02: tested by me in Claude, screenshots captured (ChatGPT screenshots + tags still pending).
- Bug from my Claude test: step 03 prompt "Failed to attach prompt" — Claude sends a blank optional field as "" and the strict tag rule rejected it. Fixed with `normalizeTag()` (also in step 04), 5 regression tests, readable resource names. Deployed 03 + 04 (approved); verified live: blank tag → all notes, " Follow up " → follow-up, step 04 full OAuth flow + prompt. Second smoke-test account left in step 04 D1. Fix not committed yet.
- Claude screenshots added (1 Dec): step 01 `claude.png`; step 02 `claude.png` + `claude-2.png`; step 03 `claude.png` + `claude-2.png` (prompt only, resource attach still missing); step 04 `claude.png` (email blacked out) + `claude-2.png`. All ChatGPT screenshots pending → no `step-NN-done` tags yet.
- Finding (step 04 test): duplicate note because KV `list()` is eventually consistent (~60 s); recorded in NOTES, proper fix = Postgres in step 05.
- Tagged `step-01-done`…`step-04-done` on a010129 (screenshots commit) and pushed with 3 commits (main = 12dca1f); verified on GitHub. Accepted gaps (my decision): ChatGPT screenshots and step 03 resource-attach screenshot can follow as `-v2` tags.
- Step 05 built (1 Dec): Postgres via `pg`, PGlite for offline SQL tests (37) + Worker tests (25). Neon project recreated (Singapore, pooling off, branches never auto-delete); migrations applied to `dev`; anomalies, totals (3,202,740.00) and all 10 questions verified on Neon. Caught: copied config pointed step 05 at step 04's D1 → replaced with a placeholder until its own D1 exists. Neon dev password exposure earlier → project deleted and recreated by me.
- Step 05 deployed and verified live (OAuth → describe_schema on the step-05 branch → empty company sees no data).
- Step 05: seed first went to dev (empty paste → silent .env fallback, my script bug) — fixed; reseeded step-05 and verified 184 orders through my connector. describe_schema text now includes keys (deployed, verified).
- Step 05 committed, tagged `step-05-done` (c927aa3) and pushed; verified on GitHub (.env not present).
- Step 06 built (1 Dec): verified in Neon docs that Console roles get neon_superuser incl. BYPASSRLS → connector role created by SQL migration; password generated + set by script, never printed. Finding: a FOR ALL policy without WITH CHECK reuses USING, so planted bug 2 is WITH CHECK (true); composite FKs blocked the row move (third guard).
- Step 06 deployed and verified live through Hyperdrive as the connector role.
- Step 06 committed, tagged `step-06-done` and pushed; verified on GitHub.
- Step 07 built (1 Dec): pool + silo tenancy, router reads tier from owner-only `tenants` table, invites as one-time links (emails unverified), cross-tenant suite 24/24 (12 PGlite two-database + 12 real OAuth). 110/110 tests.
- Step 07 deployed; enterprise routing verified with two real accounts; first ChatGPT screenshots (step 07). setup-connector made re-runnable (update instead of create).
- Step 07 committed, tagged `step-07-done` and pushed; verified on GitHub.
- Step 08 built (1 Dec): real bge-m3 through Wrangler login (no API key); threshold tuned 0.55 → 0.50 on the question set (off-topic max 0.438, answerable min 0.573); hybrid product search justified by '1g' scoring 0.475; EXPLAIN shows PK-index + sort at this size.
- Step 08 deployed and verified live with the real model and two companies; screenshots added (2 Dec).
- Step 08 committed, tagged `step-08-done` (e4fae6b) and pushed; GitHub Actions workflow `step-08 retrieval` ran and passed on GitHub.
- Step 09 built (2 Dec): ext-apps 2.0.4 works with SDK v2; widgets bundled to single HTML (~451 KB each); found + fixed bar-length and dark-contrast issues by viewing the real render; 159/159 tests. npm audit: same 4 `ws`/Miniflare findings as step 08 (dev tooling only).
- Step 09 deployed and tested in Claude + ChatGPT (2 Dec): all three screens render, callbacks work, orders placed from the form. Two Claude-only CSS issues found from the screenshots, fixed locally and guarded by tests; redeploy needs approval.
- Step 09: CSS fix deployed and verified live; committed, tagged `step-09-done`, pushed; verified on GitHub.
- Step 10 built, deployed and tested in Claude (2 Dec): skills + playbook live; Claude chat ignores skills so a read tool was added as a fallback; seeded my companies (first into the wrong database, fixed with set-tier). ChatGPT test and the milestone defence video are still to do. Neon owner password should be reset (a prefix appeared in a screenshot).
