# Repository Analysis: learn-mcp (my fork)

_Prepared 1 December 2026. My own planning file, not a bootcamp file._

## What the repo is

**Build and Sell MCP Apps: The CCDV-F Bootcamp Part I** by Panaversity. A 22-stage (Step 00 to 21) hands-on bootcamp in which I build one remote MCP server for a fictional client, **Stockroom**, and grow it step by step into a multi-tenant, tested, billed MCP app. It doubles as the entry for Pakistan's FDE Hackathon (deadline **Sunday 13 December 2026, 11:59 PM PKT**).

The repo ships **instructions only**. Each `step-NN-*/` folder contains just a `README.md` (what to build, book lessons, prompts, checklist). There is **no starter or solution code**: all code is mine, written with Claude, in my fork.

## Current state of my fork (verified)

| Item | State |
| --- | --- |
| Remote `origin` | `https://github.com/AlizaGhaffar/learn-mcp.git` (my fork). No `upstream` remote configured |
| Branch | `main`, clean at `b7dc8bb` |
| Tags | none yet |
| Step folders | 22 folders, each with only `README.md` |
| Code written | none |

## Layout

```
README.md, AGENTS.md, CLAUDE.md, SUBMITTING.md   bootcamp-owned: never edit (sync conflicts)
.claude/skills/                                  vendored Anthropic skills: never edit
docs/                                            learner guides (method, stack, costs, skills map, hackathon)
assets/                                          diagrams
step-NN-<name>/README.md                         bootcamp-owned instructions per step
step-NN-<name>/NOTES.md                          MY write-up per step (live /mcp URL first)
step-NN-<name>/claude.png, chatgpt.png           MY screenshots per step
```

My own planning files (this one, `ROADMAP.md`, `TODAY_SPRINT.md`, `PROGRESS.md`) live at the root. They don't collide with any bootcamp file.

## Rules that shape every step

1. **Self-contained steps.** Each step starts as a copy of the previous step's code (skip `README.md`, `NOTES.md`, `node_modules/`, `.wrangler/`, `dist/`, `.dev.vars`) and renames the Worker to `learn-mcp-step-NN`. Never import across step folders.
2. **Prescribed stack** (do not swap): TypeScript strict, TypeScript 7 type-check only, Wrangler/esbuild bundling, Cloudflare Workers, stateless `createMcpHandler` from `agents/mcp/server` with MCP SDK v2 (never `McpAgent`), Streamable HTTP at `/mcp`, KV (notes, steps 2–4), Better Auth + D1 (step 4), Neon Postgres (step 5+), Hyperdrive + forced RLS (step 6+), pgvector + `@cf/baai/bge-m3` (step 8+), React MCP Apps widgets via `@modelcontextprotocol/ext-apps` (step 9+).
3. **Spec 2026-07-28.** Stateless: no sessions, no `initialize` handshake, no Sampling/Roots/Logging/HTTP+SSE.
4. **No state in Worker memory** between requests.
5. **Multi-tenancy is first class.** From step 4 every user belongs to a company; company comes only from the verified token, never from tool input. From step 7 a cross-tenant test suite must pass; a leak is an automatic fail.
6. **Human in the loop.** Claude never commits or pushes. I review, commit, tag (`step-NN-done`) and push in GitHub Desktop.
7. **Secrets** only in `.dev.vars` (git-ignored, verified) and `wrangler secret put`; commit `.dev.vars.example`.
8. **Deploy only when asked.** A deploy publishes a public URL.

## Grading (SUBMITTING.md §9)

Each step /10, pass at 7: Claude works (2), ChatGPT works (2), builds what's asked (2), design/code quality (1), security & tenant isolation (2), NOTES.md (1). **Milestone steps 4, 8, 10, 15, 18, 21 need a recorded project defence** (pass/fail, up to 5 min, in my own words). Capstone /20, pass at 14.

Automatic fails: cross-tenant leak, committed unrotated secret, unreachable server URL, copied code.

## Every graded step needs evidence I must produce myself

- Live deployed Worker with its `/mcp` URL at the top of `NOTES.md`
- `claude.png` and `chatgpt.png` screenshots (cropped of private info)
- `step-NN-done` tag pushed
- Defence video for milestone steps

These cannot be produced by an AI alone: they need my Cloudflare login, my Claude/ChatGPT accounts, my screen and my voice.

## Local environment (verified 1 Dec 2026)

| Tool | Version | OK? |
| --- | --- | --- |
| Node.js | v24.13.0 | ✅ (needs 24+) |
| npm | 11.6.2 | ✅ |
| git | 2.53.0.windows.1 | ✅ |
| Wrangler (via npx) | 4.169.1 | ✅ installed; **not logged in** |
| `.gitignore` | ignores `.dev.vars`, `.dev.vars.*`, `.env*`, `node_modules/`, `.wrangler/` | ✅ |
| GitHub API reachability | `HTTP/1.1 200`, `default_branch: main` | ✅ |

## Risks spotted

- **Accounts:** Cloudflare not logged in; Neon account status unknown; ChatGPT custom MCP server needs an eligible plan.
- **Brand-new APIs:** MCP SDK v2, spec 2026-07-28, `createMcpHandler`, TypeScript 7 and Skills over MCP are recent. The vendored `build-mcp-server` skill still shows the deprecated `McpAgent`; follow the step prompts instead.
- **Neon Free plan** allows 10 branches per project; one branch per step from step 5 means deleting graded branches.
- **Time:** the bootcamp's own estimate for steps 1–10 is 56–70 hours.
