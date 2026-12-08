import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import orderFormHtml from "./widgets-built/order-form";
import ordersTableHtml from "./widgets-built/orders-table";
import salesChartHtml from "./widgets-built/sales-chart";
import taskStatusHtml from "./widgets-built/task-status";
import dashboardHtml from "./widgets-built/dashboard";
import myPlanHtml from "./widgets-built/my-plan";

/**
 * The screens, as MCP Apps `ui://` resources. A tool points at one with
 * `_meta.ui.resourceUri`; the host reads the resource, shows it in a sandboxed
 * iframe and passes the tool's result into it.
 *
 * The HTML is a build artifact (scripts/build-widgets.mjs): React, the ext-apps
 * runtime and the styles are inlined, because the iframe's CSP blocks outside
 * scripts. The resources declare NO external domains, so the widgets can reach
 * nothing but the host: everything they need comes through tool calls.
 *
 * The HTML holds no company data (it's the same for every company); the data
 * arrives with the tool result, already scoped to the signed-in company.
 */
export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  taskStatus: "ui://stockroom/task-status.html",
  dashboard: "ui://stockroom/dashboard.html",
  myPlan: "ui://stockroom/my-plan.html",
} as const;

const WIDGETS = [
  { name: "Orders table", uri: WIDGET_URIS.ordersTable, html: ordersTableHtml, description: "A table of orders with a Next page button." },
  { name: "Sales chart", uri: WIDGET_URIS.salesChart, html: salesChartHtml, description: "Revenue bars that can be regrouped by month, product or customer." },
  { name: "Order form", uri: WIDGET_URIS.orderForm, html: orderFormHtml, description: "A form to place a new order for an existing customer." },
  { name: "Report status", uri: WIDGET_URIS.taskStatus, html: taskStatusHtml, description: "A sales report's progress, its confirmation question, then the finished report." },
  { name: "Sales dashboard", uri: WIDGET_URIS.dashboard, html: dashboardHtml, description: "KPI cards, a monthly trend, top products or customers, latest orders and a forecast: the panels the model chose." },
  { name: "My plan", uri: WIDGET_URIS.myPlan, html: myPlanHtml, description: "The company's plan and this month's usage, with a link to the public pricing page. No checkout inside." },
] as const;

export function registerWidgets(server: McpServer) {
  for (const w of WIDGETS) {
    registerAppResource(server, w.name, w.uri, { description: w.description }, async (uri) => ({
      contents: [{ uri: uri.href, mimeType: RESOURCE_MIME_TYPE, text: w.html }],
    }));
  }
}
