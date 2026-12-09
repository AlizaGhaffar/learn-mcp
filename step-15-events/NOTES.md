# Step 15: Events — Notes

**Live MCP URL:** https://learn-mcp-step-15.alizaghaffar.workers.dev/mcp (deployed 8 Dec 2026, version 8b2ab490)

**Defence video (milestone 4, steps 11–15):** https://youtu.be/Zn9Q9QoHc5Q

## What I built

The step 14 server plus the **MCP Events extension** (`io.modelcontextprotocol/events`, SEP-3415), with **poll** delivery, and a fallback for clients without it.

| Event | When | Payload (small, no contact details) |
| --- | --- | --- |
| `order.created` | `create_order` or `submit_draft` saved an order | `order_ref`, `total`, `currency`, `customer` (name) |
| `sales.threshold_reached` | this month's sales passed the company's `sales_threshold` (set with `update_company_settings`) | `month`, `total`, `threshold`, `currency`; once per month and threshold |

```
create_order / submit_draft ──send──▶ Queue events-step-15 ──▶ consumer
   (the tool never waits for a client)                         │ re-checks the user is still a member
                                                               │ appends order.created to the COMPANY's log
                                                               │ reads this month's total (row-level security)
                                                               ▼ above the threshold: sales.threshold_reached
events/poll, list_recent_events ◀── the company's log: Durable Object org:<orgId>:company
```

| Call | What it does |
| --- | --- |
| `events/list` | Both events with their payload schemas, `delivery: ["poll"]` |
| `events/poll` | `{ name, cursor }`: `cursor: null` = "from now"; returns `events`, a new `cursor`, `hasMore`, `truncated`, `nextPollMs` 15000 |
| `events/stream`, `events/subscribe` | `-32026` Unsupported: this stateless JSON server can't hold a stream open or keep webhook secrets, so poll only |
| `subscribe_events` (tool) | Which events **this user** wants (kept in the user's own `UserState` object) |
| `list_recent_events` (tool) | The fallback: the company's latest events the user subscribed to, newest first, plus the last threshold sent |

**From an event to a task or a widget:** `sales.threshold_reached`'s description and `list_recent_events` tell the model to offer a report (`generate_sales_report`, step 14's task) or the sales chart (`get_sales_summary`, step 9's widget). Example: "Any news in my company?" → "December sales passed PKR 500,000" → "Want the report?" → the report task.

## Deduplication

Each event's id is built from what it is about: `evt-order-<orgId>-<order_ref>`, `evt-threshold-<orgId>-<month>-<threshold>`. A queue retry (delivery is at least once) or a second delivery makes the **same** id, and the log keeps one copy. Tested: the same event appended twice is kept once and polled once; a message processed twice adds nothing the second time; a second order in the month doesn't send the threshold again.

## Tenant isolation

- The log is a Durable Object named from the **verified** company (`org:<orgId>:company`, a tenant helper); `events/poll` and `list_recent_events` read only the caller's own company's object. The cursor is only a position in that log, so it can't reach another company.
- Every queue message carries the tenant envelope; the consumer re-checks the user's membership before writing, and reads the month total through the tenant router under row-level security.
- Subscriptions are per user (`org:<orgId>:user:<userId>`).
- Tested: B's `events/poll` and `list_recent_events` never show A's event while A sees it; A turning events off changes nothing for B; C's extra order never counts toward A's month total (PGlite).

## Shared resources (free plan)

**Sign-in keys (fixed 8 Dec 2026):** the shared sign-in database held ONE token-signing key, sealed with step 14's secret, so this step (with its own secret) could not sign tokens and Claude could not finish connecting. Now each Worker keeps its own keys in `worker_jwks` (migration `0002_worker_jwks.sql`, `src/jwks-store.ts`), sealed with its own secret. Step 14 is unchanged.

Like step 14, this step uses the `step-13` Neon branch, **step 14's two Hyperdrive configs** and **step 14's sign-in database** (D1). A config or a D1 database can be bound by several Workers; each step's tokens are still only valid on its own `/mcp` (the audience is checked). So no new branch, Hyperdrive or D1, and no new sign-up or seed: the step 14 account and company work here. No Neon migration.

## Verified (8 Dec 2026, local)

- `npm run typecheck` passes. `npm test` **303/303**: the 293 from step 14 (one tool list updated) plus **10** new (8 in the Workers runtime with a real Durable Object, 2 on PGlite).

## Live test and client support (8 Dec 2026)

Company "adeel hussain's company" (I am its admin), signed in with the step 14 account.

| Client | What happened | Screenshots |
| --- | --- | --- |
| Claude | "Create an order for Quetta Mart: 2 Cooking Oil 5L." saved **SO-20261208-6B17** (PKR 6,600). "Any new events in my company?" called `list_recent_events`: one `order.created` for SO-20261208-6B17, no threshold event. | claude.png, claude-2.png |
| ChatGPT | "Any new events in my company?" found the same `order.created` event (SO-20261208-6B17, PKR 6,600). | chatgpt.png |

- Neither client used the Events protocol (`events/poll`): both used the fallback tool `list_recent_events`, as designed. The poll path is verified by the tests above, not yet by a live client.
- The event went order → queue → consumer → the company's log and came back in a later request, so the background path works live.

## Test prompts

1. "Create an order for Quetta Mart: 2 Cooking Oil 5L." then "Any new events in my company?" → `order.created` for that order.
2. "Set the sales threshold to 100000." then another order → `sales.threshold_reached` for this month.

## What I would do differently next time

_To fill in._

## Reflection

**Learned:** Events, like order.created, are delivered by polling.
**Hard:** D1 had only one signing key, sealed with step 14's secret, so Claude could not connect. I separated the signing key from step 14's secret so that Claude could connect.
**Next on my own:** I will read about JWT signing keys and key rotation.
