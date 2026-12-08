# Distribution: listing Stockroom in Claude's and ChatGPT's directories

Step 20 prepares the submission; it does **not** submit. This file is the checklist a reviewer works through, the materials they need, and what is still missing.

- **Server:** `https://learn-mcp-step-20.alizaghaffar.workers.dev/mcp` (Streamable HTTP, MCP 2026-07-28)
- **Auth:** OAuth 2.1 through Better Auth (Client ID Metadata Documents preferred, Dynamic Client Registration supported). No static bearer tokens.
- **Public pages:** `/pricing`, `/privacy`, `/terms` on the same origin (no sign-in).
- **Billing:** Stripe **test mode** only. Payment happens on Stripe's page, opened by URL-mode elicitation or a plain link; the plan changes only through the signed webhook.

## 1. Directory checklist

✅ done · ⚠️ partly · ❌ not yet

| Area | Requirement | Status | Evidence |
| --- | --- | --- | --- |
| Auth | OAuth (CIMD or DCR), not a static token | ✅ | Step 4 onward; `src/auth.ts`, protected-resource metadata at `/.well-known/oauth-protected-resource` |
| Tenancy | One company per connection, from the verified token; no tool takes a company id | ✅ | Steps 7 to 19 cross-tenant suites; `test/auth.test.ts` checks every input schema |
| Tool names | ≤ 64 characters, snake_case | ✅ | All 35 tools |
| Tool annotations | Honest `readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint` on every tool | ✅ | `test/auth.test.ts` lists each tool's expected kind; `upgrade_plan` has `openWorldHint: true` (it reaches Stripe) |
| Tool titles | A human-readable title on every tool | ⚠️ | Each tool has a top-level `title`; the vendored checklist also asks for `annotations.title`. Add it before a real submission |
| Destructive actions | Confirmed by the user, sealed to the company and user | ✅ | Step 16 `confirmGate`; step 20 adds the usage confirmation on `start_sales_report` |
| Payments | No card details in chat; checkout on the provider's own page | ✅ | `upgrade_plan` → URL-mode elicitation to Stripe Checkout, link fallback; the widget has no checkout (`test-widgets/my-plan.test.tsx`) |
| Usage limits | Checked on the server, per company, on every call | ✅ | `src/plan-gate.ts`, `tests/billing/` |
| Widgets: theming | Host theme and CSS variables, transparent background | ✅ | `widgets/shared.tsx` (`useHostStyles`, `useDocumentTheme`) |
| Widgets: layout | Inline height ≤ 500 px, no nested scroll, 44 pt touch targets, WCAG AA in both themes | ⚠️ | The dashboard with five panels can pass 500 px; buttons are about 32 px tall. Check and fix before submitting |
| Widgets: links | `app.openLink` only; declare allowed link origins | ⚠️ | `get_my_plan` uses `openLink` for `/pricing`; add the Worker's origin to *Allowed link URIs* in the submission form |
| Widgets: CSP | No external domains | ✅ | `src/widgets.ts`: every resource declares none |
| Privacy policy | Public URL | ⚠️ | `/privacy` is a **draft**; needs a real contact and a real data-deletion process |
| Terms | Public URL | ⚠️ | `/terms` is a **draft** |
| Support contact | An email or page for users | ❌ | Not set up (bootcamp project) |
| Screenshots | 3 to 5 PNGs, ≥ 1000 px wide, the app's response only, no prompt text | ❌ | Step screenshots (`claude.png`, `chatgpt.png`) show the prompt; take cropped ones for the directory |
| Test account | Reviewer can sign in and see data | ⚠️ | Plan below; account not created yet |
| Logs and abuse | Rate limits, no secrets or rows in logs | ✅ | Step 11 rate limit, step 17 observability, `SECURITY.md` |
| Live payments | Stripe live mode | ❌ | Deliberately not: this server refuses live keys and live-mode events |

## 2. Claude's Connectors Directory

What Anthropic's submission asks for, and what we would send:

| Field | Value |
| --- | --- |
| Name | Stockroom |
| One-line description | Your company's sales, orders and reports, asked in plain words, with dashboards in the chat. |
| Server URL | `https://learn-mcp-step-20.alizaghaffar.workers.dev/mcp` |
| Auth | OAuth |
| Category | Business / Sales |
| Privacy policy | `https://learn-mcp-step-20.alizaghaffar.workers.dev/privacy` |
| Terms | `https://learn-mcp-step-20.alizaghaffar.workers.dev/terms` |
| Pricing | `https://learn-mcp-step-20.alizaghaffar.workers.dev/pricing` (Free 300 units, Team $29 / 5,000, Business $99 / 25,000) |
| Example prompts | "How did we do last quarter? Give me the big picture." · "Show me Quetta Mart's orders." · "I need to enter a new order." · "What plan are we on?" |
| Screenshots | `directory/claude-1.png` … `claude-4.png` (to take: dashboard, orders table, order form, my plan) |
| Allowed link URIs | `https://learn-mcp-step-20.alizaghaffar.workers.dev` |

Directory or custom connector: until the items marked ❌ and ⚠️ are fixed, Stockroom stays a **custom connector** shared with each customer company by URL, which needs no review.

## 3. ChatGPT's plugin directory

OpenAI's flow: create the plugin from the MCP server URL in the developer platform, fill in the listing, upload screenshots, give test credentials, submit for review.

| Field | Value |
| --- | --- |
| MCP server | the same URL, OAuth |
| Listing | the same name, description, prompts, privacy and terms links |
| Screenshots | `directory/chatgpt-1.png` … (the same four screens in ChatGPT) |
| Test credentials | the reviewer account below |
| Notes for the reviewer | Billing is Stripe test mode: use card 4242 4242 4242 4242, any future date, any CVC |

## 4. Test account plan for reviewers

1. Create `reviewer@stockroom.test` (a password the reviewer gets through the submission form only, never in this repo).
2. Its company **Reviewer Co** gets the demo data (`staging.copy_demo_company`), so every tool has something to show.
3. Put Reviewer Co on the **Team** plan by a test-mode Checkout, so reports and imports work, and reset its usage at the start of the review.
4. Make the reviewer an **admin**, so the upgrade path can be tried; give a second account, `reviewer-member@stockroom.test`, the member role to show the refusals.
5. After the review: remove both accounts and the company's rows.

## 5. Still missing before a real submission

1. `annotations.title` on every tool.
2. Widget layout pass: dashboard height, 44 pt touch targets, contrast in dark mode.
3. A real privacy policy and terms (an owner, a contact address, how to delete data), reviewed by a person.
4. A support contact.
5. Directory screenshots: 3 to 5 per directory, cropped, at least 1000 px wide.
6. The reviewer accounts (section 4).
7. For real customers: Stripe live mode, which this server refuses on purpose; switching needs a deliberate code change, live keys kept off the build machine, and Stripe's own account review.
