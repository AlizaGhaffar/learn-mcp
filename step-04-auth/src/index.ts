import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import type { StatelessMcpHandler } from "agents/mcp/server";
import { MCP_RESOURCE, auth } from "./auth";
import { handleConsent, handleSelectCompany, handleSignIn, signedInPage } from "./pages";
import { createServer } from "./server";
import { type TenantContext, resolveTenant } from "./tenant";

// Created ONCE per isolate; holds no request data. For each request the
// factory builds a fresh McpServer for the tenant that the auth gate (below)
// verified and attached to that request.
const mcpHandler: StatelessMcpHandler = createMcpHandler(
  (ctx) => {
    const tenant = ctx.authInfo?.extra?.tenant as TenantContext | undefined;
    // Defence in depth: the gate never lets a request through without a tenant.
    if (!tenant) throw new Error("MCP request reached the server without a verified tenant");
    // No list-changed notifications from step 04 on: the handler's notifier
    // reaches EVERY listening client in this isolate, whatever their company,
    // so it would tell company B when company A changes its notes. Clients
    // re-list instead. Per-company notifications return with steps 11 and 15.
    return createServer(tenant);
  },
  { route: "/mcp" },
);

/**
 * The auth gate for /mcp. requireMcpAuth verifies the bearer JWT (signature
 * from our JWKS, issuer, expiry, and audience == MCP_RESOURCE, so a token
 * minted for any other API is rejected). With no or a bad token it answers
 * 401 with WWW-Authenticate pointing at our protected-resource metadata, which
 * is how Claude and ChatGPT discover where to sign in.
 */
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const result = await resolveTenant(claims);
    if (!result.ok) {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32001, message: result.message } },
        { status: result.status },
      );
    }
    return mcpHandler.fetch(request, {
      authInfo: {
        token: "", // the handler never needs the raw token, so it isn't passed on
        clientId: typeof claims.azp === "string" ? claims.azp : "",
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
        expiresAt: claims.exp,
        resource: new URL(MCP_RESOURCE),
        extra: { tenant: result.tenant },
      },
    });
  },
  { resource: MCP_RESOURCE },
);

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

    if (pathname === "/") {
      return new Response("learn-mcp-step-04: MCP endpoint is at /mcp (sign-in required)\n", {
        headers: { "content-type": "text/plain" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
