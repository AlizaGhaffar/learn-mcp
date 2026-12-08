# Where to look when something breaks (step 17)

Everything below is in the Cloudflare dashboard: **Workers & Pages → learn-mcp-step-17 → Observability**. Logs and traces are on for every request (`observability` in `wrangler.jsonc`).

## What the server writes

| Line | When | Fields | Never |
| --- | --- | --- | --- |
| `audit: "tool_call"` | after every `tools/call` | `org`, `user`, `role`, `request` (the request id), `tool`, `arg_names`, `outcome` (`ok`, `error`, `refused`, `rate_limited`, `confirmation_requested`, `input_required`, `cancelled`, `protocol_error`), `error_type` (`forbidden`, `database`, `tool_input`, `refused:<reason>`, `rate_limited`, `protocol:<code>`), `ms`, `at` | argument values, results, tokens |
| `span: "db.tx"` | each database transaction (company set for row-level security) | `trace` (= request id), `org`, `tool`, `ms`, `ok`, `error_type` | SQL, rows, connection strings |
| `span: "queue.send"` | an order event or an import batch handed to a queue | as above + `attrs.queue`, `attrs.messages` | message bodies |
| `span: "workflow.create"` | a sales-report run started | as above + `attrs.workflow` | report contents |
| `audit: "confirmation_refused"` | a destructive tool's confirmation was refused (step 16) | `org`, `user`, `tool`, `reason` | the token |
| queue consumer lines | each queue message handled | `org`, `queue`, `attempt`, `outcome` | rows |

Errors shown to the model never contain SQL or rows either (`failure()` in `src/server.ts`).

## Where to look

| Symptom | Look here | Query |
| --- | --- | --- |
| "The tool failed" in Claude or ChatGPT | Logs | `audit = "tool_call"` and `outcome = "error"`, then group by `error_type` |
| One user's bad request, start to finish | Logs | `trace = "<request id>"` or `request = "<request id>"`: the tool line plus every span of that request, in order |
| Slow answers | Traces | open the request: Cloudflare's automatic spans (D1, KV, Durable Object, Queue, Workflow, outbound fetch) show which call took the time; our `db.tx` spans show the Postgres transaction |
| Database errors | Logs | `error_type = "database"` or `span = "db.tx"` and `ok = false`; then check Neon (Monitoring) and the Hyperdrive config |
| Sign-in or connect fails | Logs | the `/api/auth/*` invocation lines and their status codes; a 401 on `/mcp` means no or a bad token |
| Imports or events not arriving | Queues → the queue's metrics; Logs | consumer lines with `outcome`, and the dead-letter queue `order-imports-dlq-step-17` |
| A report stuck | Workflows → `sales-report-step-17` | the instance (= report id) shows each step, its retries and the wait for an answer |
| Someone hammering write tools | Logs | `outcome = "rate_limited"` grouped by `user` |
| A confirmation attack | Logs | `audit = "confirmation_refused"` grouped by `reason` (`other_company` is a red flag) |

## Metrics

**Workers & Pages → learn-mcp-step-17 → Metrics**: requests, errors, CPU time and duration percentiles. From the logs, count `audit = "tool_call"` by `tool` (calls per tool), by `outcome` (error rate) and the average of `ms` (time per tool).

## Locally

`npm run dev`, then the same JSON lines print in the terminal. `npx wrangler tail learn-mcp-step-17 --format json` streams the deployed Worker's lines live.
