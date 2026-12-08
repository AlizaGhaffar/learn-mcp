import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import type { StatelessMcpHandler } from "agents/mcp/server";
import type { JWTPayload } from "jose";
import { MCP_RESOURCE, auth, roleIn } from "./auth";
import { handleConsent, handleInvite, handleSelectCompany, handleSignIn, signedInPage } from "./pages";
import type { Sql } from "./db";
import { connectionForRequest } from "./postgres";
import { createServer } from "./server";
import { type TenantContext, resolveTenant } from "./tenant";
import { auditToolCall } from "./audit";
import { type RpcRequest, billingGate } from "./plan-gate";
import { handleStripeWebhook } from "./webhook";
import { billingPage, pricingPage } from "./billing-pages";
import { type TraceContext, withTrace } from "./trace";

// Durable Object classes must be exported from the Worker's entry file.
export { UserState } from "./user-state";
// ...and so must Workflow classes: one run per purchase order (approval, sending, delivery).
export { PurchaseOrderWorkflow } from "./po-workflow";

/** The data a request may reach: the shared Neon database through Hyperdrive, opened lazily, closed when the request ends. */
interface RequestData {
  db(): Promise<Sql>;
  close(): Promise<void>;
}

// Created ONCE per isolate; holds no request data. For each request the
// factory builds a fresh McpServer for the tenant that the auth gate (below)
// verified and attached to that request.
const mcpHandler: StatelessMcpHandler = createMcpHandler(
  (ctx) => {
    const tenant = ctx.authInfo?.extra?.tenant as TenantContext | undefined;
    const data = ctx.authInfo?.extra?.data as RequestData | undefined;
    // Defence in depth: the gate never lets a request through without a tenant.
    if (!tenant || !data) throw new Error("MCP request reached the server without a verified tenant");
    // No list-changed notifications: the handler's notifier reaches EVERY listening client in
    // this isolate, whatever their company. Clients re-list instead.
    return createServer(tenant, () => data.db());
  },
  // JSON responses (no SSE stream), so the request is completely finished when
  // fetch() returns and the Postgres connection can be closed right after.
  { route: "/mcp", responseMode: "json" },
);

/**
 * The auth gate for /mcp. requireMcpAuth verifies the bearer JWT (signature
 * from our JWKS, issuer, expiry, and audience == MCP_RESOURCE, so a token
 * minted for any other API is rejected). With no or a bad token it answers
 * 401 with WWW-Authenticate pointing at our protected-resource metadata, which
 * is how Claude and ChatGPT discover where to sign in.
 */
const protectedMcp = (request: Request) => {
  const handle = async (req: Request, claims: JWTPayload): Promise<Response> => {
    const result = await resolveTenant(claims);
    if (!result.ok) {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32001, message: result.message } },
        { status: result.status },
      );
    }
    // One connection for this request, through Hyperdrive, logging in as the connector role.
    // Opened lazily (only if a tool needs data) and closed below.
    const conn = connectionForRequest(env.HYPERDRIVE.connectionString);
    const data: RequestData = { db: () => conn.get(), close: () => conn.close() };
    // Every span inside this request (db.tx, workflow.create, workflow.event) logs with
    // this context. The tool name is filled in once the body is read.
    const trace: TraceContext = { trace: result.tenant.requestId, org: result.tenant.orgId, user: result.tenant.userId };
    return withTrace(trace, () => serve(req, claims, result.tenant, data, trace));
  };

  const serve = async (req: Request, claims: JWTPayload, tenantCtx: TenantContext, data: RequestData, trace: TraceContext): Promise<Response> => {
    const result = { tenant: tenantCtx };
    try {
      // The body is read once here for the plan check (and the audit line), then forwarded.
      let forward = req;
      let rpc: RpcRequest | null = null; // kept for the audit line below
      if (req.method === "POST") {
        const body = await req.text();
        forward = new Request(req, { body });
        let msg: unknown = null;
        try {
          msg = JSON.parse(body);
        } catch {
          /* not JSON: the SDK answers with its own parse error */
        }
        if (msg && typeof msg === "object" && !Array.isArray(msg) && typeof (msg as RpcRequest).method === "string") {
          rpc = msg as RpcRequest;
          if (rpc.method === "tools/call" && typeof rpc.params?.name === "string") trace.tool = rpc.params.name.slice(0, 64);
          const tenant = result.tenant;
          // The plan and usage check, at the start of EVERY tool call. Refused calls never reach a tool.
          if (rpc.method === "tools/call") {
            const refused = await billingGate(tenant, rpc);
            if (refused) return Response.json(refused);
          }
        }
      }
      const started = Date.now();
      const response = await mcpHandler.fetch(forward, {
        authInfo: {
          token: "", // the handler never needs the raw token, so it isn't passed on
          clientId: typeof claims.azp === "string" ? claims.azp : "",
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: claims.exp,
          resource: new URL(MCP_RESOURCE),
          extra: { tenant: result.tenant, data },
        },
      });
      if (rpc?.method === "tools/call") await auditToolCall(result.tenant, rpc, response, Date.now() - started);
      return response;
    } finally {
      await data.close(); // the response is complete JSON by now (responseMode "json")
    }
  };

  return requireMcpAuth(auth, handle, { resource: MCP_RESOURCE })(request);
};

const authServerMetadata = oauthProviderAuthServerMetadata(auth);
const openIdMetadata = oauthProviderOpenIdConfigMetadata(auth);

export default {
  async fetch(request): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") return protectedMcp(request);

    // Stripe tells the server about payments here (signature checked inside).
    if (pathname === "/stripe/webhook") return handleStripeWebhook(request);
    // Public pages a directory reviewer (and a customer) can open without signing in.
    if (pathname === "/pricing") return pricingPage();
    if (pathname === "/privacy" || pathname === "/terms" || pathname === "/billing/success" || pathname === "/billing/cancel") return billingPage(pathname);

    // OAuth discovery (RFC 8414 / OIDC) at the root, where clients look for it.
    if (pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/oauth-authorization-server/api/auth") {
      return authServerMetadata(request);
    }
    if (pathname === "/.well-known/openid-configuration" || pathname === "/.well-known/openid-configuration/api/auth") {
      return openIdMetadata(request);
    }
    // Protected-resource metadata (RFC 9728) is served by the mcp() plugin.
    if (pathname.startsWith("/.well-known/oauth-protected-resource")) return auth.handler(request);

    // Better Auth endpoints: sign-in, OAuth authorize / token / register, JWKS and the rest
    if (pathname.startsWith("/api/auth/")) return auth.handler(request);

    // Pages a person sees while connecting.
    if (pathname === "/sign-in") return handleSignIn(request);
    if (pathname === "/select-company") return handleSelectCompany(request);
    if (pathname === "/consent") return handleConsent(request);
    if (pathname === "/signed-in") return signedInPage();
    if (pathname.startsWith("/invite/")) return handleInvite(request);

    if (pathname === "/") {
      return new Response("Stockroom Inventory (learn-mcp-step-21): MCP endpoint is at /mcp (sign-in required)\n", {
        headers: { "content-type": "text/plain" },
      });
    }
    return new Response("Not found", { status: 404 });
  },

} satisfies ExportedHandler<Env>;
