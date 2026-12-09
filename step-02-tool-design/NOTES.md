# Step 02: Tool Design — Notes

**Live MCP URL:** https://learn-mcp-step-02.alizaghaffar.workers.dev/mcp

## What I built

Stockroom's account-notes toolset for sales reps, stored in **Workers KV** (binding `NOTES`):

| Tool | Purpose | Annotations |
| --- | --- | --- |
| `list_notes` | Newest-first summaries, filtered by `account` or `tag`, `limit` 1–50 | `readOnlyHint` |
| `get_note` | The full note by uuid `id` | `readOnlyHint` |
| `create_note` | `title` (≤100), `body` (≤2,000), optional `account`, up to 5 `tags` | write, not destructive |
| `delete_note` | Permanently deletes a note by `id` | `destructiveHint`, `idempotentHint` |

Every tool returns a short text summary **and** `structuredContent` that matches an `outputSchema`. A missing note returns `isError: true` with "Call list_notes to see the existing notes…", so the model can recover.

[DESIGN.md](DESIGN.md) compares this with a deliberately bad tool ([src/bad-tool.ts](src/bad-tool.ts), never registered).

## Why KV and not memory

Cloudflare runs many copies (isolates) of the Worker in many data centres, and can start or evict them at any time. A note saved in one isolate's memory would be missing when the next request lands on another isolate, and it would vanish when the isolate is recycled. KV is shared by every copy. It is *eventually consistent* (a write can take up to about 60 seconds to appear in other regions), which is acceptable for notes. Business data moves to Postgres in step 5.

## Design decisions

- **KV metadata holds the summary** (title, account, tags, date), so `list_notes` needs one `kv.list()` instead of one `get` per note. Metadata is capped at 1,024 bytes, which is one reason for the tight length limits.
- **Env access:** the factory reads bindings with `import { env } from "cloudflare:workers"`, so the handler can still be created once at module level and the factory needs no arguments.
- **Ids are UUIDs and validated as `z.uuid()`**, so a model can't pass a crafted key like `../../secret`.
- **Not multi-user yet:** every caller shares the same notes. Step 4 adds sign-in and prefixes keys with `org:<orgId>:user:<userId>:`.

## How to run

```powershell
cd step-02-tool-design
npm install
npm run typecheck
npm test        # 9 tests in the Workers runtime (Miniflare simulates KV)
npm run dev     # http://localhost:8787/mcp
```

## Verified (1 Dec 2026)

- **Windows timeout fix:** the first test used to time out on a slower Windows run (5 s limit). The cause was the one-off ~3 s load of the Worker module (`agents` + MCP SDK) happening inside the first test. `test/helpers.ts` now imports `../src/index` at the top, so the module loads while the test file is collected. The first test dropped from 2.8–4.3 s to ~60 ms, with the timeout unchanged.
- **Deployed** to Cloudflare and called over the internet with curl: tools respond correctly, and the legacy `initialize` handshake works too.

- `tsc` passes. `npm test` 9/9: tool list + annotations, full lifecycle (create → list → get → delete → recoverable not-found), account/tag filters and limit, validation (missing title, long body, bad tags, >5 tags, non-uuid id, limit 0 and 51), 20 concurrent creates, 404 route.
- `wrangler dev` + curl: `create_note` then `list_notes` for "Karachi Foods" returned the saved note.
- Test finding: KV storage is **not** reset between tests in this test plugin version, so each test uses its own random account name.

## Deploy

```powershell
npx wrangler kv namespace create NOTES
```
Its `id` (`0f9828d1…`, a resource id, not a secret) is in `wrangler.jsonc`. Then run `npm run deploy`.

## Five tool-selection prompts (for Claude and ChatGPT)

1. "Note that Ali at Karachi Foods wants the new price list by Friday. Tag it pricing." → `create_note`
2. "What notes do I have for Karachi Foods?" → `list_notes` with `account`
3. "Show me the full text of the price list note." → `list_notes`, then `get_note`
4. "Which of my notes are tagged follow-up?" → `list_notes` with `tag`
5. "Delete the note about the price list." → `list_notes`, then `delete_note` (the client should ask me to confirm)

## Tested in Claude (1 Dec 2026) — `claude.png`, `claude-2.png`

Claude picked the right tool every time: `create_note` (pricing tag), `list_notes` (account filter), `get_note`, `list_notes` (tag filter, none found), then `delete_note`. Before deleting, Claude showed "Weighing whether the explicit deletion needs confirmation" and then deleted, because I had asked explicitly. ChatGPT: _pending (`chatgpt.png`)_.

## What I would do differently next time

_To fill in._

## ChatGPT test (2 Dec 2026)

Connector *Stockroom 02 Notes*. "Note that Ali at Karachi Foods wants the new price list by Friday. Tag it pricing." → ChatGPT chose `create_note` and filled contact, company, note and tag correctly (`chatgpt.png`). ✅

## Reflection

**Learned:** I used to think a tool's name was just a name. Now I know the name and description are written for the model, and marking delete as destructive matters.
**Hard:** It was hard to write names and descriptions so that the model picks the right tool. Also, every user's notes were still in one place. I wrote each tool's name and description from the model's point of view, and marked delete as destructive.
**Next on my own:** I will read about tool annotations in the MCP docs.
