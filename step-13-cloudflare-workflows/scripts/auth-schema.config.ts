// Used ONLY by the Better Auth CLI to generate the D1 schema
// (npm run auth:schema). It must list the same plugins as src/auth.ts, because
// each plugin adds tables or columns. It never runs in the Worker.
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { DatabaseSync } from "node:sqlite";

export const auth = betterAuth({
  baseURL: "http://localhost:8787",
  // An empty in-memory SQLite (same dialect as D1) so the CLI can diff the schema.
  database: new DatabaseSync(":memory:"),
  disabledPaths: ["/token"],
  emailAndPassword: { enabled: true },
  plugins: [
    jwt({ disableSettingJwtHeader: true }),
    organization({ creatorRole: "admin" }),
    mcp({ resource: "http://localhost:8787/mcp", loginPage: "/sign-in", consentPage: "/consent" }),
    cimd({ fetchClientMetadataResource: fetch, metadataProfile: "mcp-2026-07-28" }),
  ],
});
