# Changelog

## 1.1.0 (8 Dec 2026, step 19)

- New read-only tool show_dashboard: an intent-driven dashboard composed by the model from approved panels (kpis, trend, breakdown, recent_orders, forecast), filled with the company's live data.
- Widget library (KpiCard, BarList, ColumnChart, DataTable) and the dashboard screen ui://stockroom/dashboard.html.
- The monthly-sales-review skill uses the dashboard. 20-intent eval set (evals/dashboard.json).
- No database migration.

## 1.0.0 (8 Dec 2026, step 18)

- First release with separate **staging** and **production** environments: own Worker, sign-in database, Neon database, KV, queues, Workflow and Durable Objects each.
- CI/CD: tests on every push; on main, deploy to staging, then a live cross-tenant check (`npm run test:staging`) and the tool-selection eval gate, then production after a manual approval.
- No database migration in this release (staging gets every migration up to 0013 in its own database).
