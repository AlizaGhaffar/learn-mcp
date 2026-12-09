# Step 04: Auth with Better Auth + D1 — Notes

**Live MCP URL:** https://learn-mcp-step-04.alizaghaffar.workers.dev/mcp

**Defence video:** [defence.mp4](defence.mp4) (milestone 1, recorded 7 Dec 2026; also in the repo at `step-04-auth/defence.mp4`)

## What I built

The step 03 notes server, now behind OAuth sign-in. Every user belongs to a company with a role, and each user sees only their own notes.

| Piece | What it does |
| --- | --- |
| **Better Auth on D1** (`src/auth.ts`) | The OAuth 2.1 authorization server: sign-in, consent, `/oauth2/authorize`, `/oauth2/token`, JWKS. D1 holds users, sessions, companies, members and OAuth clients. Auth data only |
| **`mcp()` plugin** | Issues JWT access tokens **audience-bound** to `…/mcp`, and serves the RFC 9728 protected-resource metadata |
| **`organization()` plugin** | Companies and roles. The creator of a company is its `admin`; a first sign-in creates a personal company |
| **`cimd()` plugin + `src/cimd-fetch.ts`** | Client ID Metadata Documents (preferred by the 2026-07-28 spec), with a Workers-safe fetcher |
| **DCR** (`/oauth2/register`) | Kept as the fallback the spec still allows, for clients that haven't moved to CIMD |
| **Auth gate** (`src/index.ts`, `requireMcpAuth`) | `/mcp` needs a valid bearer JWT. Without one it answers 401 with `WWW-Authenticate: Bearer resource_metadata=…` |
| **Tenant module** (`src/tenant.ts`) | Builds `{ userId, orgId, role }` once per request: user from `sub`, company from our `org_id` claim, **current** role from D1 |
| **Pages** (`src/pages.ts`) | `/sign-in` (email + password, sign in or create an account), `/select-company` (only if the user has several), `/consent`. Plain HTML forms with no JavaScript |
| **Notes** | KV keys `org:<orgId>:user:<userId>:note:<noteId>`. Every read, write and list is limited to the caller's prefix |
| **`list_company_members`** | Admin only. Members get "Forbidden (403)…" as a recoverable tool error |

## How one connection works

```
Claude/ChatGPT ──POST /mcp (no token)──▶ 401 + WWW-Authenticate: resource_metadata=…/.well-known/oauth-protected-resource/mcp
      │ reads PRM → authorization_servers: …/api/auth → reads …/.well-known/oauth-authorization-server/api/auth
      │ registers itself: CIMD (its client_id is a URL) or DCR (POST /oauth2/register)
      ▼
/api/auth/oauth2/authorize (PKCE S256, resource=…/mcp)
      → /sign-in   (sign in or sign up; a first sign-up creates a personal company)
      → /select-company (only with 2+ companies; the choice becomes the token's company)
      → /consent   (Allow / Deny)
      → client redirect_uri?code=…  → POST /oauth2/token → JWT { sub, org_id, aud: …/mcp, iss, exp }
      ▼
POST /mcp  Authorization: Bearer <JWT>
      → requireMcpAuth: signature (JWKS), issuer, expiry, audience == …/mcp
      → resolveTenant: role = SELECT role FROM member WHERE organizationId = org_id AND userId = sub
      → createServer(tenant): tools only touch org:<orgId>:user:<userId>:… keys
```

## Key decisions (and why)

- **`mcp()` instead of `oauthProvider()` + the MCP plugin.** In Better Auth 1.7, `mcp()` *is* the OAuth provider, configured for MCP 2026-07-28 (resource binding, protected-resource metadata). The docs say not to register both.
- **Email + password** (my choice). No outside service or extra secret, and it's easy to create two test users in two companies. Passwords are hashed by Better Auth. Minimum 12 characters.
- **CIMD + DCR fallback** (my choice). CIMD is the spec's preferred way. DCR stays on for clients that only support it, so ChatGPT can still connect.
- **The company comes only from the verified token.** The user picks it while connecting (`postLogin.consentReferenceId`), and it's copied into the `org_id` claim (`customAccessTokenClaims`). No tool takes a company or user ID as input.
- **The role is read from D1 on every request**, not from the token. A demoted user loses admin rights on the very next call, and a removed user is refused (403) even with an unexpired token. Both cases are tested.
- **The personal company is created when the session is created**, not in a user "after create" hook. Better Auth runs those hooks only after sign-up finishes, but the OAuth flow needs the company during sign-up. The first version failed closed (no company, so no token), which is how I found it.
- **No list-changed notifications in this step.** The handler's notifier reaches every listening client in the isolate, whatever their company. With sign-in that would tell company B when company A changes its notes: no data, but a cross-tenant activity signal. Clients simply re-list. Per-company notifications come back with Durable Objects (step 11) and Events (step 15).
- **CIMD fetcher for Workers.** Better Auth's safe CIMD fetcher is Node-only, so I wrote one (`src/cimd-fetch.ts`). It allows https only on the default port with no credentials in the URL. It refuses IP literals and local or internal names, never follows redirects, times out after 5 s and caps documents at 5 KB. A Worker's `fetch` leaves from Cloudflare's network, which has no route to private networks or cloud metadata IPs. Together these block SSRF through a malicious `client_id`.
- **Which registration Claude and ChatGPT use:** to confirm when I connect. After connecting, `SELECT name, clientDiscoveryId FROM oauthClient` shows it: `cimd` means CIMD, otherwise DCR.

## Security review (prompt 8)

| Area | Status |
| --- | --- |
| **Token validation** | ✅ `requireMcpAuth` checks the JWT signature against our JWKS, plus `iss`, `exp` and `aud == …/mcp`. Tested: no token → 401 with discovery; forged or garbage token → 401; a token not bound to `/mcp` → 401 |
| **Redirect URIs** | ✅ Exact match on registered URIs; DCR refuses http redirect URIs on non-loopback hosts; PKCE S256 is required for public clients |
| **Secrets** | ✅ `BETTER_AUTH_SECRET` only in `.dev.vars` (git-ignored) and `wrangler secret put`, entered by me. Tests use an obviously fake test-only value. No secret in the repo |
| **CORS** | ✅ `/mcp` uses bearer tokens, not cookies, so its open CORS can't be used for CSRF. Auth endpoints check `trustedOrigins`. The MCP handler also validates `Host` and `Origin` (DNS-rebinding protection) |
| **Sign-in pages** | ✅ No JavaScript; CSP with `frame-ancestors 'none'`, `X-Frame-Options: DENY` (no clickjacking), `no-store`. The same error appears for a wrong email or a wrong password. `/consent` renders only for a query our own server signed |
| **Tenant isolation** | ✅ Tested with two users in two companies: list, get, `resources/read` and delete by exact ID all fail across users; KV key layout verified; members listed only for the caller's company |
| **Known gaps → later steps** | ⚠️ **Emails aren't verified** (no email service yet): someone could sign up with another person's address. They get only an empty personal company, but invitations (step 7) must require verified emails. ⚠️ **Open DCR** lets anyone register clients, which could grow the database; rate limits come in step 16. ⚠️ Better Auth's built-in rate limit is per isolate on Workers, so a shared limiter (a Durable Object) is planned for steps 11/16 |

## How to run and test

```powershell
cd step-04-auth
npm install
npm run typecheck
npm test        # 42 tests; runs the real OAuth flow inside the Workers runtime
```

For `npm run dev`, first copy `.dev.vars.example` to `.dev.vars`, put in **your own** `BETTER_AUTH_SECRET`, then run `npx wrangler d1 migrations apply learn-mcp-step-04-auth --local`.

## Verified (1 Dec 2026)

- **Deployed** with its own KV namespace (`NOTES-step-04`), D1 migrations applied remotely, and `BETTER_AUTH_SECRET` set by me. **Live checks over HTTPS:** `/mcp` without a token → 401 + `WWW-Authenticate` (`resource_metadata`); protected-resource and auth-server metadata correct (issuer `…/api/auth`, CIMD supported, DCR endpoint); the full flow DCR → authorize → `/sign-in` (sign-up) → `/consent` → code → token (`aud` includes `/mcp`, `org_id` present, valid 3,600 s) → `create_note`, `list_company_members` (admin of own company, 1 member), `delete_note`. The check left one account named `smoke-test-…@example.com` in D1.
- Finding: Better Auth's `/authorize` answers a browser navigation (`sec-fetch-mode: navigate`) with a 302, and a script `fetch` (`sec-fetch-mode: cors`) with JSON `{ redirect, url }`. The AI apps open it in a real browser, so they get the redirect.
- `tsc` passes. `npm test` 42/42:
  - **Discovery:** 401 + `WWW-Authenticate` with `resource_metadata`; protected-resource metadata; auth-server metadata at both paths, with CIMD supported, a DCR endpoint and S256.
  - **Tokens:** forged or garbage → 401; a token not bound to `/mcp` → 401; the JWT carries `sub`, `org_id`, `aud` `…/mcp` and `iss`.
  - **Isolation:** two users in two companies (list, `resources/list`, get, `resources/read`, delete by exact ID all refused); KV keys `org:…:user:…:note:…`; members only of one's own company.
  - **Roles re-checked per request:** demoted admin refused on the same token; removed member → 403.
  - **Company picker:** asked to pick; token carries the pick; picking a stranger's company → 403 and no token.
  - **Pages:** tampered consent query → 400; security headers.
  - **CIMD URL guard:** 1 allowed URL and 10 refused (http, IPv4 and IPv6 literals, metadata IP, localhost, `.local`, `.internal`, a port, credentials, garbage).
  - All 24 tool, resource and prompt tests from step 03 still pass, now through a signed-in user.
- Every test runs the **real** flow: DCR → authorize with PKCE → sign-up form → consent → code → token → `/mcp`.

## Deploy and connect

1. **I set the secret myself:** `npx wrangler secret put BETTER_AUTH_SECRET` (a long random value I generate).
2. Its own KV namespace `NOTES-step-04`, then `npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote` and `npm run deploy`.
3. **claude.ai:** Settings → Connectors → Add custom connector → the `/mcp` URL. Claude opens our sign-in page: create an account, then Allow. Try *"Note that Ali wants the price list by Friday"*, then *"List my company's members"* (I'm the admin of my personal company).
4. **ChatGPT:** add it as a custom MCP server with OAuth; the same sign-in page opens.
5. **Two users:** sign in with a second account (e.g. in a private window) to show it can't see the first account's notes.

## Not done (optional prompt 9)

SSO with a company identity provider (`@better-auth/sso`) and the Enterprise-Managed Authorization notes are optional and need a test identity provider (Okta or Entra). Skipped for now; I can add them if time allows before the deadline.

## Bug found in client testing (1 Dec 2026): "Failed to attach prompt"

- **Symptom:** in Claude, running **Summarize my account notes** failed with "Failed to attach prompt. You can try again."
- **Cause:** the prompt's optional `tag` is a form field filled in by a person, and Claude sends a blank field as `""`. The argument schema reused the strict tag rule (`^[a-z0-9-]{1,24}$`), so `""` and natural input like `Follow up` were rejected with `-32602 Invalid arguments`. My tests had only sent no tag or a valid tag, never what a real client sends.
- **Fix:** the argument accepts any text up to 40 characters, and `normalizeTag()` turns it into a safe tag: `""` → all notes, `" Follow up "` → `follow-up`. Only `[a-z0-9-]` survives, so the field can't inject instructions into the prompt text.
- **Tests added:** blank tag; typed tag; injection attempt; over-long argument; a blank tag over the older 2025-11-25 protocol.
- **Also:** each resource's `name` is now the note's title (not its UUID), because some clients show `name` in their attach menu.
- **Not a bug:** a note made with **Stockroom 02** doesn't appear in Stockroom 03's resources, because each step has its own KV namespace so a graded step's data is never touched. Create step 03 notes with Stockroom 03's `create_note`.

## Tested in Claude (1 Dec 2026) — `claude.png`, `claude-2.png`

- The connector shows **Connected**, "Sign-in required", read-only tools `get_note`, `list_company_members`, `list_notes`, and write/delete tools `create_note`, `delete_note` (`claude-2.png`, from my annotations).
- `create_note`, `list_notes` (only my notes), `list_company_members` → me, **admin** (`claude.png`, email blacked out).
- **Finding: a duplicate note.** Right after the first `create_note`, `list_notes` came back empty, so Claude created the note again. This is Workers KV `list()` being **eventually consistent**: a new key can take up to ~60 s to appear in a list, even though `get` by ID already works. It's not a data leak, but it hurts the user. Fixed properly by moving to Postgres in step 05; a cheap mitigation is to say in `create_note`'s reply that new notes can take up to a minute to appear in `list_notes`.
- Two-account isolation test in a client: _pending_. ChatGPT: _pending_.

## Defence pointers

- **One tool end to end:** `get_note` → bearer JWT → `requireMcpAuth` (signature, issuer, audience, expiry) → `resolveTenant` (role from D1) → `createServer(tenant)` → KV key `org:<orgId>:user:<userId>:note:<id>` → result.
- **One tenant-isolation decision:** the company comes only from the token (chosen on `/select-company`, then the `org_id` claim), and keys are always built from it. Proof: the isolation tests.
- **One change I made:** removed the cross-tenant list-changed notification, and moved personal-company creation earlier after the fail-closed error.

## What I would do differently next time

_To fill in._

## ChatGPT test (2 Dec 2026)

Connector *Stockroom 04 Auth* with **OAuth**: I clicked Connect, signed in on the server's own page and pressed Allow (the connector page shows Authorization supported/used: OAuth). Then "Note that Sana at Quetta Mart wants samples" saved a note (`chatgpt-2.png`) and "List my notes" listed my own 4 notes, newest first (`chatgpt.png`). ✅ The consent and settings screens show my email, so I did not keep them in the repo.

## Reflection

**Learned:** Auth is not only sign-in. Every user also has a company and a role, and the data keys are separated by them too.
**Hard:** The personal company had to be created during sign-up, not in a hook. Creating it in the hook would have broken the OAuth flow.
**Next on my own:** I will read the organization section of the Better Auth docs.
