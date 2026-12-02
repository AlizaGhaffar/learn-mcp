# ChatGPT screenshots for Steps 01–06

_Each graded step gives 2 of 10 points for "works in ChatGPT", shown by `chatgpt.png` in the step's folder. Steps 07, 08 and 09 already have theirs._

## One-time setup in ChatGPT

1. Open ChatGPT in the browser (chatgpt.com), signed in.
2. **Settings → Apps & Connectors** (older name: Plugins). If you don't see "Create", open **Advanced settings** and turn on **Developer mode**.
3. **Create** a connector for each step below: name, the `/mcp` URL, **Authentication:** *No authentication* for steps 1–3, **OAuth** for steps 4–6.
4. In a chat, type `@` and pick the connector's name, then your prompt (like you did for Stockroom 08 and 09). Use **one connector per chat**, so ChatGPT can't pick another step's tools.

| Step | Connector name | URL | Sign-in |
| --- | --- | --- | --- |
| 01 | Stockroom 01 Hello | `https://learn-mcp-step-01.alizaghaffar.workers.dev/mcp` | none |
| 02 | Stockroom 02 Notes | `https://learn-mcp-step-02.alizaghaffar.workers.dev/mcp` | none |
| 03 | Stockroom 03 Resources | `https://learn-mcp-step-03.alizaghaffar.workers.dev/mcp` | none |
| 04 | Stockroom 04 Auth | `https://learn-mcp-step-04.alizaghaffar.workers.dev/mcp` | OAuth |
| 05 | Stockroom 05 Sales | `https://learn-mcp-step-05.alizaghaffar.workers.dev/mcp` | OAuth |
| 06 | Stockroom 06 Orders | `https://learn-mcp-step-06.alizaghaffar.workers.dev/mcp` | OAuth |

**For steps 4, 5 and 6, sign in with the SAME email and password you used in Claude** (on the sign-in page leave it on "Sign in", don't click "Create an account"). Then ChatGPT lands in the company that already has your notes and your sales data, so nothing needs seeding again.

## What to ask, and which picture to keep

**Step 01** (`step-01-hello-world/chatgpt.png`)
- `@Stockroom 01 Hello Use the greet tool to greet Ayesha.` 📸 (this is the picture)
- Optional: `What time is it in Asia/Karachi?`

**Step 02** (`step-02-tool-design/chatgpt.png`): the model must **choose the right notes tool**
1. `@Stockroom 02 Notes Note that Ali at Karachi Foods wants the new price list by Friday. Tag it pricing.` → create_note
2. `What notes do I have for Karachi Foods?` → list_notes 📸
3. Optional second picture (`chatgpt-2.png`): `Delete the price list note.` → ChatGPT should ask you to confirm

**Step 03** (`step-03-resources-and-prompts/chatgpt.png`): a note as a **resource** and the **prompt**
1. `@Stockroom 03 Resources Note that Bilal at Lahore Traders asked for 30-day credit terms. Tag it credit.`
2. Try to attach the note or run the prompt from the **+** menu. **ChatGPT may not show resources or prompts.** If it doesn't, that is allowed by the checklist: take the picture of the tool call in step 1 (📸 `chatgpt.png`) and tell me what the menu showed, and I'll write it in NOTES.

**Step 04** (`step-04-auth/chatgpt.png`): **signing in** and using your own notes
1. Add the connector and click Connect: the **sign-in page of my server** opens → sign in → **Allow**. 📸 the Allow page, if you can
2. `@Stockroom 04 Auth Note that Sana at Quetta Mart wants samples.` then `List my notes.` 📸
3. **Two-account test (optional but good):** make a **second** account (different email, on the same sign-in page) in a private window, and ask `List my notes.` → it must be empty. 📸 `chatgpt-2.png`

**Step 05** (`step-05-relational-databases/chatgpt.png`)
1. `@Stockroom 05 Sales Explain how my sales database is designed.` 📸
2. `Who are my best customers?` 📸 (`chatgpt-2.png`)

**Step 06** (`step-06-neon-production/chatgpt.png`)
1. `@Stockroom 06 Orders Show me my latest 5 orders, then the next page.` 📸
2. `Create an order for Quetta Mart: 2 Cooking Oil 5L and 1 Sugar 5kg.` 📸 (`chatgpt-2.png`)

## Before you send me a picture

- Look for your **email address**, other chats in the sidebar, and keys: crop them out. (Company names like "Aliza's company" are fine.)
- Send the pictures here in the chat and say which step each is for. I'll put them in the step folders, check them, and, with your OK, make one commit and tag **`step-0N-done-v2`** for each step (the bootcamp's way to add something after a tag; the grader reads the highest version).

## If something goes wrong

- **ChatGPT can't add a custom connector on your plan:** tell me what the page says; I'll write it in NOTES.
- **The sign-in page loops or says the link is invalid:** start again from "Connect"; the link expires after 10 minutes.
- **ChatGPT answers without using the tool:** start a new chat and put the `@Stockroom …` first.
