# Stockroom Inventory: client file

The client is a small distributor or retailer (a real business, or a classmate playing one). Sections 1, 4 and 5 are filled in **with that person**; sections 2 and 3 are the proposal I take to them.

## 1. Discovery notes (30-minute interview)

_To fill during the interview._ Questions to ask:

1. How do you know today what's in stock? (paper register, Excel, WhatsApp, memory)
2. How often do you run out of something, and what does it cost you when you do?
3. Who decides what to reorder, and who may approve an order? Is there an amount above which the owner must approve?
4. How do you place orders with suppliers (phone, WhatsApp, email)? How long do deliveries take?
5. What happens when a delivery arrives short or damaged?
6. How many products (SKUs) and suppliers do you have? How many people touch stock?
7. Do your staff already use ChatGPT or Claude on their phones or computers?
8. What would make this worth paying for every month?

| Question | Their answer |
| --- | --- |
| 1 | |
| 2 | |
| 3 | |
| 4 | |
| 5 | |
| 6 | |
| 7 | |
| 8 | |

## 2. Proposal (one page)

**Problem.** Stock is tracked by hand, so items run out before anyone notices, reorders depend on one person's memory, and nobody can say quickly what is on order or whether a delivery arrived complete.

**What you get.** Your staff run the stockroom by asking Claude or ChatGPT in plain language:

- "What's running low?" shows a stock table with low and out-of-stock items.
- "Help me reorder from Karachi Paper Co." opens a reorder form with suggested quantities; the order is built over several messages and submitted with one word.
- Orders at or under your approval limit go out automatically; larger ones wait for a manager, with a daily reminder, and nothing is sent without that approval.
- "The delivery for PO-12 arrived, 4 chairs short" updates stock and records the shortfall.
- "Give me a dashboard" shows stock value, low stock, open orders and best sellers.
- Each company's data is kept separate from every other company's, and staff and managers have different rights.

**In scope.** Products, suppliers, stock counts, sales out, adjustments with reasons, purchase orders with approval and delivery tracking, a dashboard, staff invitations, monthly plans.

**Out of scope (for now).** Emailing orders to suppliers (recorded only in this version), importing products from a spreadsheet, barcode scanning, accounting or invoicing, connection to a point-of-sale system. Each can be quoted separately.

**Timeline.** Setup in one session: create the company, load products and suppliers, record an opening count, train the staff in 30 minutes.

## 3. Price

| Plan | Monthly | Includes |
| --- | --- | --- |
| Free | $0 | 300 units a month, stock and dashboard, no purchase orders |
| **Team (suggested)** | **$29** | 5,000 units a month, purchase orders with approval |
| Business | $99 | 25,000 units a month |

A unit is roughly one request to the assistant (a dashboard is 2 or 3, submitting an order is 5). A 5-person stockroom uses about 1,000 to 2,000 units a month.

**The costs behind it.** Per company, the running cost is under a dollar a month at this size (Cloudflare Workers requests, Durable Object calls, Neon queries and a few Workflow steps per order). Shared across all customers: the Cloudflare Workers Paid plan ($5 a month for the account), Neon's paid plan once past its free limits, and Stripe's fee on each payment. The price is set by the value: one avoided stock-out or an hour or two of a clerk's time a month covers it.

## 4. Demo notes and feedback

_To fill after the live demo (follow the demo script in NOTES.md)._

| What we showed | Their reaction | Change requested |
| --- | --- | --- |
| | | |

## 5. Acceptance tests (in their words)

_Agree five tests with them before the demo, then mark each after they try the app themselves._

| # | Test (their words) | Passed? | Notes |
| --- | --- | --- | --- |
| 1 | | | |
| 2 | | | |
| 3 | | | |
| 4 | | | |
| 5 | | | |
