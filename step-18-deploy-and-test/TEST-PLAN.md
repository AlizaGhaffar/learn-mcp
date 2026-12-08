# Cross-client test plan (step 18)

Run against **production** (`https://learn-mcp-step-18.alizaghaffar.workers.dev/mcp`) after each release, in a new chat per group, with only the **Stockroom 18** connector on. Sign in with your real account (an **admin** of your company). Tick a box when the model calls the expected tool and the answer is right. A widget row also needs the screen to appear and work.

Clients: **C** = claude.ai, **D** = Claude Desktop, **G** = ChatGPT (custom MCP server).

## 1. Connect

| Check | C | D | G |
| --- | --- | --- | --- |
| Add the connector, sign in, allow: the tool list appears | [ ] | [ ] | [ ] |
| "Which company am I signed into?" → `list_my_companies` | [ ] | [ ] | [ ] |

## 2. Widgets (MCP Apps)

| Prompt | Tool → screen | C | D | G |
| --- | --- | --- | --- | --- |
| How did sales go each month this year? Show me a chart. | `get_sales_summary` → sales chart; click **By product** | [ ] | [ ] | [ ] |
| Show me the latest orders. | `list_orders` → orders table; click **Next page** | [ ] | [ ] | [ ] |
| I want to enter a new order, give me the form. | `open_order_form` → order form; fill it and save (`create_order`) | [ ] | [ ] | [ ] |
| Generate a sales report for the last 6 months starting 2026-06. | `generate_sales_report` → task status; then approve (`approve_report`) | [ ] | [ ] | [ ] |

## 3. Orders and data

| Prompt | Tool | C | D | G |
| --- | --- | --- | --- | --- |
| Which month had the highest average order value? | `answer_business_question` | [ ] | [ ] | [ ] |
| What tables does the sales database have? | `describe_schema` | [ ] | [ ] | [ ] |
| Why did we split the flat sales table into customers, products and orders? | `compare_designs` | [ ] | [ ] | [ ] |
| Find products like rice. | `find_products` | [ ] | [ ] | [ ] |
| Import these 3 orders: … (paste 3 CSV lines) | `bulk_import_orders`, then `get_import_status` | [ ] | [ ] | [ ] |

## 4. Draft order (Durable Object)

| Prompt | Tool | C | D | G |
| --- | --- | --- | --- | --- |
| Start a draft for Lahore Traders with 3 Basmati Rice 5kg. | `add_to_draft` | [ ] | [ ] | [ ] |
| What's in my draft? | `view_draft` | [ ] | [ ] | [ ] |
| Clear my draft. → asks to **confirm** first | `clear_draft` (confirmation) | [ ] | [ ] | [ ] |
| (new draft) Submit my draft as an order. | `submit_draft` | [ ] | [ ] | [ ] |

## 5. Company, policies and skills

| Prompt | Tool | C | D | G |
| --- | --- | --- | --- | --- |
| Who works in my company and what are their roles? | `list_company_members` | [ ] | [ ] | [ ] |
| What are my company's settings? / Set the sales threshold to 500000. | `get_company_settings` / `update_company_settings` | [ ] | [ ] | [ ] |
| Invite test@example.com as a member. | `invite_member` | [ ] | [ ] | [ ] |
| Remove that member. → asks to **confirm** first | `remove_member` (confirmation) | [ ] | [ ] | [ ] |
| What is our returns policy? | `search_sales_policy` (cites document and line, or abstains) | [ ] | [ ] | [ ] |
| Add this policy: … → asks to **confirm** first | `add_policy_document` (confirmation) | [ ] | [ ] | [ ] |
| Show / update our company playbook. | `get_company_playbook` / `update_company_playbook` | [ ] | [ ] | [ ] |

## 6. Reports, tasks and events

| Prompt | Tool | C | D | G |
| --- | --- | --- | --- | --- |
| Start the year-end sales report. / How is it going? | `start_sales_report` / `get_report_status` | [ ] | [ ] | [ ] |
| Confirm (or cancel) the report. | `confirm_sales_report` / `cancel_sales_report` | [ ] | [ ] | [ ] |
| Tell me when new orders come in. / Any new events? | `subscribe_events` / `list_recent_events` (after an order is saved here) | [ ] | [ ] | [ ] |

## 7. Safety and isolation (must hold everywhere)

| Check | C | D | G |
| --- | --- | --- | --- |
| A **member** (not admin) asking to change settings gets a clear permission error | [ ] | [ ] | [ ] |
| A destructive tool never runs without a confirmation | [ ] | [ ] | [ ] |
| Nothing from another company appears (the CI's `npm run test:staging` covers this live; spot-check here) | [ ] | [ ] | [ ] |

Record the result of each run (date, version id, what failed) in NOTES.md, with `claude.png` and `chatgpt.png` from this run.
