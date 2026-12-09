# Step 09: Generative UI with MCP Apps — Notes

**Live MCP URL:** https://learn-mcp-step-09.alizaghaffar.workers.dev/mcp

## What I built

The step 08 server, now with **screens**: tools return interactive React widgets that render inside the chat, and the model picks which one fits the request. Fixed screens (book lesson 20.10): I built each one ahead of time; the model chooses one and the tool fills it with the signed-in company's data. Composing screens from approved parts comes in step 19.

| Screen | Shown by | What the user can do |
| --- | --- | --- |
| **OrdersTable** | `list_orders` | Read the orders as a real table; **Next page** (calls `list_orders` again with the same filters and the next cursor) |
| **SalesChart** | `get_sales_summary` | See revenue as bars; switch **by month / product / customer** (calls `get_sales_summary` again) |
| **OrderForm** | new tool `open_order_form` | Pick a customer and products, see the total at today's prices, **Place order** (calls `create_order`) |

Everything else (policy search, settings, members…) stays text: a screen is only worth it when a table, chart or form beats text (book lesson 20.2).

## How it works (MCP Apps in plain words)

1. A tool declares `_meta.ui.resourceUri = "ui://stockroom/orders-table.html"`. Its handler returns **data** (`structuredContent`) plus a **text summary**, never HTML.
2. The server also registers that `ui://` URI as a **resource** with mime type `text/html;profile=mcp-app`. The host reads it and shows it in a **sandboxed iframe** in the chat, then passes the tool's result into it (`ontoolresult`).
3. Inside the iframe the widget can call the server's tools back through the host (`app.callServerTool`). It can't reach the network itself: the resources declare **no external domains**, so the iframe's CSP blocks everything else.
4. A client that doesn't render screens ignores `_meta.ui` and just shows the text, so nothing breaks (book lesson 20.9).

```
model ──calls──▶ list_orders ──result: structuredContent + text──▶ host
host ──reads──▶ ui://stockroom/orders-table.html ──▶ iframe (React table)
iframe ──"Next page" = callServerTool(list_orders, {cursor})──▶ host ──▶ /mcp (same token, company re-checked)
```

## Files

| Path | What |
| --- | --- |
| `widgets/shared.tsx` | `useWidget` (connects with `useApp`, receives the result and the model's arguments, applies the host's styles), `callTool`, `readResult`, `Frame` |
| `widgets/orders-table.tsx`, `sales-chart.tsx`, `order-form.tsx` | Each has a plain **View** (just props → HTML, tested on its own) and a small wrapper that talks to the host |
| `widgets/styles.css` | One stylesheet: host colours when given, readable fallbacks, light and dark |
| `scripts/build-widgets.mjs` | **Vite + vite-plugin-singlefile** bundles each widget into ONE HTML file (React and the ext-apps runtime inlined, about 451 KB each) and writes it as a string module in `src/widgets-built/` (generated, git-ignored) |
| `src/widgets.ts` | Registers the three `ui://` resources (`registerAppResource`) |
| `src/server.ts` | `registerAppTool` links the tools to their screens; new `open_order_form` |
| `package.json` | `build:widgets`; `pretest`, `predeploy` and `typecheck` rebuild the widgets first |

Only the **standard** `@modelcontextprotocol/ext-apps` APIs are used (no `window.openai`, nothing Claude- or ChatGPT-specific), so one bundle serves both clients.

## Tenant isolation (the part a grader will ask about)

- A widget **never decides who it is**. The server gives it data already scoped to the signed-in company, and when the widget calls a tool back, the call travels through the host to the **same `/mcp` gate**: same token, same membership and role re-check, same `forTenant()` and row-level security. A widget can't ask for another company's data any more than the model can.
- The widget HTML is **identical for every company** and contains no data (tested: two different users read byte-identical HTML). Data only arrives with tool results.
- `open_order_form` lists only this company's customers and products (200 at most each); tested with a second company's customer and product, and again with the company filter removed (RLS alone holds).
- Text from the data is rendered by React, so a customer named `<img onerror=…><script>…` shows as plain text (tested).
- `create_order` through the form gives the **same** "not found" for a missing customer and another company's (tested).

## Payload size, theming, accessibility

- **Size:** a full page of 25 orders is a few KB and a summary at most 25 groups; the form's menus are capped at 200 + 200. All far below the ~150,000-character cap hosts put on a tool result (tests assert the limits).
- **Theming:** colours come from the host's CSS variables (`useHostStyles`) with fallbacks, and there are light and dark variants. I checked both in a browser. Two things I fixed that way: the bars' lengths weren't comparable because the number column's width changed per row (now fixed), and the dark theme's primary button had white text on light blue (now dark text).
- **Accessibility:** a real `<table>` with caption and `scope`; labelled form fields; `aria-pressed` on the grouping buttons; `role="alert"` for errors and `role="status"` for updates; bars carry their numbers as text (and orders/units for screen readers); buttons are disabled while loading.

## Letting the model choose (prompts that should each give a different screen)

The tool descriptions tell the model what each screen is for (`ORDERS TABLE`, `BAR CHART`, `ORDER FORM`) and when to use the text-only tools instead.

| Prompt | Expected |
| --- | --- |
| "Show me my latest orders." | **OrdersTable** (`list_orders`) |
| "Show me Quetta Mart's orders from November." | OrdersTable with filters; **Next page** keeps them |
| "Chart my sales by product." / "Compare my monthly revenue." | **SalesChart** (`get_sales_summary`) |
| "I want to enter an order." | **OrderForm** (`open_order_form`) |
| "Place an order for Quetta Mart: 2 Cooking Oil 5L." | no form: `create_order` directly (everything was given) |
| "Who are my best customers?" | text (`answer_business_question`) |

## Verified (2 Dec 2026)

- `npm run typecheck` (builds the widgets, `tsc` for the server and for the widgets) passes. `npm test` **159/159**: the 125 from step 08 (one updated for the new tool) plus
  - 8 server contract tests (which tool shows which screen; the descriptions; the three `ui://` resources served with the MCP Apps mime type, self-contained, no outside scripts or styles, no `window.openai`; the HTML identical for every caller; a resource needs sign-in);
  - 10 data tests on a real Postgres (isolation of the form's menus, payload sizes, "Next page" without overlap, regrouping gives the same total, the order the form places, the other-company refusal);
  - 16 rendering tests (table, chart and form HTML, empty and error states, disabled buttons, hostile text escaped, `readResult`/`callTool` never throw and never send a company).
- Rendered all three screens with realistic data in a browser, in light and dark.
- Deployed and checked over HTTPS (see below), then tested in **Claude and ChatGPT** (see below).

## Deployed and tested in Claude and ChatGPT (2 Dec 2026)

- Own D1 `learn-mcp-step-09-auth`, KV `SETTINGS-step-09`, Hyperdrives `learn-mcp-step-09` and `…-enterprise` (both `stockroom_app`, caching off), the `AI` binding, my own `BETTER_AUTH_SECRET`. Upload 5.3 MB (1.08 MB compressed), well inside the free plan.
- **Live check (new company):** 16 tools; `list_orders`, `get_sales_summary` and `open_order_form` each carry their `ui://` screen; the three resources read back as `text/html;profile=mcp-app`, about 451 KB each, with a `#root` and no remote scripts; a new empty company gets "No orders match" and an empty form.
- **Test companies** (seeded by my one command): *ghaffar's* and *ghaffaar's* (the same person signed up twice) on the shared database with the standard policies, and *Arisha's* on the enterprise tier with its own database and the strict policies.

| Prompt | Claude | ChatGPT |
| --- | --- | --- |
| "Show me my latest orders" | ✅ **table**, 10 orders, Next page (`claude.png`) | ✅ table (Arisha's company, enterprise database) (`chatgpt.png`) |
| "Chart my sales by product" | ✅ **chart** with By month / product / customer (`claude-2.png`) | ✅ chart (`chatgpt-2.png`). ChatGPT then also drew **its own** chart and table below ours |
| "I want to enter an order" | ✅ **form**; placing an order worked: `SO-20261202-2C67` (`claude-3.png`) | ✅ form; `SO-20261202-64E8` (`chatgpt-3.png`) |

The form's **Place order** is the callback `create_order` through the host, so it works in both clients, and each client chose the right screen from the prompt without being told.

**Behaviour to remember:** after a successful order the form resets to one default line, so the "Total at today's prices" under the button is the next order's total, while the green message shows the order just placed (this is why the first shows 1,650 and the second 13,950).

### What the real clients showed that my tests and my own browser check didn't

1. **Faint bars in Claude.** Claude's host gives a very pale `--color-background-info`, so bars drawn in it nearly vanished against the track (ChatGPT's value happened to be stronger). Fix: bars use the host's `--color-text-info` (a solid blue) with a fallback.
2. **The Remove button overlapped the quantity box in Claude.** A native `<input>` is about 170 px wide, wider than its 90 px grid cell. Fix: `width: 100%; min-width: 0` on controls and `minmax(0, 1fr)` on the grid.
   Both reproduced in a browser with Claude-like host colours at 440 px wide, and are fixed there. Two tests now guard them. **Deployed afterwards (2 Dec), and checked on the live server**: the served `sales-chart.html` and `order-form.html` carry the solid bar colour, `width:100%;min-width:0` on the controls and `minmax(0,1fr)`. The screenshots above are from before the fix.

## Known gaps

- `npm audit` reports 4 high findings, all one issue in `ws` (a DoS through unbounded pong replies) inside **Miniflare**, i.e. the local test and dev tools, not in the deployed Worker; `npm audit fix` would downgrade `wrangler` to a 3.x release, which I did not do. The same 4 were already there in step 08. I'll re-check when Wrangler updates.
- The widgets have no automated test inside a real host iframe; that is what the client checklist below is for.

## Deploy steps (to do)

1. Neon: branch `step-09` from `step-08` (never auto-delete).
2. Me, with the step-09 **owner** string: `npm run db:migrate-all` (nothing new to apply) and `npm run db:setup-connector -- learn-mcp-step-09=neondb learn-mcp-step-09-enterprise=enterprise`.
3. Own D1 + KV `SETTINGS-step-09`, my `BETTER_AUTH_SECRET`, deploy; then my companies' data (`db:seed`, `tenant:set-tier`, `npm run embed`) as in step 08.
4. Test in Claude and ChatGPT with the checklist below.

## Client test checklist (Claude web and Desktop, ChatGPT)

- [ ] **Renders:** each prompt above shows its screen, not only text.
- [ ] **Theme:** switch the app between light and dark; the screen follows.
- [ ] **Callbacks:** Next page, the grouping buttons, and Place order all work and show their result; Place order shows the new order ref.
- [ ] **Errors:** place an order with a customer that doesn't exist (type it in the chat, not the form) → a calm message; turn off the network briefly and click Next page → "The request couldn't be completed".
- [ ] **Isolation:** with the second account, the table/chart/form show only that company's data.
- [ ] **Fallback:** note any client that shows only text, and that the text still answers.
- Note anything that behaves differently between clients here.

## Defence pointers

- Tool → resource → iframe → callback, and why a widget can't cross a company line.
- Why the screens are fixed (model chooses, doesn't design), and where step 19 differs.
- One change I made after looking at the real screen (bar alignment, dark-theme contrast).

## What I would do differently next time

_To fill in._

## Retired from the live server (7 Dec 2026)

To make room for step 14 on the free plans, I deleted this step's two Hyperdrive configs (`learn-mcp-step-09` ad2c9109…, `learn-mcp-step-09-enterprise` 7d4c45c0…). The Worker is still deployed but can no longer reach Neon, so its live URL no longer answers data questions. The code, tests, screenshots and the `step-09-done` tag are unchanged. The Neon branch `step-09` stays, because `step-10` was branched from it.

## Reflection

**Learned:** The text a widget shows is data, not code, so it must be shown as plain text.
**Hard:** In the light and dark themes the bars' lengths were wrong. And a customer named <script> had to show as plain text, to prevent XSS.
**Next on my own:** I will read the OWASP XSS guide.
