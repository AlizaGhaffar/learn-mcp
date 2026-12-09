# Step 17: Testing and Observability — Notes

**Live MCP URL:** https://learn-mcp-step-17.alizaghaffar.workers.dev/mcp (deployed 8 Dec 2026, version 1a5b5c38)

## What I built

The step 16 server, with its tests run in CI, a tool-selection eval set, and structured logs and traces. Where to look when something breaks: [OBSERVABILITY.md](OBSERVABILITY.md). The threat model from step 16 is kept in [SECURITY.md](SECURITY.md).

### Tests (`npm test`, 335)

| Kind | What it catches that the others don't | Where |
| --- | --- | --- |
| **Unit** (Node) | Logic errors in one function, fast: the confirmation seal, the event ids, the report periods, the eval grader, spans | `tests/**/*.node.test.ts`, `tests/**/*.db.test.ts`, `test-db/` |
| **Database** (real Postgres in WebAssembly, PGlite) | SQL and row-level security mistakes: the migrations, 1NF to 3NF, each company sees only its rows | `test-db/`, `tests/**/*.db.test.ts` |
| **Integration over MCP** (Workers runtime) | Wiring: real sign-in (OAuth), `tools/list`, tool calls, Durable Objects, Queues, Workflows, Tasks, Events, confirmations, logs | `test/`, `tests/**/*.worker.test.ts` |
| **Isolation** | One company or user seeing or changing another's data | `tests/tenancy/` (both runtimes), plus the isolation cases in every later folder |
| **Widgets** | A screen that renders wrong from a tool result | `test-widgets/` |
| **Evals** (a real model) | The model picking the wrong tool, or no tool, for a realistic prompt: something no code test can see | `evals/` |

### CI

`.github/workflows/step-17-tests.yml` runs on every push that touches this step: type-check, then the **cross-tenant suite** on its own, then all tests, then the step 8 retrieval question set. No secrets needed (the worker tests use a local D1 and never reach Neon).

### Evals (`evals/`)

- `tool-selection.json`: **30 prompts** from a sales manager (admin) and sales staff, each with the expected first tool, key arguments and widget. A test checks every tool named there really exists in `tools/list` and each widget tool points at its screen, so a renamed tool fails CI.
- `npm run evals` (`scripts/run-evals.ts`): signs up a **throwaway eval user** through the real OAuth flow (random email and password, never stored, its own empty company, so the writes in the set touch no real company), sends each prompt to the Claude API with this server attached through the **MCP connector**, grades the tools it called (`evals/grade.ts`, unit-tested) and writes `evals/results/automated-<date>.md`. It needs Claude API credentials and costs a little per run.
- `evals/results/manual.md`: a manual pass of 10 of the prompts in Claude and ChatGPT.

### Observability

- **One JSON line per tool call** (tool, user, company, role, request id, argument names, outcome, `error_type`, duration). Never argument values, results or tokens. Tested.
- **Spans** (`src/trace.ts`) around every database transaction (`db.tx`), queue send (`queue.send`) and Workflow start (`workflow.create`), tied to the request id through AsyncLocalStorage, logging only the error's kind. Tested.
- **Workers Logs and automatic traces** on for every request (`observability` in `wrangler.jsonc`).

## Shared resources (free plan)

Like steps 14 to 16: the `step-13` Neon branch (no new branch: all 10 free branches are used), step 14's two Hyperdrive configs, and step 14's sign-in database with this Worker's own sign-in keys. Own KV namespace, queues (`order-imports-step-17`, its DLQ, `events-step-17`) and Workflow (`sales-report-step-17`). No Neon migration.

## Verified (8 Dec 2026, local)

- `npm run typecheck` passes. `npm test` **335/335**: the 321 from step 16 plus **14** new (7 for the eval set and grader, 7 for logs and spans). `npm run eval:retrieval -- --ci`: 9/10 found, 2/2 abstentions, not below the baseline.

## Live test

8 Dec 2026, connector **Stockroom 17**, signed in with the step 14 account.

- **Manual pass** ([evals/results/manual.md](evals/results/manual.md)): Both clients picked the expected tool first on **10/10** prompts. E27 returned no events in Claude even though an order was saved today: that order went through the step 15 server, and events are kept per Worker, so step 17 correctly had none. Screenshots: [claude.png](claude.png), [claude-2.png](claude-2.png), [chatgpt.png](chatgpt.png), [chatgpt-2.png](chatgpt-2.png). CI: [ci.png](ci.png) (run #1 failed, run #2 green after the fix).
- **CI, first run failed.** In CI the worker tests stopped with an error after about 40 seconds. The cause: the `AI` binding is remote-only, so the test runtime tried to open a remote connection to Cloudflare. That works on my machine (Wrangler is signed in) but not in CI, which has no Cloudflare login. Fix: `remoteBindings: false` in `vitest.config.ts`. The tests never call Workers AI anyway (they use the test embedder). Checked on a clean clone with an invalid Cloudflare token: the old config errors, and the new one passes all 335 tests plus the retrieval set. This was a lesson in why CI matters: "passes on my machine" had hidden a dependency on my login.
- **Logs** ([logs.png](logs.png)): a live `"audit": "tool_call"` line in Workers Observability for a `search_sales_policy` call, with the tool, the user, the company, the role, the request id and the argument *names* (`question`), and no values.
- **Automated evals** (`npm run evals`): not run, because they need paid Claude API credits. The script, the grader and its tests are in place.

## Architecture check

[ARCHITECTURE.md](ARCHITECTURE.md) lists eight boundaries (A1 to A8), proposed from what the code does today: only `src/postgres.ts` imports the database driver, only the entry points get a connection, only `forTenant` opens a transaction and calls `set_config`, only the tenant helpers build `org:` names, only `src/user-state.ts` names Durable Objects, only the auth, sign-in and confirmation code read secrets, no tool input has an `orgId` or `userId` field, and widgets never import server code. `scripts/check-architecture.sh` (`npm run check:architecture`) searches `src/` and `widgets/` for each rule, and runs in CI before the type-check (`.github/workflows/step-17-tests.yml`). It fails, rather than passes, when a folder is missing or a search errors.

On the code as it is, it passes. Then, on purpose and without committing, I added `import pg from "pg";` to the top of `src/sales.ts` (a tool module). The check printed:

```
FAIL A1 (only the connection module imports the database driver): src/sales.ts:1: import pg from "pg";
Architecture check FAILED. Fix the code, or change the rule in ARCHITECTURE.md first, in its own commit.
```

and exited with 1, so CI would block the change even though every test still passes. I removed the line and it passed again. What it can't catch (a text search, so dynamic imports, names joined from strings, and logic errors inside the allowed files) is listed in ARCHITECTURE.md.

## What I would do differently next time

_To fill in._

## Reflection

**Learned:** Tests and evals are different things. Logs and traces show what happened in production.
**Hard:** CI failed the first time because the AI binding only runs remotely. The automated eval needed a paid API. I set remoteBindings: false in vitest.config.ts, because the tests use the test embedder, not Workers AI.
**Next on my own:** I will read the Cloudflare Workers observability docs.
