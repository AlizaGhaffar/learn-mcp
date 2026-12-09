# Step 11: Per-User State with Durable Objects — Notes

**Live MCP URL:** https://learn-mcp-step-11.alizaghaffar.workers.dev/mcp

## What I built

The step 10 server, now with one **Durable Object per signed-in user** (`UserState`) that holds two small things that must be exactly right: a **draft order** built over several messages, and a **rate limit** for write tools.

| Tool | What it does | Kind |
| --- | --- | --- |
| `add_to_draft` | Adds a product (or sets its quantity if already there), can set the customer; nothing reaches Neon yet | write, idempotent |
| `view_draft` | Shows my draft | read-only |
| `clear_draft` | Throws my draft away | write, destructive |
| `submit_draft` | Saves the draft as a real order with the existing `create_order` logic, **then** clears it | write |

Every **write** tool (the four above's write ones, plus `create_order`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_policy_document`) first asks the user's object: **at most 20 write calls per user per minute**. Over the limit, the tool returns a recoverable error: "Rate limit: at most 20 write calls per minute. Wait N seconds, then try again. Tell the user you are pausing." (with `retry_after_seconds` in the structured result). Reads are never limited.

## How it works (plain words)

1. `src/user-state.ts`: class `UserState extends DurableObject`, SQLite-backed (`new_sqlite_classes` migration in `wrangler.jsonc`, the free-plan kind). Exported from `src/index.ts`, bound as `USER_STATE`.
2. The object's **name** is `org:<orgId>:user:<userId>`, built by the step 7 helper `tenantObjectName` from the **verified token**, never from tool input. The `/mcp` handler stays stateless (`createMcpHandler`, a new server per request): it just looks the user's object up by name on each call. This is not the old `McpAgent` pattern of one object per MCP session.
3. **Consistency:** all requests for one name reach one object, which handles one thing at a time while its storage reads and writes are in flight. So 40 parallel calls let exactly 20 through (tested), which Workers KV could not guarantee.
4. **Rate limit = sliding window:** the object stores the time of each allowed call in the last 60 seconds. The 21st is refused, and the wait is when the oldest call leaves the window (never 0 seconds).
5. **Submit in three steps** (`src/draft.ts`): take a lock and get the draft → save the order in Neon → clear the draft only after it saved. If saving fails, the lock is released and the **draft stays**, so the user can fix it (for example a wrong customer). Two submits at once save **one** order; a lock older than a minute (the Worker died) stops blocking.
6. **Alarm:** every change sets an alarm 24 hours ahead. When it fires, a draft untouched for a day is deleted; if it was touched since, the alarm moves. An object with no requests costs nothing: Cloudflare takes it out of memory and keeps its storage; the alarm wakes it.
7. Bad input (quantity 0, 21st product, long text) comes back as a **result**, not a thrown error: an error crossing the object's boundary shows up as a crash in the logs and in the test runner.

## Where state lives (the choice the book asks about)

| State | Where | Why |
| --- | --- | --- |
| Draft order, rate-limit counter | **Durable Object** | small, per user, must be exactly right right now |
| Orders, customers, products, playbook | **Neon** | business records, source of truth, row-level security |
| Settings cache | **KV** | can be a minute stale |
| Sign-in data | **D1** | auth only |

## Tenant isolation (what a grader will ask about)

- Names come only from the verified company and user; the helper refuses ids with `:` or `/`, so a name can't be forged.
- Tested: two users with the **same user id in two companies** get two objects and never see each other's draft; two users in one company don't share limits; through `/mcp`, user B sees an empty draft while A's stays, and extra `org_id` / `userId` arguments are ignored.
- The draft holds only product names and quantities; the order itself is created through `create_order`'s code, under the company's row-level security, so a draft can't smuggle another company's customer or product.

## Verified (2 Dec 2026, local)

- `npm run typecheck` passes. `npm test` **216/216**: the 187 from step 10 (one list updated for the four new tools) plus **29** new, in the real Workers runtime with real Durable Objects: naming and isolation, the draft's limits and idempotent adds, the rate limit (20 then refuse, sliding window, per user, exact under 40 parallel calls), submit (lock, failure keeps the draft, double submit, stale lock), the alarm (set 24 h ahead, clears a stale draft, keeps a touched one), and through `/mcp` (a draft across separate requests, isolation, the 21st write call refused on every write tool).

## Live check (6 Dec 2026, deployed version 9cc3a736)

A script signed up a brand-new test user through OAuth and called `/mcp`, one HTTP request per call:

- 22 tools, the four draft tools among them. A new user's draft is empty.
- Three `add_to_draft` calls in **separate requests** built one draft (2 Sugar 5kg, 1 Cooking Oil 5L); "sugar 5kg" again with 5 **replaced** the quantity (5, not 7).
- `submit_draft` in the new, empty company failed cleanly (no customer "Quetta Mart") and the **draft was still there** afterwards.
- Rate limit: 4 earlier writes + 16 `clear_draft` = 20 allowed; the 21st returned "Wait 50 seconds" with `retry_after_seconds: 50`. `view_draft` (a read) still worked while limited; `add_to_draft` (another write) was refused too.

## Tested in Claude and ChatGPT (6 Dec 2026)

My company "hafsa's company", seeded into `neondb` (184 orders) and embedded with the standard policies.

- **Claude** (`claude.png`): "Start a draft order for Quetta Mart: 2 Sugar 5kg." in one message, then "show me the draft, then submit it." in a **second** message. The draft was still there in the second message, and submit saved order SO-20261206-CD88 (2 × Sugar 5kg, PKR 1,800); Claude said the draft was cleared.
- **ChatGPT** (`chatgpt.png`): one message to build, show and submit. It showed the draft (2 Sugar 5kg, 1 Cooking Oil 5L), saved order SO-20261206-C043 for PKR 5,100 (cooking oil at the current price, 3,300) and reported the draft cleared.
- The rate limit was checked on the live server by script (above), not in the chat clients.

## Known gaps

- If the Worker dies **between** saving the order in Neon and clearing the draft, the draft stays and a second submit after a minute would save the order again. A fix would pass an idempotency key into `create_order`; I left it as a documented limit.
- The submit step itself needs Neon, so it is tested with a stand-in save function in the Worker pool and, in the live check, with a real order.

## Deploy steps (to do)

1. Neon: branch `step-11` from `step-10` (never auto-delete).
2. Me, with the step-11 **owner** string: `npm run db:migrate-all` (nothing new) and `npm run db:setup-connector -- learn-mcp-step-11=neondb learn-mcp-step-11-enterprise=enterprise`.
3. Own D1 + KV `SETTINGS-step-11`, my `BETTER_AUTH_SECRET`, deploy (the Durable Object migration `v1` runs on deploy).
4. My companies' data: `db:seed -- <orgId> neondb`, `tenant:set-tier`, `embed -- <orgId> standard <database>` (always name the database).
5. Test in Claude and ChatGPT.

## Test prompts (Claude and ChatGPT)

1. "Start an order for Quetta Mart: 2 Sugar 5kg." then, in a **separate message**, "Add 1 Cooking Oil 5L." then "Show my draft." → the draft survives between messages.
2. "Change the sugar to 5." → quantity replaced, not added.
3. "Submit it." → asks to confirm, then saves; "Show my draft." → empty.
4. Rate limit: "Clear my draft 25 times, one call each." → after 20 the tool says wait N seconds, and the model tells me it is pausing.
5. Second account: "Show my draft." → empty.

## Defence pointers

- Why a Durable Object here and not KV or Neon; what "strongly consistent per name" buys (exactly 20 of 40).
- Where the object's name comes from, and the test that two companies with the same user id don't share.
- Submit: why the draft is cleared only after the order is saved.

## What I would do differently next time

_To fill in._

## Reflection

**Learned:** A Durable Object keeps each user's state in one place, and does one thing at a time.
**Hard:** I split submit into three parts (lock, save, clear) so that a failure does not delete the draft. And errors had to come back as a "result" instead of a crash.
**Next on my own:** I will read the Cloudflare Durable Objects docs.
