import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Two test projects:
// - "worker": the Worker in the real Workers runtime (auth, routing, tools/list),
//   with a local D1 for sign-in data.
// - "db": the SQL (migrations, anomalies, business questions) against PGlite,
//   a real Postgres in WebAssembly, in Node. No Neon or network needed.
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(__dirname, "migrations"));
  return {
    test: {
      projects: [
        {
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./wrangler.jsonc" },
              miniflare: {
                bindings: {
                  // Test-only values. Not real secrets: never used outside tests.
                  BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
                  BASE_URL: "http://localhost",
                  DATABASE_URL: "postgresql://test-only:unused@127.0.0.1:1/none",
                  TEST_MIGRATIONS: migrations,
                },
              },
            }),
          ],
          test: { name: "worker", include: ["test/**/*.test.ts"], setupFiles: ["./test/apply-migrations.ts"] },
        },
        {
          test: { name: "db", include: ["test-db/**/*.test.ts"], environment: "node", testTimeout: 30_000 },
        },
      ],
    },
  };
});
