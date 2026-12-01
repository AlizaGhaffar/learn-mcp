# Step 04 defence — preparation

_Up to 5 minutes, screen recording with my voice, unlisted link in `step-04-auth/NOTES.md`. **Talk, don't read**: these are notes to understand, not a script. Pass/fail: I must show I understand my own code._

The grader wants four things (SUBMITTING.md §10). Below: what to show, the idea in plain words, where it is in the code, and practice questions.

---

## 1. It works (≤ 1 minute)

**Show:** connect `learn-mcp-step-04` in Claude → my sign-in page → Allow → "Note that Ali wants a price list" → "List my notes".

**Say, in my words:** the app found my sign-in page by itself, I signed in on *my* server, and now every call carries a token that says who I am and which company I'm in.

---

## 2. One tool end to end: `get_note` (≈ 2 minutes)

Follow one call through the code, in order:

| # | Where | What happens (plain words) |
| --- | --- | --- |
| 1 | Claude sends `POST /mcp` with `Authorization: Bearer <token>` | The token is a **JWT**: a signed note from my auth server saying *user = sub, company = org_id, valid for …/mcp, until exp* |
| 2 | `src/index.ts:34` `requireMcpAuth` | Checks the **signature** (only my server's key could sign it), the **issuer**, the **expiry**, and the **audience** = my `/mcp` (a token made for some other API is rejected). No/bad token → **401** + "sign in here" link |
| 3 | `src/index.ts:37` → `src/tenant.ts:21` `resolveTenant` | Reads `sub` (user) and `org_id` (company) from the **verified** token, then asks **D1** for the user's **current** role in that company (`tenant.ts:27`) |
| 4 | `src/index.ts:44` → factory `src/index.ts:15–22` | Passes `{ userId, orgId, role }` to a **brand-new** MCP server for this one request |
| 5 | `src/server.ts:20` | Builds the key prefix `org:<orgId>:user:<userId>:note:` (`src/notes.ts:20`) |
| 6 | `src/server.ts:63` `get_note` | Zod checks the input: `id` must be a UUID |
| 7 | `src/server.ts:73` `getNote(kv, prefix, id)` | Reads **only** `prefix + id` from KV |
| 8 | Back to Claude | Text summary + `structuredContent`; or "No note has id … call list_notes" (a recoverable error) |

**Key sentence:** *the tool never receives a user or company from the model — it only gets them from the verified token.*

---

## 3. One tenant-isolation decision (≈ 1 minute)

**Decision:** *the company comes only from the token, and every note key starts with company + user.*

- **Where does the company come from?** The user picks it while connecting (`/select-company`, or automatically when they have one company). My server stores that choice with the consent (`src/auth.ts:72` `consentReferenceId`) and writes it into the token as `org_id` (`src/auth.ts:81`). Never from tool input.
- **What stops another company's data coming back?** Every read/list/delete uses the prefix `org:<orgId>:user:<userId>:note:` built from the token, so another user's key can't even be *named*.
- **Which test proves it?** `test/auth.test.ts:98` — Bilal can't read, attach or delete Ayesha's note **even with its exact id**. Plus `:120` (demoted admin refused on the same token) and `:136` (removed member refused).

---

## 4. One change I made (≈ 1 minute) — pick ONE

- **The cross-company notification.** Step 03 sent "notes list changed" to *every* listening client. With many companies that tells company B when company A is active — no data, but a signal across tenants. I turned it off in step 04 (`src/index.ts:18–22` comment).
- **Fail-closed company check.** The first version refused to issue a token during sign-up because the personal company didn't exist yet (Better Auth runs "after create" hooks only after sign-up finishes). Instead of weakening the check, the company is now created when the session starts.
- **A weak test I fixed.** The "wrong audience" test first passed for the wrong reason (it failed inside the helper). I changed it to send that token to `/mcp` and expect 401.

---

## Concepts in plain words (to explain if asked)

- **OAuth**: instead of giving the AI app my password, I sign in on *my server's* page and the app gets a **token** — a limited, expiring pass.
- **PKCE**: a one-time secret the app makes at the start and proves at the end, so a stolen code is useless.
- **Audience (`aud`)**: who the token is *for*. Mine says "…/mcp", so it can't be replayed against another API, and another API's token can't be used on mine.
- **JWT**: a signed JSON. Anyone can read it; only my server can **sign** it, so it can't be forged.
- **Discovery**: the 401 says where my metadata is → metadata says where the auth server is → the app registers (CIMD or DCR) and opens the sign-in page. No manual setup.
- **CIMD vs DCR**: with CIMD the app's id *is a URL* to its own description (preferred); with DCR the app registers itself and gets an id (fallback).
- **Tenant**: a customer company. **Role**: what you may do inside it (admin / member), re-read from the database on **every** call.

---

## Practice (answer out loud, then check)

1. *Why can't a member call `list_company_members`?* → role is read from D1 each request (`tenant.ts:27`); the tool checks `role !== "admin"` (`server.ts:144`) → 403 message.
2. *If I remove someone from the company, does their token stop working?* → yes, on the next call: no membership row → 403, even before the token expires.
3. *Could the model ask for another company's notes by passing an orgId?* → no tool accepts an orgId; the key is built from the token.
4. *What does the 401 contain and why?* → `WWW-Authenticate` with `resource_metadata` → tells the app where to start sign-in.
5. *Why is the token tied to `/mcp`?* → audience check: tokens for other APIs are rejected and mine can't be reused elsewhere.

**Practice plan:** (1) read this once, (2) open the files at the line numbers and follow `get_note` yourself, (3) say sections 2 and 3 out loud without looking, (4) tell Claude "mock defence" — it asks you these questions one at a time and gives feedback, (5) record.
