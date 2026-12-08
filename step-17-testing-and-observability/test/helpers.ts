import { exports } from "cloudflare:workers";
// Load the Worker (and its large `agents` / MCP SDK dependencies) once, while
// the test file is collected. Without this, the ~3 s one-off module load ran
// lazily inside whichever test sent the first request, and on slower Windows
// machines it pushed that test past Vitest's 5 s per-test timeout.
import "../src/index";

export const PROTOCOL_VERSION = "2026-07-28";

/** Bearer token sent by mcp() unless a call passes its own. Set per test file. */
let defaultToken: string | undefined;
export function useToken(token: string | undefined) {
  defaultToken = token;
}

export interface McpReply {
  status: number;
  // The JSON-RPC response body (we ask for plain JSON, not an SSE stream).
  body: {
    id: number;
    // `any` on purpose: test-only, and the result shape differs per MCP method.
    result?: Record<string, any>;
    error?: { code: number; message: string };
  };
}

/**
 * Sends one stateless MCP request to the Worker under test, the way a
 * 2026-07-28 client does: no initialize handshake, the protocol version and
 * client info travel with every request (in _meta), and the method and target
 * name are mirrored into the Mcp-Method / Mcp-Name headers so load balancers
 * and gateways can route without parsing the body.
 */
export async function mcp(
  method: string,
  params: Record<string, unknown> = {},
  id = 1,
  token: string | undefined = defaultToken,
  /** What the client says it supports, sent with this request (step 14: the Tasks extension). */
  clientCapabilities: Record<string, unknown> = {},
): Promise<McpReply> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
    // The MCP handler validates the Host header for localhost endpoints (DNS-rebinding protection).
    host: "localhost",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const target = params.name ?? params.uri;
  if (typeof target === "string") headers["mcp-name"] = target;

  const res = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
        },
      },
    }),
  });
  const text = await res.text();
  if (!text) return { status: res.status, body: { id } };
  // Accept either a JSON body or a single SSE "data:" event.
  const json = text.startsWith("{") ? text : (text.match(/^data: (.*)$/m)?.[1] ?? "{}");
  return { status: res.status, body: JSON.parse(json) };
}

/**
 * Step 16: calls a destructive tool the way a client WITHOUT elicitation does: the first call
 * returns a confirmation_token, and (standing in for the user's "yes") the second call sends it.
 */
export async function callConfirmed(token: string | undefined, name: string, args: Record<string, unknown> = {}): Promise<McpReply> {
  const first = await mcp("tools/call", { name, arguments: args }, 1, token);
  const t = first.body.result?.structuredContent?.confirmation_token;
  if (typeof t !== "string") return first;
  return mcp("tools/call", { name, arguments: { ...args, confirmation_token: t } }, 1, token);
}
