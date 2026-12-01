import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Builds a brand-new MCP server for ONE request.
 *
 * Why a factory: the 2026-07-28 spec is stateless, and a Worker isolate serves
 * many users at once. A fresh server per request guarantees nothing from one
 * caller (arguments, partial results) can leak into another caller's reply.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Returns a short, friendly greeting for the given person. Use when the user asks you to greet or say hello to someone by name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The person's name, for example \"Ayesha\""),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time. Pass an IANA timezone such as \"Asia/Karachi\" or \"Europe/London\" to get local time there; without one, returns UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .max(64)
          .optional()
          .describe("IANA timezone name, for example \"Asia/Karachi\". Defaults to UTC."),
      }),
      outputSchema: z.object({ timezone: z.string(), iso: z.string(), local: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      const now = new Date();
      let local: string;
      try {
        local = new Intl.DateTimeFormat("en-GB", {
          timeZone: tz,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // A recoverable error: tell the model what went wrong and how to fix it.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${tz}" is not a valid IANA timezone. Use a name like "Asia/Karachi" or "America/New_York", or omit timezone for UTC.`,
            },
          ],
        };
      }
      const result = { timezone: tz, iso: now.toISOString(), local };
      return {
        content: [{ type: "text", text: `It is ${local} (${tz}).` }],
        structuredContent: result,
      };
    },
  );

  return server;
}
