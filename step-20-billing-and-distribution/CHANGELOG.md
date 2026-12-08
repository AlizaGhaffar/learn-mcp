# Changelog

## 1.2.0 (9 Dec 2026, step 20)

- Plans per company: Free (300 units a month), Team ($29, 5,000 units, reports and imports), Business ($99, 25,000). Checked at the start of every tool call; usage counted in the company's Durable Object.
- New tools: get_my_plan (with the ui://stockroom/my-plan.html screen, no checkout inside) and upgrade_plan (Stripe Checkout in test mode through URL-mode elicitation, link fallback; owners and admins only).
- start_sales_report asks the user to confirm first, stating the share of the monthly units it uses.
- POST /stripe/webhook: signature checked, company confirmed by its own rows under row-level security, each event once, older events ignored.
- Reports and imports re-check the plan at run time, so a cancellation stops queued work.
- Public pages: /pricing, /privacy, /terms (drafts), /billing/success, /billing/cancel.
- Fix: the queue consumer matched queue names hard-coded for step 17, so in steps 18 and 19 event messages went to the import consumer. Now matched by prefix.
- **Migration 0014_billing** (plans, company_billing, checkout_sessions, stripe_events): run `npm run db:migrate-all` before deploying.

## 1.1.0 (8 Dec 2026, step 19)

- New read-only tool show_dashboard: an intent-driven dashboard composed by the model from approved panels (kpis, trend, breakdown, recent_orders, forecast), filled with the company's live data.
- Widget library (KpiCard, BarList, ColumnChart, DataTable) and the dashboard screen ui://stockroom/dashboard.html.
- The monthly-sales-review skill uses the dashboard. 20-intent eval set (evals/dashboard.json).
- No database migration.

## 1.0.0 (8 Dec 2026, step 18)

- First release with separate **staging** and **production** environments: own Worker, sign-in database, Neon database, KV, queues, Workflow and Durable Objects each.
- CI/CD: tests on every push; on main, deploy to staging, then a live cross-tenant check (`npm run test:staging`) and the tool-selection eval gate, then production after a manual approval.
- No database migration in this release (staging gets every migration up to 0013 in its own database).
