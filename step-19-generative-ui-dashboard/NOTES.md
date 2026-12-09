# Step 19: Generative UI Dashboard — Notes

**Live MCP URL:** https://learn-mcp-step-19.alizaghaffar.workers.dev/mcp

## What I built

The step 18 server plus an **intent-driven sales dashboard**. The user asks in plain words ("how did we do last quarter?", "forecast the next 3 months") and the model composes the screen.

- **`show_dashboard`** (`src/dashboard.ts`, registered in `src/server.ts`): the model picks a title, a period and **1 to 5 panels** from a fixed menu. The menu has `kpis` (revenue, orders, units and average order, each against the previous period of the same length), `trend` (revenue per month), `breakdown` (top products or customers), `recent_orders` and `forecast` (a straight-line trend of the last 12 complete months, 1 to 6 months ahead).
- This is the book's **"approved parts"** kind of generative UI (lesson 20.10). The model decides *what* to show and in what order. It never writes SQL, HTML or data: each panel type maps to one fixed query, and the zod schema (a discriminated union) refuses anything else.
- **Widget library** (`widgets/library.tsx`): `KpiCard`, `BarList`, `ColumnChart` and `DataTable`, all with the same props shape (title, currency, data) and the host's theme. The dashboard screen (`widgets/dashboard.tsx`, `ui://stockroom/dashboard.html`) draws the chosen panels with them. The form (order form) and report (task status) screens from earlier steps stay as they were.
- **Skill:** `monthly-sales-review` now calls `show_dashboard` once (kpis, top products, top customers, latest orders) instead of three charts and a table.
- **Routing in the descriptions:** `show_dashboard` is for an overview, a comparison, a forecast or several views at once. One regroupable chart stays `get_sales_summary`, browsing orders stays `list_orders`, and entering an order stays `open_order_form`.

### Ten intents and what they need

| # | The user says | Tool | Panels / screen |
| --- | --- | --- | --- |
| 1 | How did we do last quarter? | `show_dashboard` | kpis (+ trend) |
| 2 | Show me last quarter's sales forecast | `show_dashboard` | forecast (+ kpis) |
| 3 | How is this year going vs before? | `show_dashboard` | kpis, trend |
| 4 | Who are our top customers this year? | `show_dashboard` | breakdown by customer (+ kpis) |
| 5 | Board meeting: trend and top 5 products | `show_dashboard` | trend, breakdown by product |
| 6 | Run the monthly sales review for November | skill → `show_dashboard` | kpis, breakdowns, recent_orders |
| 7 | Revenue by product as a chart I can regroup | `get_sales_summary` | sales chart |
| 8 | Show me Quetta Mart's orders | `list_orders` | orders table |
| 9 | I need to enter a new order | `open_order_form` | order form |
| 10 | Generate a 6-month sales report | `generate_sales_report` | report status (a Task) |

## Tenant isolation

The company comes **only from the verified token** (`tenant.orgId`); `show_dashboard`'s input has no company or user field, and a test checks that. All panels are built in one `forTenant()` transaction, so row-level security filters every row as well. `tests/dashboard/dashboard.db.test.ts` (PGlite, as the connector role) proves three things: a huge order that exists only in company B changes B's dashboard and never A's; an empty company gets empty panels; and even with the *wrong* company id passed on purpose, RLS returns only the transaction's company. The HTML of the screen is the same for everyone; the data arrives with the tool result.

## Evals

`evals/dashboard.json` has **20 intents**, each with the expected first tool, its widget and, for `show_dashboard`, the panels that must be in the screen. 14 go to the dashboard and 6 check it doesn't take over other tools' jobs. The grader (`evals/grade.ts`) now also checks `expected_panels`, and that is unit-tested. Run them with `npm run evals -- --set evals/dashboard.json` (paid, not run). The manual pass in Claude and ChatGPT is below.

## Verified (8 Dec 2026, local)

- `npm run typecheck` passes. `npm test` **355/355**: the 335 from step 18 plus **20** new: 14 for the dashboard (periods, forecast maths, the allowed input, the text, live data on Postgres, isolation), 4 for the screen, 2 for the panel grading, and the updated screen and annotation lists. `npm run eval:retrieval -- --ci` is OK.

## Shared resources (free plan)

Like steps 14 to 18: the `step-13` Neon branch (no new branch; all 10 are used), step 14's Hyperdrive configs and sign-in database. Own KV, queues (`*-step-19`) and Workflow (`sales-report-step-19`). No Neon migration: the dashboard reads the existing tables.

## Live test

Tested on 8 Dec 2026 against the deployed Worker, with the "Stockroom 19" connector signed in to **faiza imran's company** (an admin account whose company has **no orders**, so every panel is empty by design).

- **ChatGPT** (`chatgpt.png`, `chatgpt-2.png`): "How did we do last quarter? Give me the big picture." → ChatGPT called **`show_dashboard`** and the dashboard screen opened ("Last quarter at a glance", 1 Jul to 30 Sep 2026) with KPI cards, revenue by month, top products and top customers. The empty company shows the empty states ("No sales in this period", "no earlier data") instead of an error, and ChatGPT's text says plainly there were no recorded sales, without inventing figures.
- **Claude** (`claude.png`): "Use the skill monthly-sales-review. How did we do last quarter? Give me the big picture." → Claude read the skill and called **`show_dashboard`** once, as the skill says, titled "Q3 2026 sales review" (1 Jul to 30 Sep 2026) with kpis, revenue by month, top products, top customers and latest orders. Empty states again, because the company has no orders. It then added one `get_sales_summary` by product.
- **Claude without naming the skill** (`claude-2.png`): the plain question → Claude called `get_sales_summary` three times instead of `show_dashboard`. Correct numbers (all zero), but the old fixed chart, not the composed dashboard. Claude then looked at my *other* Stockroom connectors (steps 9, 17, 18) for data, because several were enabled at once.
- **Forecast in Claude:** with several connectors on, Claude answered "Forecast our revenue for the next 3 months" from the step 9 connector's data and its own maths, not from `show_dashboard`'s forecast panel.

**What I learned:** ChatGPT routed the plain question to the dashboard; Claude did when pointed at the skill, which shows the skill's procedure steering the choice. Having many near-identical Stockroom connectors enabled confuses Claude's tool choice. For a clean retest: turn off the other Stockroom connectors and reconnect "Stockroom 19" with an account whose company has orders.

## Where generative UI worked, and where a fixed UI is better

- **Worked:** one question gave one screen with exactly the panels that answer it (ChatGPT picked kpis, trend and both breakdowns for "the big picture"). Empty data degrades to clear empty states, and the text result carries the same numbers, so the answer stays honest even without the screen.
- **Fixed UI is better** for jobs with one clear shape: entering an order (`open_order_form`), paging through orders (`list_orders`) and a chart the user wants to regroup with buttons (`get_sales_summary`). Those screens don't need the model to compose anything, and a fixed screen is faster and more predictable.
- **Risk seen live:** when a fixed tool (`get_sales_summary`) can also answer an overview question, a model may pick it instead of the dashboard (Claude did). Tool descriptions steer the choice but don't guarantee it, which is why the 20-intent eval set exists.

## Fix after the live test

The queue consumer matched queue names hard-coded for step 17 (`events-step-17`, `order-imports-dlq-step-17`), so in this step event messages went to the import consumer and were dropped. Now matched by prefix (`src/index.ts`), and the queue tests use this step's names. Found while building step 20.

## Reflection

**Learned:** In the dashboard the model picks the panels that match the question; it does not show the whole dashboard.
**Hard:** Without the skill, Claude ran the old chart tool instead of the new dashboard. I wrote the tool description and the skill so that Claude picks the new dashboard.
**Next on my own:** I will reread the principles for writing tool and skill descriptions.
