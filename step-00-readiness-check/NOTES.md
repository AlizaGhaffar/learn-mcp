# Step 00: Readiness Check — My Results

## Tool versions (checked 1 December 2026)

| Tool | Version | OK? |
| --- | --- | --- |
| Node.js | v24.13.0 | ✅ (24 or later required) |
| npm | 11.6.2 | ✅ |
| git | 2.53.0.windows.1 | ✅ |
| Wrangler (`npx wrangler --version`) | 4.169.1 | ✅ |

## The seven checks

I took the checks with Claude's help: Claude ran the technical parts, and I answered the questions that test my own understanding. A check is marked passed only if both parts were verified.

| Check | Passed? | Evidence / what I read |
| --- | --- | --- |
| 1. Git and GitHub | ✅ | Changes reviewed and secret-scanned before committing (no keys, tokens, `.dev.vars` or `.env`; history clean). Committed `step-00: readiness check`, tagged `step-00-done` and pushed to my fork only. I delegated the Git operations to Claude after approving the change summary |
| 2. The terminal | ✅ | Versions above print. Set `$env:STOCKROOM_ENV = "dev"` and read it back; a new PowerShell process printed nothing. My answer: the variable lives only in the shell process that set it, and a new window is a new process |
| 3. Reading TypeScript | 🟡 Learning | Verified by running the function: `quantity: 2.5` fails `.int()` and returns the validation message **without** calling `fetch`; a 404 returns "Stock service answered 404". I didn't pass on the first try. To study: 13.1 (predict before I run), 14.4 and 14.5 (schemas), 14.8 (`await`) |
| 4. HTTP, JSON and APIs | ✅ | `curl.exe -i https://api.github.com/repos/panaversity/learn-mcp` → `HTTP/1.1 200 OK`, `Content-Type: application/json; charset=utf-8`, `"default_branch": "main"`. A missing repo returned `404` (verified) |
| 5. SQL basics | 🟡 Learning | Ran the query in SQLite: one row, `Karachi Foods | 500` (`WHERE` removes order 12 before `GROUP BY`). I didn't pass on the first try. To study: 19.2 (keys), 19.3 blocks 2 and 3 (`JOIN`, `GROUP BY`). I'll practise it on real data in Step 05 |
| 6. Keeping secrets safe | 🟡 Learning | `.gitignore` covers `.dev.vars`, `.dev.vars.*` and `.env*` (verified with `git check-ignore`). Local secrets go in `.dev.vars`, production ones in `wrangler secret put NAME`. A leaked key must be **rotated first**; deleting the commit isn't enough. I didn't pass on the first try. To study: 14.7, field guide F0/F1/F6, 17.8. I'll practise it in Step 04 |
| 7. Working with Claude | ✅ | The bootcamp skills (`build-mcp-server`, `build-mcp-app`, `build-mcpb`) are available. `build-mcp-server` answers "remote server over HTTP" for a server Claude and ChatGPT reach over the internet. Working in the Code tab of Claude Desktop (the README's fallback). Rule: Claude commits or pushes only after my explicit approval, and I type every secret value myself |

## Security note

On 1 Dec, Claude used Wrangler's stored login token once to register my `workers.dev` subdomain. As a precaution I had it run `wrangler logout` (Cloudflare revokes that token), and I logged in again myself. From now on I enter every secret value myself.

## What I would do differently next time

Read the "Check your answers" sections only after answering, and trace code line by line (at each `if`: true or false, and does it `return`?) instead of guessing.
