import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created ONCE per isolate. It holds no request data: for every request it
// calls the createServer factory, which builds a fresh McpServer.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    if (url.pathname === "/") {
      return new Response("learn-mcp-step-02: MCP endpoint is at /mcp\n", {
        headers: { "content-type": "text/plain" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
