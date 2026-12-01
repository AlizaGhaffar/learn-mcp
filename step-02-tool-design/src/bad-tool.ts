import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * ⚠️ A DELIBERATELY BAD tool, kept only for the comparison in DESIGN.md.
 * It is NOT registered on the live server (see test/bad-tool.test.ts for how
 * it looks to a model).
 *
 * What is wrong with it:
 * - Vague name: "notes" says nothing about what the call does.
 * - No title and no description: the model must guess when to use it.
 * - Loose schema: one free-text "action" and an untyped "data" blob, so the
 *   model has to invent the format and nothing is validated.
 * - One tool does reads AND deletes, so no annotation can be honest: the host
 *   can't tell a harmless list from a permanent delete.
 * - Errors are thrown as opaque exceptions, so the model can't recover.
 */
export function registerBadNotesTool(server: McpServer, kv: KVNamespace) {
  server.registerTool(
    "notes",
    {
      inputSchema: z.object({ action: z.string(), data: z.any() }),
    },
    async ({ action, data }) => {
      if (action === "get") return { content: [{ type: "text", text: (await kv.get(String(data))) ?? "" }] };
      if (action === "del") {
        await kv.delete(String(data));
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (action === "add") {
        await kv.put(String(Date.now()), JSON.stringify(data));
        return { content: [{ type: "text", text: "ok" }] };
      }
      throw new Error("bad action");
    },
  );
}
