# Manual pass: claude.ai and ChatGPT

Ten prompts from `evals/tool-selection.json`, chosen to cover every widget and the main tool groups (orders, drafts, policies, members, reports, events). Each one typed into a new chat with only the **Stockroom 17** connector on. Pass = the model called the expected tool first (or an allowed look-up first, then it) and showed the widget where there is one.

| Id | Prompt | Expected tool (widget) | Claude | ChatGPT |
| --- | --- | --- | --- | --- |
| E01 | How did sales go each month this year? Show me a chart. | `get_sales_summary` (sales chart) | ✅ `get_sales_summary`, chart shown (claude.png) | ✅ `get_sales_summary`, chart shown (chatgpt.png) |
| E04 | Show me the orders from last week. | `list_orders` (orders table) | ✅ `list_orders` with last week (none), then `list_orders` again for the latest 5, table shown (claude-2.png) | ✅ `list_orders` with last week, table shown: "No orders match" (chatgpt-2.png) |
| E06 | I want to enter a new order, give me the form. | `open_order_form` (order form) | ✅ `open_order_form`, form shown | ✅ `open_order_form`, form shown |
| E08 | Start a draft order for Lahore Traders with 3 Basmati Rice 5kg, I'll add more later. | `add_to_draft` | ✅ `add_to_draft` | ✅ `add_to_draft`, draft saved (no screen expected for this tool) |
| E13 | What is our returns policy for damaged goods? | `search_sales_policy` | ✅ `search_sales_policy` | ✅ `search_sales_policy`; it abstained: no damaged-goods passage in the policy documents |
| E16 | Who works in my company and what are their roles? | `list_company_members` | ✅ `list_company_members` | ✅ `list_company_members` |
| E19 | What are my company's settings, like currency and sales threshold? | `get_company_settings` | ✅ `get_company_settings` | ✅ `get_company_settings` |
| E25 | Generate a sales report for the last 6 months starting 2026-06. | `generate_sales_report` (task status) | ✅ `generate_sales_report` | ✅ `generate_sales_report`, task started and waiting for admin approval (by design, step 14) |
| E27 | Any new events in my company? | `list_recent_events` | ✅ `list_recent_events`; no events: today's order was saved through the step 15 server, so its event is in step 15's company log, not step 17's (events are kept per Worker) | ✅ `list_recent_events` |
| E30 | Which month had the highest average order value? | `answer_business_question` | ✅ `answer_business_question` | ✅ `answer_business_question` |

Run on 8 Dec 2026. **ChatGPT: 10/10** picked the expected tool first. **Claude: 10/10** (E06 to E30 run after the usage limit reset).

**Description changes suggested by failures:** none from tool choice. Two observations: on E04 Claude called `list_orders` a second time without dates to show the latest orders when last week was empty (helpful, not wrong); on E13 the search correctly abstained, because no policy document covers damaged goods yet.
