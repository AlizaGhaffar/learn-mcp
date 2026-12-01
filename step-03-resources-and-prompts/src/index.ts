import { createMcpHandler } from "agents/mcp/server";
import type { StatelessMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created ONCE per isolate. It holds no request data: for every request it
// calls the factory, which builds a fresh McpServer.
//
// The factory hands each server a callback that announces "the list of notes
// changed". The handler's notify controls push that to clients holding an open
// subscriptions/listen stream on THIS handler (in this isolate). Clients on
// other isolates, or without a stream, simply re-list when they next need to.
const mcpHandler: StatelessMcpHandler = createMcpHandler(
  () => createServer({ onNotesChanged: () => mcpHandler.notify.resourcesChanged() }),
  { route: "/mcp" },
);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    if (url.pathname === "/") {
      return new Response("learn-mcp-step-03: MCP endpoint is at /mcp\n", {
        headers: { "content-type": "text/plain" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
