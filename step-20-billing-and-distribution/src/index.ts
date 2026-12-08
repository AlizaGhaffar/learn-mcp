import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import type { StatelessMcpHandler } from "agents/mcp/server";
import type { JWTPayload } from "jose";
import { MCP_RESOURCE, auth, roleIn } from "./auth";
import { type ConsumerDeps, processImportBatch, recordDeadBatch } from "./imports";
import { handleConsent, handleInvite, handleSelectCompany, handleSignIn, signedInPage } from "./pages";
import { connectionForRequest } from "./postgres";
import { type TenantRouter, createTenantRouter } from "./router";
import { createServer } from "./server";
import { type RpcRequest, handleTaskRpc } from "./tasks";
import { RATE_LIMIT, companyStateFor, userStateFor } from "./user-state";
import { handleEventRpc } from "./events-rpc";
import { type EventDeps, processEventMessage } from "./events";
import { forTenant } from "./orders";
import { type TenantContext, resolveTenant } from "./tenant";
import { auditToolCall } from "./audit";
import { billingGate, planAllowsBackground } from "./plan-gate";
import { handleStripeWebhook } from "./webhook";
import { billingPage, pricingPage } from "./billing-pages";
import { type TraceContext, withTrace } from "./trace";

// Durable Object classes must be exported from the Worker's entry file.
export { UserState } from "./user-state";
// ...and so must Workflow classes (step 13). Step 14 puts the MCP Tasks extension in front of it.
export { SalesReportWorkflow } from "./report-workflow";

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
    // STEP 17: every span inside this request (db.tx, queue.send, workflow.create) logs with
    // this context. The tool name is filled in once the body is read.
    const trace: TraceContext = { trace: result.tenant.requestId, org: result.tenant.orgId, user: result.tenant.userId };
    return withTrace(trace, () => serve(req, claims, result.tenant, data, trace));
  };

  const serve = async (req: Request, claims: JWTPayload, tenantCtx: TenantContext, data: TenantRouter, trace: TraceContext): Promise<Response> => {
    const result = { tenant: tenantCtx };
    try {
      // STEP 14: the Tasks extension's calls (tasks/get, tasks/update, tasks/cancel, and
      // generate_sales_report from a client that declares Tasks) are answered here, after the
      // auth gate and with this request's tenant, because the MCP SDK doesn't handle them yet.
      // Everything else goes to the SDK unchanged.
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
          // STEP 20: the plan and usage check, at the start of EVERY tool call (also the
          // Tasks-augmented generate_sales_report below). Refused calls never reach a tool.
          if (rpc.method === "tools/call") {
            const refused = await billingGate(tenant, rpc);
            if (refused) return Response.json(refused);
          }
          const answer = await handleTaskRpc(msg as RpcRequest, {
            tenant,
            db: () => data.db(),
            workflow: env.SALES_REPORT,
            async rateLimited() {
              const r = await userStateFor(env.USER_STATE, tenant).checkRate(Date.now());
              return r.allowed ? null : `Rate limit: at most ${RATE_LIMIT.max} write calls per minute. Wait ${r.retryAfterSeconds} seconds, then try again.`;
            },
          });
          if (answer) return Response.json(answer);
          // STEP 15: events/list and events/poll, from the caller's OWN company's log.
          const events = await handleEventRpc(msg as RpcRequest, {
            readEvents: (after, names, max) => companyStateFor(env.USER_STATE, tenant.orgId).readEvents(after, names, max),
          });
          if (events) return Response.json(events);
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

/**
 * What the import consumer uses: the CURRENT membership from D1 (never the role from
 * when the import started), and the company's own database through the tenant router.
 */
const consumerDeps: ConsumerDeps = {
  roleIn,
  // STEP 20: the company's plan must STILL allow imports when each batch runs.
  planAllowsBackground,
  async openDb(tenant: TenantContext) {
    const router = createTenantRouter(tenant, (tier) =>
      connectionForRequest(tier === "shared" ? env.HYPERDRIVE.connectionString : env.HYPERDRIVE_ENTERPRISE.connectionString),
    );
    try {
      return { db: await router.db(), close: () => router.close() };
    } catch (err) {
      await router.close();
      throw err;
    }
  },
};

/**
 * The queues this Worker consumes (names from wrangler.jsonc). Matched by PREFIX, not by full
 * name: each step renames its queues (order-imports-step-NN, ...), and a hard-coded old name
 * silently sent event messages to the import consumer in steps 18 and 19.
 */
const isImportDlq = (queue: string) => queue.startsWith("order-imports-dlq-");
const isEventsQueue = (queue: string) => queue.startsWith("events-");

/** What the events consumer uses (step 15): current membership, the company's log, its database. */
const eventDeps: EventDeps = {
  roleIn,
  companyLog: (orgId) => companyStateFor(env.USER_STATE, orgId),
  async withCompanyDb(envelope, fn) {
    const tenant = { orgId: envelope.orgId, userId: envelope.userId, role: "member" as const, requestId: envelope.requestId };
    const router = createTenantRouter(tenant, (tier) =>
      connectionForRequest(tier === "shared" ? env.HYPERDRIVE.connectionString : env.HYPERDRIVE_ENTERPRISE.connectionString),
    );
    try {
      return await forTenant(await router.db(), envelope.orgId, fn);
    } finally {
      await router.close();
    }
  },
};

/** The events consumer: one message per saved order. Retried (then dropped) if the database is down. */
async function consumeEvents(batch: MessageBatch<unknown>): Promise<void> {
  for (const msg of batch.messages) {
    try {
      const r = await processEventMessage(eventDeps, msg.body);
      const b = msg.body as { envelope?: { orgId?: string } } | null;
      console.log(JSON.stringify({ org: b?.envelope?.orgId, queue: batch.queue, attempt: msg.attempts, outcome: r.outcome, added: r.added.length }));
      msg.ack();
    } catch (err) {
      console.error(JSON.stringify({ queue: batch.queue, attempt: msg.attempts, event: "event_retry", error: (err as Error)?.name }));
      msg.retry({ delaySeconds: 5 * msg.attempts });
    }
  }
}

/**
 * The queue CONSUMER. Cloudflare calls it with up to 5 messages at a time.
 * Each message is handled on its own: ack() when it is finished with (written, refused,
 * dropped), retry() when something worth retrying went wrong. After max_retries the
 * queue moves a message to the dead-letter queue, whose consumer records its rows as failed.
 */
async function consumeImports(batch: MessageBatch<unknown>): Promise<void> {
  const dead = isImportDlq(batch.queue);
  for (const msg of batch.messages) {
    try {
      const r = dead ? await recordDeadBatch(consumerDeps, msg.body) : await processImportBatch(consumerDeps, msg.body);
      // Log fields start with the company; never row contents.
      const b = msg.body as { envelope?: { orgId?: string }; importId?: string; batch?: number } | null;
      console.log(JSON.stringify({ org: b?.envelope?.orgId, import: b?.importId, batch: b?.batch, queue: batch.queue, attempt: msg.attempts, ...r }));
      msg.ack();
    } catch (err) {
      console.error(JSON.stringify({ queue: batch.queue, attempt: msg.attempts, event: "batch_retry", error: (err as Error)?.name }));
      msg.retry({ delaySeconds: 10 * msg.attempts });
    }
  }
}

const authServerMetadata = oauthProviderAuthServerMetadata(auth);
const openIdMetadata = oauthProviderOpenIdConfigMetadata(auth);

export default {
  async fetch(request): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") return protectedMcp(request);

    // STEP 20: Stripe tells the server about payments here (signature checked inside).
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

    // Better Auth endpoints: sign-in, OAuth authorize / token / register, JWKSâ€¦
    if (pathname.startsWith("/api/auth/")) return auth.handler(request);

    // Pages a person sees while connecting.
    if (pathname === "/sign-in") return handleSignIn(request);
    if (pathname === "/select-company") return handleSelectCompany(request);
    if (pathname === "/consent") return handleConsent(request);
    if (pathname === "/signed-in") return signedInPage();
    if (pathname.startsWith("/invite/")) return handleInvite(request);

    if (pathname === "/") {
      return new Response("learn-mcp-step-20: MCP endpoint is at /mcp (sign-in required)\n", {
        headers: { "content-type": "text/plain" },
      });
    }
    return new Response("Not found", { status: 404 });
  },

  async queue(batch): Promise<void> {
    if (isEventsQueue(batch.queue)) return consumeEvents(batch);
    await consumeImports(batch);
  },
} satisfies ExportedHandler<Env>;
