# Defence video: a map, not a script

The grader wants **your own words**: an AI script read aloud does not count. This page only says *what* to show and *where it is* in the code. Open each file yourself, read it, and explain it as you would to a client. (This file is just for preparing; you don't have to commit it.)

**Length:** up to 10 minutes. **Record with:** Windows **Snipping Tool → Record**, the Xbox Game Bar (`Win + G`), or [Loom](https://www.loom.com). Screen and microphone on. **Upload:** YouTube **Unlisted** (like steps 15 and 18). Then the link goes into this step's NOTES.md and the form.

Before recording, close anything with emails, tokens or `.dev.vars` on screen.

## 1. It works (under 1 minute)

In Claude, signed in to the grocery company: ask "What's running low?" (stock table), then "Give me a dashboard" (dashboard). Optional: "Do we stock A4 paper?" → nothing, because A4 belongs to the other company.

## 2. One tool end to end: `list_stock` (about 4 minutes)

Follow one call in this order, and at each stop say in your own words **what happens here and why**:

| Stop | File | What to point at |
| --- | --- | --- |
| a. The request arrives with a token | [src/index.ts](src/index.ts), around line 50 and 118 | `requireMcpAuth` checks the token: signed by us, not expired, and its **audience** is this `/mcp` (`MCP_RESOURCE` in [src/auth.ts:22](src/auth.ts)) |
| b. Who and which company | [src/tenant.ts:29](src/tenant.ts) `resolveTenant` | `orgId` comes from the token's claim; the role is read **again from D1** on every call (`roleIn`), so a removed person is refused |
| c. Plan check | [src/index.ts](src/index.ts) around line 95 `billingGate` | units counted per company before the tool runs |
| d. The tool | [src/server.ts:299](src/server.ts) `list_stock` | the input schema (search, low_only, supplier, limit: no company field), the annotation `readOnlyHint`, and `_meta.ui` pointing at the stock-table widget |
| e. The transaction | [src/db.ts:20](src/db.ts) `forTenant` | `BEGIN`, then `set_config('app.tenant_id', …, true)` and `search_path = inventory`, then COMMIT |
| f. The query | [src/inventory.ts](src/inventory.ts) `listStock` and `STOCK_SQL` | on hand = **sum of the stock ledger**, on order = open PO lines; keyset paging by SKU |
| g. Back to the model | [src/server.ts](src/server.ts) end of `list_stock` | a short text summary for the model + `structuredContent` the widget draws |
| h. The screen | [widgets/stock-table.tsx](widgets/stock-table.tsx) | the widget receives the tool result and renders the table and badges |

## 3. One tenant-isolation decision: forced row-level security (about 2 minutes)

Questions to answer in your own words:

- **Where does the company come from?** Only the verified token (stop b). No tool has a company or user input; the test in [test/auth.test.ts](test/auth.test.ts) checks every tool's schema for that.
- **What stops another company's rows?** [db/migrations/0102_inventory_tables.sql](db/migrations/0102_inventory_tables.sql) around line 127: every table has RLS **forced**, with a policy on `app.tenant_id`, and the app role is `NOBYPASSRLS` ([0101_inventory_schema.sql:16](db/migrations/0101_inventory_schema.sql)). Even a query with a missing `WHERE org_id` returns only this company's rows, and with no company set it returns **nothing**.
- **Which test proves it?** [test-db/inventory.test.ts:79](test-db/inventory.test.ts) (the data matrix), line 97 (fails closed) and line 112 (searching for the other company's product finds nothing). Run `npx vitest run --project db` on camera if you like.

## 4. One change you made (about 1 minute)

Pick one you actually saw. Real ones from this build:

- The first live calls failed with SQLSTATE **42P01**: the migration had gone to the wrong database (`enterprise`). The fix: `scripts/migrate.ts` now refuses any database except `neondb` / `stockroom_staging`, plus `npm run db:check`.
- "Help me reorder from Karachi Paper Co" said *nothing to reorder* for a supplier the company doesn't have. Now it's an error listing the company's own suppliers ([src/inventory.ts](src/inventory.ts) `resolveSupplier`), with a test.
- Auto-approval used to throw if the approval limit changed mid-run (the Workflow step would retry). Now it's one guarded `UPDATE … AND total <= limit` ([src/purchasing.ts](src/purchasing.ts) `autoApprove`), with a test.
- After the card's Submit button, Claude still said "not ordered yet". The card now tells the model (`updateModelContext` in [widgets/po-card.tsx](widgets/po-card.tsx)).

Say what was wrong, how you noticed, and why the fix is right.

## Practise first

Ask Claude in a new thread: "Quiz me on how `list_stock` reaches the database in step 21", and answer without looking. If you can explain stops a–h and the RLS policy without notes, you're ready to record.
