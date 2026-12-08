import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Three test projects:
// - "worker": the Worker in the real Workers runtime (auth, tools/list, billing gate, the
//   Durable Object), with a local D1 for sign-in data.
// - "widgets": the React screens rendered to HTML in Node.
// - "db": the SQL (migrations, row-level security, cross-tenant matrix, purchasing) against
//   PGlite, a real Postgres in WebAssembly. No Neon or network needed.
// Worker tests must never reach a real database, so the Hyperdrive binding gets a test-only
// address that nothing listens on (assigned, not defaulted, so a real string in .env is never used).
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = "postgresql://test-only:unused@127.0.0.1:1/none";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    test: {
      projects: [
        {
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./wrangler.jsonc" },
              remoteBindings: false,
              miniflare: {
                bindings: {
                  // Test-only values. Not real secrets: never used outside tests.
                  BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
                  BASE_URL: "http://localhost",
                  TEST_MIGRATIONS: migrations,
                  DEFAULT_PLAN: "free",
                  STRIPE_WEBHOOK_SECRET: "whsec_test_only_not_a_real_secret",
                  STRIPE_PRICE_TEAM: "price_testteam",
                  STRIPE_PRICE_BUSINESS: "price_testbusiness",
                },
              },
            }),
          ],
          test: { name: "worker", include: ["test/**/*.test.ts"], testTimeout: 30_000, setupFiles: ["./test/apply-migrations.ts"] },
        },
        {
          oxc: { jsx: { runtime: "automatic" as const } }, // Vite 8 transforms JSX with oxc
          test: { name: "widgets", include: ["test-widgets/**/*.test.tsx"], environment: "node" },
        },
        {
          test: { name: "db", include: ["test-db/**/*.test.ts"], environment: "node", testTimeout: 30_000 },
        },
      ],
    },
  };
});
