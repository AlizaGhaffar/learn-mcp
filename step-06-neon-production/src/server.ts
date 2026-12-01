import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { COMPARISONS, type Comparison, QUESTIONS, type Question, type Sql, answerQuestion, compareDesigns, describeSchema } from "./sales";
import { GROUPINGS, ToolInputError, createOrder, forTenant, getSalesSummary, listOrders } from "./orders";
import type { TenantContext } from "./tenant";

/**
 * Turns a tool's failure into something the model can act on, without ever
 * putting database rows or SQL details into the message (book lesson 19.10).
 */
function failure(err: unknown) {
  const text =
    err instanceof ToolInputError
      ? err.message
      : "The sales database couldn't complete this request right now. Try again in a moment; if it keeps failing, tell the user.";
  // Log only the error's kind: no rows, no SQL, no company data in logs.
  if (!(err instanceof ToolInputError)) console.error("tool failed:", (err as Error)?.name ?? "error");
  return { isError: true, content: [{ type: "text" as const, text }] };
}

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");

/**
 * Builds a brand-new MCP server for ONE request, for ONE signed-in caller.
 * Step 06: every tool runs its queries inside forTenant(): one transaction with
 * the company set for row-level security, through Hyperdrive, as the
 * least-privilege connector role. `db()` connects only when a tool needs it.
 * The company ($1 in every query, and app.tenant_id) comes from `tenant`,
 * never from tool input.
 */
export function createServer(tenant: TenantContext, db: () => Promise<Sql>): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Lists the tables of the sales database (categories, customers, products, orders, order_items), their columns, " +
        "and their primary keys, foreign keys, unique and check constraints. Use it to explain how the data is organised " +
        "or why it is designed this way. It returns structure only, never data.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const schema = await forTenant(await db(), tenant.orgId, (tx) => describeSchema(tx));
      // Put the keys and constraints in the TEXT too: some clients read only the
      // text summary, and without them the model had to guess the relationships.
      const text = schema.tables
        .map((t) => {
          const cons = schema.constraints.filter((c) => c.table === t.table);
          return [
            `${t.table}(${t.columns.map((c) => c.name).join(", ")})`,
            ...cons.map((c) => `  - ${c.kind}: ${c.definition}`),
          ].join("\n");
        })
        .join("\n");
      return {
        content: [{ type: "text", text: `${schema.tables.length} tables, with their keys and constraints:\n${text}` }],
        structuredContent: { ...schema },
      };
    },
  );

  const questionNames = Object.keys(QUESTIONS) as [Question, ...Question[]];
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed questions about the signed-in user's company sales: " +
        questionNames.map((q) => `${q} (${QUESTIONS[q]})`).join("; ") +
        ". Pick the question that matches what the user asked; it can't run any other query.",
      inputSchema: z.object({
        question: z.enum(questionNames).describe("Which question to answer"),
        limit: z.number().int().min(1).max(20).default(5).describe("For top-N questions: how many rows (1–20, default 5)"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question, limit }) => {
      const rows = await forTenant(await db(), tenant.orgId, (tx) => answerQuestion(tx, tenant.orgId, question, limit));
      // Label every value: in step 05 Claude couldn't tell what an unlabeled number meant.
      const text =
        rows.length === 0
          ? `No data for "${question}" in your company yet.`
          : `${QUESTIONS[question]} (amounts in PKR):\n` +
            rows.map((r) => "- " + Object.entries(r).map(([k, v]) => `${k}: ${v}`).join(", ")).join("\n");
      return { content: [{ type: "text", text }], structuredContent: { question, rows } };
    },
  );

  const comparisonNames = Object.keys(COMPARISONS) as [Comparison, ...Comparison[]];
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the old spreadsheet with the normalized design",
      description:
        "Runs one comparison between the original flat sales spreadsheet and the normalized (3NF) tables, and lists " +
        "the anomalies the flat design causes. Use it when the user asks why the data was redesigned, why a customer " +
        "had two cities, or why spreadsheet totals don't match. Comparisons: " +
        comparisonNames.map((c) => `${c} (${COMPARISONS[c]})`).join("; ") +
        ".",
      inputSchema: z.object({ comparison: z.enum(comparisonNames).describe("Which comparison to run") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ comparison }) => {
      const result = await forTenant(await db(), tenant.orgId, (tx) => compareDesigns(tx, tenant.orgId, comparison));
      const text = result.anomalies.length ? result.anomalies.join("\n") : "No anomalies found for this comparison.";
      return { content: [{ type: "text", text }], structuredContent: { comparison, ...result } };
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders (paged)",
      description:
        "Lists the company's orders, newest first, at most 25 per page: order ref, date, customer, number of lines and total (PKR). " +
        "Filter by date range, customer (name or email) or product name. If next_cursor is not null there are more orders: " +
        "call again with that cursor for the next page. Use it to look up or browse orders, not for totals (use get_sales_summary).",
      inputSchema: z.object({
        from: IsoDate.optional().describe("Earliest order date, YYYY-MM-DD"),
        to: IsoDate.optional().describe("Latest order date, YYYY-MM-DD"),
        customer: z.string().trim().min(1).max(120).optional().describe('Customer name or email, e.g. "Quetta Mart"'),
        product: z.string().trim().min(1).max(120).optional().describe('Product name, e.g. "Cooking Oil 5L"'),
        cursor: z.string().max(200).optional().describe("next_cursor from the previous page"),
        limit: z.number().int().min(1).max(25).default(10).describe("Orders per page (1 to 25, default 10)"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => {
      try {
        const page = await forTenant(await db(), tenant.orgId, (tx) => listOrders(tx, tenant.orgId, input));
        const text =
          page.orders.length === 0
            ? "No orders match."
            : page.orders.map((o) => `- ${o.order_ref}, ${o.date}, ${o.customer}, ${o.lines} line(s), PKR ${o.total}`).join("\n") +
              (page.next_cursor ? `\nMore orders: call list_orders again with cursor "${page.next_cursor}".` : "\nThat's all.");
        return { content: [{ type: "text", text }], structuredContent: { ...page, currency: "PKR" } };
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Sales totals",
      description:
        "Totals of orders, units and revenue (PKR) grouped by month, product or customer, optionally for a date range. " +
        "Use it for questions like 'sales per month', 'which products sold most this quarter' or 'revenue by customer'. " +
        "Returns at most 25 groups.",
      inputSchema: z.object({
        group_by: z.enum(GROUPINGS).describe("month, product or customer"),
        from: IsoDate.optional().describe("Earliest order date, YYYY-MM-DD"),
        to: IsoDate.optional().describe("Latest order date, YYYY-MM-DD"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => {
      try {
        const summary = await forTenant(await db(), tenant.orgId, (tx) => getSalesSummary(tx, tenant.orgId, input));
        const text =
          summary.rows.length === 0
            ? "No sales in that period."
            : `Revenue by ${summary.group_by} (PKR):\n` +
              summary.rows.map((r) => `- ${r.group}: orders ${r.orders}, units ${r.units}, revenue ${r.revenue}`).join("\n") +
              `\nTotal: PKR ${summary.total_revenue}${summary.truncated ? " (top 25 groups only)" : ""}`;
        return { content: [{ type: "text", text }], structuredContent: summary };
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Records a NEW order for an existing customer of the company, with 1 to 20 products and whole quantities. " +
        "Each line is charged at the product's current list price. Use only when the user clearly asks to place or record an order; " +
        "confirm the customer, products and quantities with the user first. It never changes existing orders.",
      inputSchema: z.object({
        customer: z.string().trim().min(1).max(120).describe('Existing customer\'s name or email, e.g. "Quetta Mart"'),
        items: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(120).describe('Product name, e.g. "Sugar 5kg"'),
              quantity: z.number().int().min(1).max(10000).describe("Whole number of units, 1 to 10,000"),
            }),
          )
          .min(1)
          .max(20)
          .describe("The products to order, each once"),
        order_date: IsoDate.optional().describe("Order date, YYYY-MM-DD; default today"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      try {
        const order = await forTenant(await db(), tenant.orgId, (tx) => createOrder(tx, tenant.orgId, input));
        const text =
          `Order ${order.order_ref} saved for ${order.customer} on ${order.date}:\n` +
          order.lines.map((l) => `- ${l.quantity} x ${l.product} @ PKR ${l.unit_price}`).join("\n") +
          `\nTotal: PKR ${order.total}`;
        return { content: [{ type: "text", text }], structuredContent: order };
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admin only)",
      description:
        "Lists the people in the signed-in user's company with their role (admin or member). " +
        "Only company admins may use it; for anyone else it returns a permission error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string(), joinedAt: z.string() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      if (tenant.role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Forbidden (403): only company admins can list members. Ask an admin of your company if you need this list.",
            },
          ],
        };
      }
      // Auth data stays in D1 (step 04); business data is in Neon.
      const { results } = await env.DB.prepare(
        `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
           FROM member m JOIN user u ON u.id = m.userId
          WHERE m.organizationId = ?
          ORDER BY m.createdAt`,
      )
        .bind(tenant.orgId)
        .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
      const members = results.map((r) => ({ ...r, joinedAt: String(r.joinedAt) }));
      return {
        content: [{ type: "text", text: members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n") }],
        structuredContent: { members },
      };
    },
  );

  return server;
}
