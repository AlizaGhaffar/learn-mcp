# Step 12: Background Work with Queues — Notes

**Live MCP URL:** https://learn-mcp-step-12.alizaghaffar.workers.dev/mcp

## What I built

The step 11 server, plus a **bulk order import** that runs in the background on Cloudflare Queues.

| Tool | What it does | Kind |
| --- | --- | --- |
| `bulk_import_orders` | Takes CSV text (`date,customer,product,quantity`), checks the header and size, records the import in Neon, puts the rows on the queue in batches of 50, and answers **at once** with an `import_id` | write, admin only, not idempotent |
| `get_import_status` | Rows imported, rows failed (row number + reason, at most 10 shown), rows waiting, and running / finished / stopped. Without an id: my last 5 imports | read-only |

The same Worker that serves `/mcp` is also the queue's **consumer** (`queue()` in `src/index.ts`). The logic is in `src/imports.ts`, which has no Cloudflare imports so the Node tests run it against real Postgres.

## How it works (plain words)

1. **Producer.** The tool checks what it can check at once (header, at most 1,000 rows, at most 100,000 characters, admin role, rate limit), then **first** records the import in Neon and commits, **then** sends up to 20 messages in one `sendBatch`. Recording first means the consumer can always find the import. If sending fails, the import is marked failed and the tool says nothing was imported.
2. **Message shape:** `{ v: 1, envelope: { orgId, userId, requestId }, importId, batch, rows: [{ row, fields }] }`, built with the step 7 `tenantEnvelope` helper. The consumer checks the shape before trusting any of it.
3. **Consumer, per message:**
   - **re-checks the starter in D1 right now**: still a member? still an admin? If not, the import is marked *stopped* with the reason, and this and every later batch write nothing;
   - opens the company's database through the **tenant router** (shared or enterprise) and runs the batch in **one transaction** with row-level security;
   - the import must exist **in that company** and be started by **that user**, otherwise the message is dropped;
   - each row: validated, then saved with the **same `createOrder` code** as the `create_order` tool, or recorded as failed with a reason a person can fix (no such customer, no such product, bad date, future date, bad quantity).
4. **At least once, so idempotent.** Nothing is "add 1 to a counter":
   - every row gets exactly one result in `import_rows` (primary key company + import + row number), and progress is **counted** from that table;
   - every imported order has a fixed ref, `IMP-<12 chars of the import id>-<row>`, and order refs are unique per company;
   - a redelivered batch skips rows that already have a result; two copies racing hit the unique ref, the loser's transaction rolls back and the queue retries it, and then it skips.
5. **Ack or retry.** A message is acked when it is finished with (written, stopped or dropped). Only errors worth retrying (database unreachable, a racing copy) throw, and the handler calls `retry()` with a growing delay. After 3 retries the queue moves it to the **dead-letter queue**, whose consumer records those rows as failed ("could not be processed after several tries"), so the import still finishes and the user sees which rows to redo.

### Queue settings (`wrangler.jsonc`)

| Setting | Value | Why |
| --- | --- | --- |
| `max_batch_size` | 5 messages | up to 250 rows per consumer call |
| `max_batch_timeout` | 5 s | don't wait long for a full batch |
| `max_retries` | 3, then the DLQ | a broken batch can't retry forever |
| `retry_delay` | 10 s (and 10 × attempt in code) | give Neon time to wake up |
| `max_concurrency` | 2 | a big import can't open many Neon connections at once |

Each step has its **own** queues (`order-imports-step-12`, `order-imports-dlq-step-12`): a queue has only one consumer Worker, so a later step sharing it would steal these messages.

## Queue or Workflow?

A queue fits here because the rows are **many independent pieces**: any batch can run in any order, retry on its own, and fail without stopping the others. A Workflow (step 13) fits **one job with ordered steps**, waits and a status, for example "import, then email a report, then wait for approval".

## Tenant isolation and authority at run time

- No tool takes a company or user; the envelope is built from the verified token.
- The consumer re-checks membership and role in D1 **before every batch**, and checks that the import belongs to the envelope's company and user.
- Tested: a user **removed** mid-import (first 50 rows written, the rest refused, status *stopped*, re-adding her doesn't restart it); a user **demoted** to member mid-import (refused, reason says so); a forged envelope naming another company (dropped, nothing written in either company); another user of the same company can't run or read my import; an enterprise company's import lands in **its** database only; row-level security hides other companies' imports and the app role can't delete imports.

## Verified (6 Dec 2026, local)

- `npm run typecheck` passes. `npm test` **242/242**: the 216 from step 11 (three lists updated for the new tools, migration and tables) plus **26** new:
  - 17 against real Postgres (PGlite): CSV reading and limits, row rules, batching, message checks, good and bad rows, redelivery with no duplicates, a racing copy retried instead of duplicated, out-of-order batches, the 10-failure summary, the dead-letter consumer, removal and demotion mid-import, and four isolation tests;
  - 9 in the Workers runtime: schemas and annotations, member gets 403, header / size / row-count errors answered at once, the rate limit, and the `queue()` handler acking bad messages and **retrying** a batch whose database is unreachable.
- The compatibility date is 2026-12-04, not the creation day: the pinned Workers runtime supports dates up to 2026-12-04 only.

## Live check (6 Dec 2026, deployed version ffa7da88)

Deploy showed the Worker as **Producer for order-imports-step-12**, **Consumer for order-imports-step-12** and **Consumer for order-imports-dlq-step-12**. A script signed up a brand-new test user (an admin of a new, empty company) and called `/mcp`:

- 24 tools, both import tools among them; `get_import_status` with no id: "You haven't started any imports yet."
- A wrong header was refused at once with the exact header to use.
- A 3-row CSV: `bulk_import_orders` answered in **1.7 s** with an import id, state running. Polling every 3 s: running, running, then **finished after about 9 s**: 0 of 3 imported, 3 failed, with reasons (no customer "Quetta Mart" in the empty company, "2026-11-31" not a date, quantity 0). So the real queue delivered the batch to the consumer, which wrote the row results in Neon.
- A non-uuid id is refused by the schema; a random uuid gets "No import with that id was found for you."

## Tested in Claude and ChatGPT (7 Dec 2026)

My company "shada gujri's company" (admin), seeded into `neondb` (184 orders). The same prompt with the 10-row `sample-import.csv` in both clients:

- **Claude** (`claude.png`): started the import, checked it until it finished, and reported **6 of 10 imported, 4 failed** with a table of the failed rows: row 4 no customer "Nobody Ltd", row 5 no product "Gold Bars", row 6 "2026-11-31" not a valid date, row 7 quantity 0 not allowed. It did not guess fixes for the bad rows and offered to re-import only those four once I give the right values.
- **ChatGPT** (`chatgpt.png`): the same result, **6 / 10 imported, 4 failed**, status finished, 0 rows waiting, with the same four reasons, and it warned to retry only the four failed rows to avoid duplicate orders.
- Each run was its own import (its own id), so each created its own 6 orders, as designed.

## Known gaps

- The CSV travels inside the tool call, so it passes through the model's context; that is why it is capped at 1,000 rows. With MCP's File Uploads extension (an experimental draft), `bulk_import_orders` would instead return a pre-signed upload URL to Cloudflare R2 under an `org:<orgId>:imports:<importId>` key, the client would send the file there directly, and the consumer would read the rows from R2. The rest (envelope, re-check, idempotent rows) would stay the same.
- One CSV row is one order with one product. Multi-line orders would need an order reference column and grouping rows by it within a batch.

## Deploy steps (to do)

1. Neon: branch `step-12` from `step-11`, then `npm run db:migrate-all` (adds `0012_imports`) and `npm run db:setup-connector -- learn-mcp-step-12=neondb learn-mcp-step-12-enterprise=enterprise`.
2. `npx wrangler queues create order-imports-step-12` and `npx wrangler queues create order-imports-dlq-step-12`.
3. Own D1 + KV `SETTINGS-step-12`, my `BETTER_AUTH_SECRET`, deploy.
4. Sign up, then `db:seed -- <orgId> neondb` and `embed -- <orgId> standard neondb`.
5. Test in Claude and ChatGPT with `sample-import.csv`.

## Test prompt (Claude and ChatGPT)

Paste the contents of `sample-import.csv` after:

> Import these past orders for my company, then keep checking the import until it finishes and tell me which rows failed and why.

Expected: 6 rows imported, 4 failed (row 4 no such customer, row 5 no such product "Gold Bars", row 6 "2026-11-31" not a date, row 7 quantity 0).

## What I would do differently next time

_To fill in._

## Reflection

**Learned:** A queue message can arrive more than once, so every job must be idempotent.
**Hard:** Each row had to be idempotent, so it is not written again if it arrives again. I also had to give the reason for each failed row.
**Next on my own:** I will read about retries and dead-letter queues in the Cloudflare Queues docs.
