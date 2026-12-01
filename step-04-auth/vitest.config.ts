import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd via Miniflare),
// using the same wrangler config we deploy, with a local D1 and KV.
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(__dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            // Test-only values. Not a real secret: never used outside tests.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            BASE_URL: "http://localhost",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    // Only test/ runs in the Workers runtime; test-live/ runs in Node (npm run test:live).
    test: { include: ["test/**/*.test.ts"], setupFiles: ["./test/apply-migrations.ts"] },
  };
});
