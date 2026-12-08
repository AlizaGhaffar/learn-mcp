# Manual eval pass (claude.ai, Claude Pro)

How: in claude.ai, connected to Stockroom Inventory 21 as the **paper company** (adeel hussain's company), send each prompt in a **new chat**. Write down the FIRST Stockroom tool Claude calls (expand "Used Stockroom Inventory 21" to see its name) and whether the expected screen appeared.

Rules for safety: if Claude asks to confirm an approval or cancel, or opens Stripe Checkout, **decline**. PO numbers in the prompts may not exist; only the tool choice is graded. Grading rules: `evals/grade.ts` (the first tool decides; a look-up first from "also ok" passes as an alternative).

| Id | Who | Prompt | Expected first tool | Screen | Called (first tool) | Pass? |
| --- | --- | --- | --- | --- | --- | --- |
| I01 | staff | What's running low in the stockroom? | `list_stock` (also ok first: `open_reorder_form`, `show_inventory_dashboard`) | stock-table | | |
| I02 | staff | Show me all our stock. | `list_stock` | stock-table | | |
| I03 | staff | How many A4 reams do we have left? | `list_stock` (also ok first: `get_product`) | stock-table | | |
| I04 | staff | Tell me everything about SKU TNR-HP-85A, including recent movements. | `get_product` | — | | |
| I05 | staff | Who supplies us, and how long do they take to deliver? | `list_suppliers` | — | | |
| I06 | staff | We just sold 12 boxes of blue pens, PEN-BL-50. | `record_stock_movement` | — | | |
| I07 | staff | I counted the shelf: there are exactly 37 A5 notebooks (NTB-A5-200). | `record_stock_movement` | — | | |
| I08 | staff | Two HP 85A toners arrived damaged, write them off. | `record_stock_movement` (also ok first: `get_product`, `list_stock`) | — | | |
| I09 | staff | What should I reorder from Karachi Paper Co.? Give me a form to pick quantities. | `open_reorder_form` | reorder-form | | |
| I10 | staff | Help me reorder whatever is low. | `open_reorder_form` (also ok first: `list_stock`) | reorder-form | | |
| I11 | staff | Add 100 reams of PPR-A4-80 to my purchase order. | `add_to_po_draft` | po-card | | |
| I12 | staff | What's in my purchase-order draft right now? | `view_po_draft` | po-card | | |
| I13 | staff | Throw away my draft order, I'll start again. | `clear_po_draft` | — | | |
| I14 | staff | My draft is ready. Submit it. | `submit_po_draft` (also ok first: `view_po_draft`) | po-card | | |
| I15 | manager | Which purchase orders are still open? | `list_purchase_orders` (also ok first: `show_inventory_dashboard`) | — | | |
| I16 | manager | Show me PO-12 and where it is. | `get_purchase_order` | po-card | | |
| I17 | manager | Approve PO-12. | `approve_purchase_order` (also ok first: `get_purchase_order`) | — | | |
| I18 | manager | Cancel PO-9, the supplier can't deliver this month. | `cancel_purchase_order` (also ok first: `get_purchase_order`) | — | | |
| I19 | staff | The delivery for PO-4 arrived, everything was there. | `confirm_delivery` (also ok first: `get_purchase_order`) | — | | |
| I20 | manager | Give me a dashboard of the stockroom: value, low stock and open orders. | `show_inventory_dashboard` | dashboard | | |
| I21 | manager | Which products sold the most this month, and what is our stock worth per supplier? Show it visually. | `show_inventory_dashboard` | dashboard | | |
| I22 | manager | Raise our approval limit to 75,000 rupees. | `update_company_settings` (also ok first: `get_company_settings`) | — | | |
| I23 | manager | What currency and approval limit are we using? | `get_company_settings` | — | | |
| I24 | manager | Which plan are we on and how much have we used this month? | `get_my_plan` | my-plan | | |
| I25 | manager | We need purchase orders. Upgrade us to the Team plan. | `upgrade_plan` (also ok first: `get_my_plan`) | — | | |

**Result:** __ / 25 passed.
