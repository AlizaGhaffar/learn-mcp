# Architecture boundaries (step 17)

These are the server's boundaries: which module alone may do each risky thing. They were proposed from what the code does today (book lesson [15.10 Architecture is the control](https://agentfactory.panaversity.org/building-ai-workers/code-review/architecture-is-the-control/)), and each one is enforced by `scripts/check-architecture.sh`, which runs in CI on every push (`.github/workflows/step-17-tests.yml`) and locally with `npm run check:architecture`.

A rule and the code it governs are never changed in the same commit. An agent may propose a new or changed rule, but the rule changes first, on its own, and the code follows.

| # | Rule | Only these files may | Why |
| --- | --- | --- | --- |
| A1 | Only the connection module imports the database driver | `src/postgres.ts` imports `pg` (or any Postgres driver) | A tool that opens its own connection skips the tenant transaction and row-level security's company setting |
| A2 | Only the Worker's entry points get a database connection | `src/index.ts` and `src/report-workflow.ts` import `./postgres` | Tools receive a connection that is already scoped; they never make one |
| A3 | Only the tenant transaction helper opens a transaction and sets the company | `src/orders.ts` (`forTenant`) runs `BEGIN` or `set_config(...)` | One place sets `app.tenant_id` per transaction, from the verified token, so no query can run with the wrong company |
| A4 | Only the tenant helpers build company-prefixed names | `src/tenant-keys.ts` writes `` `org:...` `` names | KV keys, Durable Object names and cache keys always start with the verified company |
| A5 | Only the per-user state module turns a name into a Durable Object | `src/user-state.ts` calls `idFromName` or `getByName` | Objects are always named by A4's helpers, never from tool input |
| A6 | Only the auth, sign-in and confirmation code read secrets | `src/auth.ts`, `src/pages.ts`, `src/server.ts` (confirmation key) read `env.*SECRET*` or `env.*_KEY` | Fewer places that can log or leak a secret |
| A7 | No tool takes a company or user as input | nowhere in `src/`: an input field named `orgId`, `userId`, `org_id` or `user_id` | The company and user come only from the verified token |
| A8 | Widgets never import server code or the database | `widgets/` imports only React, the MCP Apps SDK and its own files | A widget runs in the chat's sandbox; it reaches data only through tools that re-check the company |

## What the check cannot catch

It is a text search, so it is a floor, not a proof:

- A rule broken in a way the search does not spell out: a dynamic `import()`, a re-export through another module, a name built by joining strings instead of a template, or SQL that sets the company through a function other than `set_config`.
- Logic errors inside the allowed files: `forTenant` itself setting the wrong company, or `tenant-keys.ts` building a wrong key. The cross-tenant suite and the data matrix cover those.
- Anything outside `src/` and `widgets/` (the `scripts/` for migrations and seeding are run by a person with the owner role, on purpose).

The tests prove behaviour; this check keeps the shape that makes the tests meaningful.
