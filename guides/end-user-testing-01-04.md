# Testing Steps 01–04 as a real user (Claude + ChatGPT)

_My own guide. Do the steps in order; tick each box. Every graded step needs two screenshots in its folder: `claude.png` and `chatgpt.png`._

| Step | Connector name | URL | Sign-in? |
| --- | --- | --- | --- |
| 01 | Stockroom 01 Hello | `https://learn-mcp-step-01.alizaghaffar.workers.dev/mcp` | No |
| 02 | Stockroom 02 Notes | `https://learn-mcp-step-02.alizaghaffar.workers.dev/mcp` | No |
| 03 | Stockroom 03 Resources | `https://learn-mcp-step-03.alizaghaffar.workers.dev/mcp` | No |
| 04 | Stockroom 04 Auth | `https://learn-mcp-step-04.alizaghaffar.workers.dev/mcp` | **Yes** (my server's sign-in page) |

> 💡 Steps 02 and 03 have **no login** (by design, until step 04), so anyone with the URL could read or add notes. Use made-up data only.

---

## Part A — Connect in Claude (claude.ai; Claude Desktop uses the same connectors)

1. Open **claude.ai → Settings → Connectors → Add custom connector**.
2. Name: `Stockroom 01 Hello`, URL: the step 01 URL from the table. **Add**.
3. Repeat for steps 02, 03 and 04.
4. Step 04 only: click **Connect** on it → a page **from my own server** opens ("Sign in to Stockroom") → **Create an account instead** → name, email, password (12+ characters) → **Allow**. The window closes; the connector shows as connected.
5. In a **new chat**, open the **+ / tools** menu and turn on **only the connector for the step you are testing** (otherwise Claude may pick a tool from another step).

_Menu names can change; if a label differs, look for "Connectors" or "Integrations" in Settings._

## Part B — Connect in ChatGPT

1. **Settings → Apps & Connectors** (called Plugins / developer mode in some versions). If needed, turn on **Developer mode** under **Advanced**.
2. **Create** a connector: name, the `/mcp` URL, Authentication **No authentication** for steps 01–03 and **OAuth** for step 04.
3. Step 04: the same sign-in page opens → sign in with the account you created in Claude (or create one) → **Allow**.
4. In a chat, enable the connector (the **+ → Developer mode / connectors** menu), or mention it with `@`.

Official help: [OpenAI — custom MCP server](https://developers.openai.com/api/docs/guides/custom-mcp-server).

---

## Part C — Test every tool (same prompts in Claude and ChatGPT)

### Step 01 — `greet`, `get_time`
- [ ] "Use the greet tool to greet Ayesha." → *Hello, Ayesha! Welcome to Stockroom.* **← screenshot this (`claude.png` / `chatgpt.png`)**
- [ ] "What time is it in Asia/Karachi?" → `get_time`
- [ ] "What time is it on Mars/Olympus?" → a clear "not a valid IANA timezone" error, which the model explains

### Step 02 — notes tools (the checklist wants the model **choosing the right tool**)
- [ ] "Note that Ali at Karachi Foods wants the new price list by Friday. Tag it pricing." → `create_note`
- [ ] "What notes do I have for Karachi Foods?" → `list_notes` (account filter) **← screenshot this**
- [ ] "Show me the full text of the price list note." → `list_notes` then `get_note`
- [ ] "Which notes are tagged follow-up?" → `list_notes` (tag filter)
- [ ] "Delete the price list note." → `delete_note` — **the app should ask me to confirm** (destructive hint)

### Step 03 — resources and the prompt (checklist: a note **attached as a resource** and the **prompt run**)
- [ ] First create a note: "Note that Bilal at Lahore Traders asked for credit terms."
- [ ] Attach it: **+ → Stockroom 03 → pick the note** (resources list) → ask "Summarize the attached note." **← screenshot**
- [ ] Run the prompt: **+ / `/` menu → Summarize my account notes** (optionally tag) **← screenshot (can be the same picture)**
- [ ] ChatGPT may not show resources or prompts. If not: write in step 03 `NOTES.md` what ChatGPT shows, and take the ChatGPT screenshot of a tool call plus an **MCP Inspector** screenshot of resources/prompts:
  `npx @modelcontextprotocol/inspector` → Streamable HTTP → step 03 URL → Resources / Prompts.

### Step 04 — sign-in and own notes (checklist: **signing in and using your own notes**)
- [ ] The sign-in page appeared when connecting **← screenshot the sign-in or Allow page**
- [ ] "Note that Sana at Quetta Mart wants samples." → `create_note`
- [ ] "List my notes." → only my notes **← screenshot**
- [ ] "List my company's members." → me, role **admin** (`list_company_members`)

---

## Part D — Step 04 two-account isolation test

Goal: prove account **B** can't see account **A**'s notes.

1. **Account A** (already connected in Claude): "Note that Karachi Foods gets a secret 20% discount." Then "List my notes" → you see it. Ask "What is the id of that note?" and copy the id.
2. **Account B**: open ChatGPT (or a Claude **private/incognito** window with a second Claude account) → connect step 04 → on the sign-in page **Create an account** with a **different email** → Allow.
3. As **B**: "List my notes." → **empty** (no discount note). **← screenshot**
4. As **B**: "Get the note with id `<paste A's id>`." → *No note has id …* **← screenshot**
5. As **B**: "List my company's members." → only B (B's own personal company).
6. Write in step 04 `NOTES.md` under "Two-account test": what A did, what B saw, and why (keys are `org:<orgId>:user:<userId>:note:…`, built from the token, never from input).

> Only one Claude account? Use **Claude for A and ChatGPT for B** — that is still two different users of my server.

---

## Part E — Screenshots

- Save as `step-0N-…/claude.png` and `step-0N-…/chatgpt.png` (extra ones: `claude-2.png` …).
- **Crop out** my email, other chats, account names and anything private (the fork is public).
- Tell Claude "screenshots saved" → it checks every file exists, looks at each for private data, then (with my OK) commits, tags `step-01-done` … `step-04-done` and pushes.
