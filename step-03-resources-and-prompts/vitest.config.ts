import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd via Miniflare),
// using the same wrangler config we deploy.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  // Only test/ runs in the Workers runtime; test-live/ runs in Node (npm run test:live).
  test: { include: ["test/**/*.test.ts"] },
});
