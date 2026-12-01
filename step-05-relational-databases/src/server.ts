import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { COMPARISONS, type Comparison, QUESTIONS, type Question, type Sql, answerQuestion, compareDesigns, describeSchema } from "./sales";
import type { TenantContext } from "./tenant";

/**
 * Builds a brand-new MCP server for ONE request, for ONE signed-in caller.
 * Step 05: the KV notes are gone; the tools read the company's sales from
 * Neon Postgres. `db()` opens the connection only when a tool needs it.
 * The company ($1 in every query) comes from `tenant`, never from tool input.
 */
export function createServer(tenant: TenantContext, db: () => Promise<Sql>): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });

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
      const schema = await describeSchema(await db());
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
      const rows = await answerQuestion(await db(), tenant.orgId, question, limit);
      const text =
        rows.length === 0
          ? `No data for "${question}" in your company yet.`
          : `${QUESTIONS[question]}:\n` + rows.map((r) => "- " + Object.values(r).join(" · ")).join("\n");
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
      const result = await compareDesigns(await db(), tenant.orgId, comparison);
      const text = result.anomalies.length ? result.anomalies.join("\n") : "No anomalies found for this comparison.";
      return { content: [{ type: "text", text }], structuredContent: { comparison, ...result } };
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
