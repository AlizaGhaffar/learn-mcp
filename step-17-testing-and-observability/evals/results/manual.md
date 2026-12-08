# Manual pass: claude.ai and ChatGPT

Ten prompts from `evals/tool-selection.json`, chosen to cover every widget and the main tool groups (orders, drafts, policies, members, reports, events). Each one typed into a new chat with only the **Stockroom 17** connector on. Pass = the model called the expected tool first (or an allowed look-up first, then it) and showed the widget where there is one.

| Id | Prompt | Expected tool (widget) | Claude | ChatGPT |
| --- | --- | --- | --- | --- |
| E01 | How did sales go each month this year? Show me a chart. | `get_sales_summary` (sales chart) | _to fill_ | _to fill_ |
| E04 | Show me the orders from last week. | `list_orders` (orders table) | _to fill_ | _to fill_ |
| E06 | I want to enter a new order, give me the form. | `open_order_form` (order form) | _to fill_ | _to fill_ |
| E08 | Start a draft order for Lahore Traders with 3 Basmati Rice 5kg, I'll add more later. | `add_to_draft` | _to fill_ | _to fill_ |
| E13 | What is our returns policy for damaged goods? | `search_sales_policy` | _to fill_ | _to fill_ |
| E16 | Who works in my company and what are their roles? | `list_company_members` | _to fill_ | _to fill_ |
| E19 | What are my company's settings, like currency and sales threshold? | `get_company_settings` | _to fill_ | _to fill_ |
| E25 | Generate a sales report for the last 6 months starting 2026-06. | `generate_sales_report` (task status) | _to fill_ | _to fill_ |
| E27 | Any new events in my company? | `list_recent_events` | _to fill_ | _to fill_ |
| E30 | Which month had the highest average order value? | `answer_business_question` | _to fill_ | _to fill_ |

**Description changes suggested by failures:** _to fill_
