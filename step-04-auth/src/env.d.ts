// Secrets aren't in wrangler.jsonc, so `wrangler types` can't see them.
// Declared here so TypeScript knows they exist. Values come from .dev.vars
// locally and from `npx wrangler secret put BETTER_AUTH_SECRET` in production.
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
  }
}
