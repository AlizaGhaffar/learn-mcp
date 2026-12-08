# Changelog

## 1.0.0 (8 Dec 2026, step 18)

- First release with separate **staging** and **production** environments: own Worker, sign-in database, Neon database, KV, queues, Workflow and Durable Objects each.
- CI/CD: tests on every push; on main, deploy to staging, then a live cross-tenant check (`npm run test:staging`) and the tool-selection eval gate, then production after a manual approval.
- No database migration in this release (staging gets every migration up to 0013 in its own database).
