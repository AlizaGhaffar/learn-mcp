import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import type { StatelessMcpHandler } from "agents/mcp/server";
import type { JWTPayload } from "jose";
import { MCP_RESOURCE, auth } from "./auth";
import { handleConsent, handleInvite, handleSelectCompany, handleSignIn, signedInPage } from "./pages";
import { connectionForRequest } from "./postgres";
import { type TenantRouter, createTenantRouter } from "./router";
import { createServer } from "./server";
import { type TenantContext, resolveTenant } from "./tenant";

// Durable Object classes must be exported from the Worker's entry file.
export { UserState } from "./user-state";

// Created ONCE per isolate; holds no request data. For each request the
// factory builds a fresh McpServer for the tenant that the auth gate (below)
// verified and attached to that request.
const mcpHandler: StatelessMcpHandler = createMcpHandler(
  (ctx) => {
    const tenant = ctx.authInfo?.extra?.tenant as TenantContext | undefined;
    const data = ctx.authInfo?.extra?.data as TenantRouter | undefined;
    // Defence in depth: the gate never lets a request through without a tenant.
    if (!tenant || !data) throw new Error("MCP request reached the server without a verified tenant");
    // No list-changed notifications from step 04 on: the handler's notifier
    // reaches EVERY listening client in this isolate, whatever their company,
    // so it would tell company B when company A changes its notes. Clients
    // re-list instead. Per-company notifications return with steps 11 and 15.
    return createServer(tenant, data);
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
    // The TENANT ROUTER for this request: shared database or the company's own,
    // each through its own Hyperdrive config, logging in as the connector role.
    // Connections are opened lazily (only if a tool needs data) and closed below.
    const data = createTenantRouter(result.tenant, (tier) =>
      connectionForRequest(tier === "shared" ? env.HYPERDRIVE.connectionString : env.HYPERDRIVE_ENTERPRISE.connectionString),
    );
    try {
      return await mcpHandler.fetch(req, {
        authInfo: {
          token: "", // the handler never needs the raw token, so it isn't passed on
          clientId: typeof claims.azp === "string" ? claims.azp : "",
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: claims.exp,
          resource: new URL(MCP_RESOURCE),
          extra: { tenant: result.tenant, data },
        },
      });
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

    // OAuth discovery (RFC 8414 / OIDC) at the root, where clients look for it.
    if (pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/oauth-authorization-server/api/auth") {
      return authServerMetadata(request);
    }
    if (pathname === "/.well-known/openid-configuration" || pathname === "/.well-known/openid-configuration/api/auth") {
      return openIdMetadata(request);
    }
    // Protected-resource metadata (RFC 9728) is served by the mcp() plugin.
    if (pathname.startsWith("/.well-known/oauth-protected-resource")) return auth.handler(request);

    // Better Auth endpoints: sign-in, OAuth authorize / token / register, JWKS…
    if (pathname.startsWith("/api/auth/")) return auth.handler(request);

    // Pages a person sees while connecting.
    if (pathname === "/sign-in") return handleSignIn(request);
    if (pathname === "/select-company") return handleSelectCompany(request);
    if (pathname === "/consent") return handleConsent(request);
    if (pathname === "/signed-in") return signedInPage();
    if (pathname.startsWith("/invite/")) return handleInvite(request);

    if (pathname === "/") {
      return new Response("learn-mcp-step-11: MCP endpoint is at /mcp (sign-in required)\n", {
        headers: { "content-type": "text/plain" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
