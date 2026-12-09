# Step 03: Resources and Prompts — Notes

**Live MCP URL:** https://learn-mcp-step-03.alizaghaffar.workers.dev/mcp

## What I built

The step 02 notes server, with the same notes now reachable through all three MCP primitives:

| Feature | Primitive | Who controls it |
| --- | --- | --- |
| `list_notes`, `get_note`, `create_note`, `delete_note` | Tools | The **model** decides to call them |
| `note://{id}`: each note as markdown | Resource (template) | The **user or app** decides to attach it |
| `summarize_notes` (optional `tag`) | Prompt | The **user** picks it from a menu |

- `resources/list` returns the newest 50 notes (title shows the account), and `resources/read` returns the note as markdown (title, account, date, tags, body).
- An unknown or malformed `note://` URI returns a "resource not found" error. The id is validated as a UUID before KV is touched, just as the tools do it.
- `create_note` and `delete_note` call `mcpHandler.notify.resourcesChanged()`, which sends `notifications/resources/list_changed`.

## Why the notification only reaches some clients (and why that's fine)

The 2026-07-28 spec has no sessions, so the server can't "push" to a client at will. A client that wants change notifications opens a **`subscriptions/listen`** request and keeps its stream open. `notify.resourcesChanged()` writes to the streams held open **on this handler instance, in this isolate**.

- A client whose stream is on another isolate (another Cloudflare data centre or another copy of the Worker) won't get it.
- A client without a stream won't get it either.

That's fine here: the notification is only a hint to refresh a picker. Every client still sees the right list the next time it calls `resources/list`, because the list comes from KV. Reaching every client reliably would need shared state, such as a Durable Object that holds the listeners (step 11) or the Events extension (step 15).

## Why MCP prompts are rarely used today, and how skills differ (step 10)

- **Who picks it:** a prompt is picked **by a person**, from a menu, at the start of a task. A skill is picked **by the model** when the conversation needs it, like a tool.
- **When it loads:** a prompt's whole text is pasted into the chat the moment it is chosen. A skill shows only its name and description until the model decides to read the full instructions (progressive disclosure), so it costs no context until it's needed.
- **Across clients:** prompt menus look different in each client, and some barely show them. Skills over MCP is a standard extension served from the same server, so updating the server updates the know-how for everyone with nothing to install. It is also tied to the signed-in company (step 10's per-company playbooks).

So `summarize_notes` is kept small: it only tells the model which tools to call and how to shape the answer.

## Tool, resource or prompt? Review of the whole server

| Feature | Should be | Why |
| --- | --- | --- |
| Create / delete a note | **Tool** | Changes data, so the model must act on purpose, with annotations and confirmations |
| Find notes (by account or tag) | **Tool** | Needs arguments and a search, which the model decides to run |
| Read one note | **Tool and resource** | The tool lets the model fetch it mid-task; the resource lets a user attach it deliberately. Both read the same KV entry |
| "Summarize my notes" | **Prompt today → skill in step 10** | It's a repeatable procedure, not data. In step 10 it becomes part of the `monthly-sales-review` skill |
| Suggested move | — | Nothing moves now. Later, reference data that rarely changes (a price list, a returns policy) fits a resource better than a tool |

## How to run and test

```powershell
cd step-03-resources-and-prompts
npm install
npm run typecheck
npm test            # 15 tests in the Workers runtime
npm run test:live   # starts the real Worker locally and checks the list-changed notification
npm run dev         # http://localhost:8787/mcp
```

## Verified (1 Dec 2026)

- **Deployed** with its own KV namespace (`NOTES-step-03`). Live over HTTPS: `create_note` → the note appears in `resources/list` → `resources/read` returns its markdown → a missing URI returns error `-32602` → `prompts/get summarize_notes` with tag `pricing` → `delete_note`. The test note was removed.
- `tsc` passes. `npm test` 15/15: the 9 step-02 tool tests, plus the resource template listed, a new note listed and read as markdown, resource-not-found for a missing or malformed URI, the prompt listed with an optional `tag`, prompt messages pointing at `list_notes` (with and without a tag), and an invalid tag rejected.
- `npm run test:live` 1/1: a `subscriptions/listen` stream receives `notifications/resources/list_changed` after `create_note` **and** after `delete_note`. The same check also passed by hand with `wrangler dev` and curl.
- **Finding:** in the Vitest Workers runtime this case fails with "Cannot perform I/O on behalf of a different request", because there every request runs inside the test's single context. On a real Worker each HTTP call is its own request and it works, so this one check runs as a live test.

## Deploy and test in clients

Step 03 has **its own KV namespace** (`NOTES-step-03`, created with `npx wrangler kv namespace create NOTES-step-03`), so its notes never mix with step 02's while step 02 is being graded. Deploy with `npm run deploy`.

- **claude.ai / Claude Desktop:** add the `/mcp` URL as a custom connector. In a chat, use the **+** (attach) menu → the connector → pick a note to attach it as a resource. Prompts appear in the same menu (or with `/`). Run **Summarize my account notes**.
- **ChatGPT:** add it as a custom MCP server (Plugins / developer mode). ChatGPT mainly uses tools. If it doesn't show resources or prompts, record that here and show them in the MCP Inspector instead.
- **MCP Inspector:** `npx @modelcontextprotocol/inspector` → Streamable HTTP → the `/mcp` URL → **Resources** (list, read `note://…`) and **Prompts** (get `summarize_notes` with `tag`).

## Bug found in client testing (1 Dec 2026): "Failed to attach prompt"

- **Symptom:** in Claude, running **Summarize my account notes** failed with "Failed to attach prompt. You can try again."
- **Cause:** the prompt's optional `tag` is a form field filled in by a person, and Claude sends a blank field as `""`. The argument schema reused the strict tag rule (`^[a-z0-9-]{1,24}$`), so `""` and natural input like `Follow up` were rejected with `-32602 Invalid arguments`. My tests had only sent no tag or a valid tag, never what a real client sends.
- **Fix:** the argument accepts any text up to 40 characters, and `normalizeTag()` turns it into a safe tag: `""` → all notes, `" Follow up "` → `follow-up`. Only `[a-z0-9-]` survives, so the field can't inject instructions into the prompt text.
- **Tests added:** blank tag; typed tag; injection attempt; over-long argument; a blank tag over the older 2025-11-25 protocol.
- **Also:** each resource's `name` is now the note's title (not its UUID), because some clients show `name` in their attach menu.
- **Not a bug:** a note made with **Stockroom 02** doesn't appear in Stockroom 03's resources, because each step has its own KV namespace so a graded step's data is never touched. Create step 03 notes with Stockroom 03's `create_note`.

## Tested in Claude (1 Dec 2026) — `claude.png`, `claude-2.png`

- After the fix, **Summarize my account notes** attached without error (`claude.png`). Claude shows a prompt as an attached text file (`summarize_notes_text`), and when asked to use it, it **didn't follow the instructions inside it automatically** but asked first (`claude-2.png`). That's Claude treating attached text as data, not commands, which is a sensible safety default.
- **Still to capture:** a note **attached as a resource**. The note in `claude.png` was created with Stockroom **02**, so it isn't in step 03's store; create one with Stockroom 03 and attach it. ChatGPT: _pending_.

## Defence pointers

- Who controls each primitive (model, user/app, user), and why notes are both a tool and a resource.
- How `note://{id}` is validated before KV is read.
- Why a list-changed notification is "best effort" in a stateless server, and what would make it reliable.
- One change I made: the notification test moved from Vitest to a live test after finding the cross-request I/O limit.

## What I would do differently next time

_To fill in._

## ChatGPT test (2 Dec 2026)

Connector *Stockroom 03 Resources*. The note tool worked: "Bilal at Lahore Traders asked for 30-day credit terms. Tag it credit." was saved (`chatgpt.png`). I also checked the **+** menu: the connector is listed, but **ChatGPT shows no separate resource attachment and no prompt option**, so the resource and the prompt could only be tried in Claude. This is a client-support difference, not a server fault (the step's checklist allows it).

## Reflection

**Learned:** Now I understand that the same data can be offered in three ways: the model runs tools, the user attaches resources, and prompts come from a menu.
**Hard:** In client testing I hit a "Failed to attach prompt" bug, and in the tests a "Cannot perform I/O on behalf of a different request" error. The error only happened in the test runtime, not on a real Worker, so I ran that one check as a live test. The prompt bug was fixed with normalizeTag().
**Next on my own:** I will read the rules for request context in the Cloudflare Workers docs.
