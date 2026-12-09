# Step 14: Long-Running Work with Tasks — Notes

**Live MCP URL:** https://learn-mcp-step-14.alizaghaffar.workers.dev/mcp (deployed 8 Dec 2026, version fea008bd)

## What I built

The step 13 server, with its sales-report Workflow exposed through the **MCP Tasks extension** (`io.modelcontextprotocol/tasks`, the 2026-07-28 version from SEP-2663), plus a fallback for clients that don't support Tasks yet.

| Call | What happens |
| --- | --- |
| `generate_sales_report` (client **declares** Tasks) | Records the report, starts the Workflow, answers at once with `resultType: "task"`, a `taskId` (= report id = Workflow instance id), `status: "working"`, `pollIntervalMs` 3000 |
| `tasks/get` | Reads the report row (and the engine's status) and returns the task: `working` (the stage as `statusMessage`, e.g. "reading orders, month 5 of 18"), `input_required` (a form), `completed` (the report as the tool result), `failed` or `cancelled` |
| `tasks/update` | The starter's answer to the form, sent to the run as an event |
| `tasks/cancel` | Terminates the Workflow run and records why |
| `generate_sales_report` (client **doesn't** declare Tasks) | A plain tool: starts the same run, returns a report id and the **TaskStatus** screen |
| `confirm_sales_report`, `cancel_sales_report` | The fallback for the form and for cancel |
| `start_sales_report`, `get_report_status`, `approve_report` | Step 13's tools, unchanged, still the fallback |

A report now covers **1 to 24 whole months** from a first month (`from: "2025-07", months: 18`). A report of **more than 12 months** asks first: the run waits (`step.waitForEvent`, up to a day) and the task shows `input_required` with an elicitation form ("This report covers 18 months of orders (2025-07 to 2026-12)… Build it?").

The SDK (`@modelcontextprotocol/server` 2.4.0) has no Tasks support, so `src/tasks.ts` answers these calls in the Worker **after** the auth gate and before the SDK, with the request's verified tenant. The server advertises the extension in `server/discover` (`capabilities.extensions`).

## How the state works (no memory)

- The task handle is the report id `rpt-<orgId>-<uuid>`, which is also the Workflow instance id. Any copy of the stateless Worker can answer for any task: the state is in the Workflow engine and the company's `reports` row.
- The row is written **before** the run is created, so `tasks/get` resolves for the id as soon as the client has it (a MUST in the spec).
- A completed task's result is built only from the saved report, so it never changes between polls (publishing later doesn't change it).

## Tenant isolation and authority at run time

- `tasks/get`, `tasks/update` and `tasks/cancel` refuse another company's task id with the **same** "Task not found" error as a missing one, before any lookup (the company is in the id), and row-level security hides the rest. Tested through `/mcp` with real sign-in.
- Only the person who started the report can answer its question (tested: a colleague in the same company is refused and nothing is sent). The run checks again that the answer is the starter's own.
- **Removed while waiting:** right after the answer arrives, the run asks D1 again whether the starter is still a member. Tested: the starter is removed during the wait → the task ends **cancelled** with "removed from the company while it waited for their answer", and no month is read.
- Cancel: the starter, or a company admin. Tested: a plain member can't cancel someone else's report.

## Shared Neon branch (free plan)

The free plan allows 10 Neon branches and all 10 are in use (a chain `step-05 → … → step-13`, and Neon can't delete a branch that has children). So **step 14 uses the `step-13` branch**. Step 14 adds **no migration** (the period lives in the report's `summary` and the stage; the `reports` table is unchanged), so step 13 keeps working on the same data. Step 9 was retired to free two Hyperdrive configs (see step 9's NOTES).

## Verified (7 Dec 2026, local)

- `npm run typecheck` passes.
- `npm test` **293/293**: the 263 from step 13 (two tool lists updated) plus **30** new:
  - 15 in the Workers runtime with the **real Workflow engine**: the extension in `server/discover`; `-32021` without the capability; another company's id "not found" for get/update/cancel; a 401 without a token; bad periods never become tasks; `tasks/result` → method not found; the fallback tools' annotations; an 18-month run → `input_required` → `tasks/update` yes → all 18 months read; **starter removed while waiting → cancelled**; an answer from someone else refused by the run; a colleague's `tasks/update` refused; a "no" cancels; no answer in a day → expired; **`tasks/cancel` terminates the Workflow run** and `tasks/get` then says cancelled; a member can't cancel.
  - 10 against real Postgres (PGlite): month arithmetic, the period rules, 18 month-pages = one whole-period query, each row state as a task, the row written before the run, a failed start marked failed, company C can't read A's task.
  - 5 for the TaskStatus screen.

## Live test (8 Dec 2026)

Company "adeel hussain's company" (I am its admin), seeded with the demo data (184 orders). Prompt: an 18-month report from 2025-07.

| Client | What happened | Screenshots |
| --- | --- | --- |
| Claude | Called `generate_sales_report` as a **plain tool** and showed the **TaskStatus** screen. The report asked to confirm 18 months; Claude asked me, I said yes, and it confirmed (`confirm_sales_report`) and followed it with `get_report_status`. Ready: 184 orders, 2,405 units, PKR 3,202,740, best month July 2026. It did **not** approve publishing on its own. | claude.png, claude-2.png |
| ChatGPT | The same: the TaskStatus screen, a confirmation form ("Generate July 2025 – December 2026?"), then the same totals, top 5 products and customers. It asked before approving publishing. | chatgpt.png, chatgpt-2.png, chatgpt-3.png |

Both clients got the same numbers for the same period.

## Client support for Tasks

- Neither client used the Tasks protocol in this test: both called `generate_sales_report` **without** declaring `io.modelcontextprotocol/tasks`, so they got the plain tool and used the fallback tools (`confirm_sales_report`, `get_report_status`). That is the designed fallback, and it worked in both.
- The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) showed no Tasks support for Claude, ChatGPT or the MCP Inspector when I checked (8 Dec 2026). The step README says Tasks is rolling out in Claude for Pro, Max and Ultra plans; my account did not use it.
- The Tasks path itself (task handle, `tasks/get` with `input_required`, `tasks/update`, `tasks/cancel`) is verified by the tests above, against the real Workflow engine, not yet by a live client.

## Test prompts

1. "Generate my company's sales report from 2025-07 for 18 months, keep checking until it is ready, and show me the totals." → asks to confirm 18 months → yes → report.
2. "Start a 3-month report from 2026-09, then cancel it." → cancelled.

## What I would do differently next time

_To fill in._

## Reflection

**Learned:** MCP Tasks are for long-running work, and they need a fallback too.
**Hard:** If the user is removed while the task waits in input_required, the task must be cancelled. When the user is removed, the task is put into the cancelled state.
**Next on my own:** I will read about Tasks in the MCP spec.
