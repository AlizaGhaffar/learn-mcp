import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Two test projects:
// - "worker": the Worker in the real Workers runtime (auth, routing, tools/list),
//   with a local D1 for sign-in data.
// - "db": the SQL (migrations, anomalies, business questions) against PGlite,
//   a real Postgres in WebAssembly, in Node. No Neon or network needed.
// Worker tests must never reach a real database, so the Hyperdrive binding gets a
// test-only address that nothing listens on (assigned, not defaulted, so a real
// string in .env is never used by tests).
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = "postgresql://test-only:unused@127.0.0.1:1/none";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = "postgresql://test-only:unused@127.0.0.1:1/none";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(__dirname, "migrations"));
  return {
    test: {
      projects: [
        {
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./wrangler.jsonc" },
              // No remote bindings in tests: the AI binding would otherwise open a remote
              // connection that needs a Cloudflare login, which CI doesn't have (and the
              // tests use the deterministic test embedder anyway).
              remoteBindings: false,
              miniflare: {
                bindings: {
                  // Test-only values. Not real secrets: never used outside tests.
                  BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
                  BASE_URL: "http://localhost",
                  TEST_MIGRATIONS: migrations,
                  // Step 20: earlier steps' tests run reports and imports, so a company with no
                  // billing record starts on Business here; the billing tests set plans explicitly.
                  DEFAULT_PLAN: "business",
                  STRIPE_WEBHOOK_SECRET: "whsec_test_only_not_a_real_secret",
                  STRIPE_PRICE_TEAM: "price_testteam",
                  STRIPE_PRICE_BUSINESS: "price_testbusiness",
                },
              },
            }),
          ],
          test: { name: "worker", include: ["test/**/*.test.ts", "tests/tenancy/**/*.worker.test.ts", "tests/widgets/**/*.worker.test.ts", "tests/skills/**/*.worker.test.ts", "tests/durable/**/*.worker.test.ts", "tests/queues/**/*.worker.test.ts", "tests/workflows/**/*.worker.test.ts", "tests/tasks/**/*.worker.test.ts", "tests/events/**/*.worker.test.ts", "tests/security/**/*.worker.test.ts", "tests/evals/**/*.worker.test.ts", "tests/observability/**/*.worker.test.ts", "tests/dashboard/**/*.worker.test.ts", "tests/billing/**/*.worker.test.ts"], setupFiles: ["./test/apply-migrations.ts"] },
        },
        {
          // The React screens, rendered to HTML in Node (no browser): see test-widgets/.
          oxc: { jsx: { runtime: "automatic" as const } }, // Vite 8 transforms JSX with oxc
          test: { name: "widgets", include: ["test-widgets/**/*.test.tsx"], environment: "node" },
        },
        {
          test: { name: "db", include: ["test-db/**/*.test.ts", "tests/tenancy/**/*.db.test.ts", "tests/widgets/**/*.db.test.ts", "tests/skills/**/*.db.test.ts", "tests/queues/**/*.db.test.ts", "tests/workflows/**/*.db.test.ts", "tests/tasks/**/*.db.test.ts", "tests/events/**/*.db.test.ts", "tests/security/**/*.node.test.ts", "tests/evals/**/*.node.test.ts", "tests/observability/**/*.node.test.ts", "tests/dashboard/**/*.node.test.ts", "tests/dashboard/**/*.db.test.ts", "tests/billing/**/*.node.test.ts", "tests/billing/**/*.db.test.ts"], environment: "node", testTimeout: 30_000 },
        },
      ],
    },
  };
});
