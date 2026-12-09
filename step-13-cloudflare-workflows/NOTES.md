# Step 13: Durable Jobs with Cloudflare Workflows — Notes

**Live MCP URL:** https://learn-mcp-step-13.alizaghaffar.workers.dev/mcp (deployed 7 Dec 2026, version f8421e6f)

## What I built

The step 12 server, plus a **year-end sales report** that runs as a Cloudflare Workflow (`SalesReportWorkflow`, bound as `SALES_REPORT`, named `sales-report-step-13`) inside the same Worker that serves `/mcp`.

| Tool | What it does | Kind |
| --- | --- | --- |
| `start_sales_report` | Records the report in Neon, starts a Workflow run whose id is the report id, answers **at once** | write, any member, not idempotent |
| `get_report_status` | What the run is doing now, or the finished report (totals, best month, top 5 products and customers); without an id, the company's last 5 | read-only |
| `approve_report` | Sends the approval event to a report that is waiting | write, admin only, idempotent |

## The Workflow's steps

```
check starter → read month 1 … read month 12 → compute totals → save report
→ wait for approval (up to 3 days) → re-check rights → publish
```

| Step | What it saves | Why running it twice is safe |
| --- | --- | --- |
| `check starter` | the starter's current role (D1) | only reads |
| `read month N` | that month's orders, units, revenue, per product and per customer | only reads (plus the stage label, which only changes while the report is running) |
| `compute totals` | the report | pure arithmetic on the saved months |
| `save report` | — | sets the same summary again; only from running or waiting |
| `wait for approval` | the approval event | Cloudflare delivers it once to the run |
| `re-check rights` | ok, or why not | only reads D1 |
| `publish` / `record …` | — | only moves a report **forward** from the state it expects (`awaiting_approval` → `published`), so a retry can't publish twice or publish a refused report |

Each database step has 3 retries with a growing pause and a 1-minute limit. A failed step is retried on its own; finished steps are not run again, even after a crash or a redeploy. While it waits for approval, the run is paused and uses no CPU.

Rules I followed (Cloudflare's "rules of Workflows"): nothing lives in variables between steps except what steps return; every step is idempotent; step names are fixed (`read month 3`, not a time or a random value).

## Workflow, Queue or Durable Object?

- **Workflow** (this step): **one** job with ordered steps, a wait for a person, and a status to check.
- **Queue** (step 12): **many** independent pieces (import rows) in any order.
- **Durable Object** (step 11): small per-user state that must always be exactly right (draft, rate limit).

## Tenant isolation and authority at run time

- The report id is also the run id, and it **names the company**: `rpt-<orgId>-<uuid>`. Run ids are global to the Cloudflare account, so `get_report_status` and `approve_report` refuse an id of another company **before looking anything up**, with the same message as a missing report.
- The run's params carry the step 7 **tenant envelope**; the run refuses itself if its id names a different company. Every query goes through the tenant router under row-level security (`reports` has forced RLS, no DELETE).
- **Right before publishing**, the run asks D1 again: is the approver still an admin, and is the starter still a member? If not, it ends as *refused* with the reason. Tested: approver **demoted** between approval and publish (not published), approver not in the company (not published), starter removed before the run (refused at the first step).

## Verified (7 Dec 2026, local)

- `npm run typecheck` passes. `npm test` **263/263**: the 242 from step 12 (three lists updated) plus **21** new:
  - 11 in the Workers runtime, with the **real Workflow engine**: a full run (12 month steps, real totals, wait, publish), the approver demoted before publish, the approver not a member, the starter removed, the approval timing out (expired), **month 3 failing twice and being retried on its own**, a run whose id names another company; and the tools (annotations, another company's id refused, member 403, a future year refused). Database steps get mock results; the role checks use the real local D1.
  - 10 against real Postgres (PGlite): ids, month pages adding up to the whole year, an empty year, isolation of the monthly reads, the row moving only forward and every write safe to repeat, the rights check, and C unable to read, list, change, delete or create A's reports; an enterprise company's report in its own database.

## Live test (7 Dec 2026)

Company "Nazia Ghaffar's company" (I am its admin), seeded with the demo data.

| Client | Start → ready | Approve | Check again | Screenshots |
| --- | --- | --- | --- | --- |
| Claude | report ran month by month ("month 5 of 12" while running), then **awaiting approval**: 169 orders, 2,216 units, PKR 2,934,130, best month July 2026; Claude did **not** approve on its own | published | still published, same totals | claude.png, claude-2.png |
| ChatGPT | same totals, a monthly chart, top 5 products and customers, "Awaiting admin approval" | published | "published", engine status complete | chatgpt.png, chatgpt-2.png, chatgpt-3.png |

Both clients got the same numbers from the same run engine, and neither published without the approval call.

## Known gaps

- The approval waits 3 days, then the report expires; a new report must be started.
- `get_report_status` reports the stage from Neon; if a step fails for good, the engine marks the run *errored* and the tool says the report failed.

## Deploy steps (to do)

1. Neon: branch `step-13` from `step-12` (the `dev` branch was deleted to make room), then `npm run db:migrate-all` (adds `0013_reports`) and `npm run db:setup-connector -- learn-mcp-step-13=neondb learn-mcp-step-13-enterprise=enterprise`.
2. Step 08's two Hyperdrive configs were deleted to make room (see step 08's NOTES).
3. Own D1, KV `SETTINGS-step-13`, queues `order-imports-step-13` and `order-imports-dlq-step-13`, my `BETTER_AUTH_SECRET`, deploy (the Workflow is created on deploy).
4. Sign up, then `db:seed -- <orgId> neondb`.

## Test prompts (Claude and ChatGPT)

1. "Build my company's sales report for 2026, keep checking until it is ready, then show me the totals." → started, then ready and waiting for approval with totals.
2. "Approve it." → approval sent; "Check it again." → published.

## What I would do differently next time

_To fill in._

## Reflection

**Learned:** Workflow steps are durable. Retries and waiting for a manager's approval happen without losing anything.
**Hard:** Remembering the "rules of Workflows" was hard: keep nothing in variables, and keep step names fixed. I kept nothing in variables, kept everything in each step's result, and made the step names fixed.
**Next on my own:** I will read the Cloudflare Workflows docs.
