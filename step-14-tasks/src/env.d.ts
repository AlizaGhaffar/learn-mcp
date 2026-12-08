// Secrets aren't in wrangler.jsonc, so `wrangler types` can't see them.
// Declared here so TypeScript knows they exist. Values come from .dev.vars
// (or .env) locally, and from `npx wrangler secret put <NAME>` in production.
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
  }
}
