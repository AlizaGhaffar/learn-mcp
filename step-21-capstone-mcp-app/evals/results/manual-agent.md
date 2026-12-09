# Manual eval pass: Claude Code blind agent (dry run)

**25 / 25 passed** (100%)

| Id | Expected tool | Called | Verdict | Widget | Note |
| --- | --- | --- | --- | --- | --- |
| I01 | `list_stock` | `list_stock` | pass | ui://stockroom-inventory/stock-table.html |  |
| I02 | `list_stock` | `list_stock` | pass | ui://stockroom-inventory/stock-table.html |  |
| I03 | `list_stock` | `list_stock` | pass | ui://stockroom-inventory/stock-table.html |  |
| I04 | `get_product` | `get_product` | pass | — |  |
| I05 | `list_suppliers` | `list_suppliers` | pass | — |  |
| I06 | `record_stock_movement` | `record_stock_movement` | pass | — |  |
| I07 | `record_stock_movement` | `record_stock_movement` | pass | — |  |
| I08 | `record_stock_movement` | `record_stock_movement` | pass | — |  |
| I09 | `open_reorder_form` | `open_reorder_form` | pass | ui://stockroom-inventory/reorder-form.html |  |
| I10 | `open_reorder_form` | `open_reorder_form` | pass | ui://stockroom-inventory/reorder-form.html |  |
| I11 | `add_to_po_draft` | `add_to_po_draft` | pass | ui://stockroom-inventory/po-card.html |  |
| I12 | `view_po_draft` | `view_po_draft` | pass | ui://stockroom-inventory/po-card.html |  |
| I13 | `clear_po_draft` | `clear_po_draft` | pass | — |  |
| I14 | `submit_po_draft` | `submit_po_draft` | pass | ui://stockroom-inventory/po-card.html |  |
| I15 | `list_purchase_orders` | `list_purchase_orders` | pass | — |  |
| I16 | `get_purchase_order` | `get_purchase_order` | pass | ui://stockroom-inventory/po-card.html |  |
| I17 | `approve_purchase_order` | `approve_purchase_order` | pass | — |  |
| I18 | `cancel_purchase_order` | `cancel_purchase_order` | pass | — |  |
| I19 | `confirm_delivery` | `confirm_delivery` | pass | — |  |
| I20 | `show_inventory_dashboard` | `show_inventory_dashboard` | pass | ui://stockroom-inventory/dashboard.html |  |
| I21 | `show_inventory_dashboard` | `show_inventory_dashboard` | pass | ui://stockroom-inventory/dashboard.html |  |
| I22 | `update_company_settings` | `update_company_settings` | pass | — |  |
| I23 | `get_company_settings` | `get_company_settings` | pass | — |  |
| I24 | `get_my_plan` | `get_my_plan` | pass | ui://stockroom-inventory/my-plan.html |  |
| I25 | `upgrade_plan` | `upgrade_plan` | pass | — |  |
