import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Create Better Auth's tables in the test D1 before any test runs.
// applyD1Migrations is idempotent, so it is safe in every test file.
await applyD1Migrations(env.DB, (env as unknown as { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] }).TEST_MIGRATIONS);
