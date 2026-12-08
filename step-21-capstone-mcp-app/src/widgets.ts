import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import dashboardHtml from "./widgets-built/dashboard";
import myPlanHtml from "./widgets-built/my-plan";
import poCardHtml from "./widgets-built/po-card";
import reorderFormHtml from "./widgets-built/reorder-form";
import stockTableHtml from "./widgets-built/stock-table";

/**
 * The screens, as MCP Apps `ui://` resources. A tool points at one with `_meta.ui.resourceUri`;
 * the host reads the resource, shows it in a sandboxed iframe and passes the tool's result in.
 *
 * The HTML is a build artifact (scripts/build-widgets.mjs): React, the ext-apps runtime and the
 * styles are inlined, because the iframe's CSP blocks outside scripts. The resources declare NO
 * external domains, so a widget can reach nothing but the host. The HTML holds no company data:
 * the data arrives with the tool result, already scoped to the signed-in company.
 */
export const WIDGET_URIS = {
  stockTable: "ui://stockroom-inventory/stock-table.html",
  reorderForm: "ui://stockroom-inventory/reorder-form.html",
  poCard: "ui://stockroom-inventory/po-card.html",
  dashboard: "ui://stockroom-inventory/dashboard.html",
  myPlan: "ui://stockroom-inventory/my-plan.html",
} as const;

const WIDGETS = [
  { name: "Stock table", uri: WIDGET_URIS.stockTable, html: stockTableHtml, description: "Products with on hand, on order, reorder level and a low/out badge; low-stock filter and paging." },
  { name: "Reorder form", uri: WIDGET_URIS.reorderForm, html: reorderFormHtml, description: "Low-stock products by supplier with suggested quantities, to add to the purchase-order draft." },
  { name: "Purchase order", uri: WIDGET_URIS.poCard, html: poCardHtml, description: "The user's purchase-order draft (submit or clear), or a saved order with its status and history." },
  { name: "Inventory dashboard", uri: WIDGET_URIS.dashboard, html: dashboardHtml, description: "KPI cards, low stock, open orders, top sellers and stock value by supplier: the panels the model chose." },
  { name: "My plan", uri: WIDGET_URIS.myPlan, html: myPlanHtml, description: "The company's plan and this month's usage, with a link to the public pricing page. No checkout inside." },
] as const;

export function registerWidgets(server: McpServer) {
  for (const w of WIDGETS) {
    registerAppResource(server, w.name, w.uri, { description: w.description }, async (uri) => ({
      contents: [{ uri: uri.href, mimeType: RESOURCE_MIME_TYPE, text: w.html }],
    }));
  }
}
