import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { isAllowedMetadataUrl } from "../src/cimd-fetch";
import { mcp } from "./helpers";
import { BASE, RESOURCE, type SignedInUser, connectNewUser, reconnect, registerClient } from "./oauth";

const get = (path: string) => exports.default.fetch(new URL(path, BASE).toString(), { headers: { host: "localhost" } });

const isError = (body: { error?: unknown; result?: { isError?: boolean } }) =>
  body.error !== undefined || body.result?.isError === true;

describe("discovery: how Claude and ChatGPT find where to sign in", () => {
  it("/mcp without a token → 401 with WWW-Authenticate pointing at the resource metadata", async () => {
    const res = await exports.default.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", host: "localhost" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("protected-resource metadata names this /mcp and our auth server", async () => {
    const meta = (await (await get("/.well-known/oauth-protected-resource/mcp")).json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(meta.resource).toBe(RESOURCE);
    expect(meta.authorization_servers).toEqual([`${BASE}/api/auth`]);
  });

  it("auth-server metadata advertises CIMD, DCR as fallback, PKCE S256", async () => {
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/api/auth"]) {
      const meta = (await (await get(path)).json()) as Record<string, unknown>;
      expect(meta.issuer).toBe(`${BASE}/api/auth`);
      expect(meta.client_id_metadata_document_supported).toBe(true);
      expect(meta.registration_endpoint).toBe(`${BASE}/api/auth/oauth2/register`);
      expect(meta.code_challenge_methods_supported).toContain("S256");
    }
  });
});

describe("token validation", () => {
  it("rejects a malformed or forged bearer token", async () => {
    const { status } = await mcp("tools/list", {}, 1, "not-a-real-token");
    expect(status).toBe(401);
    const forged = ["eyJhbGciOiJFZERTQSJ9", btoa(JSON.stringify({ sub: "x", org_id: "y", aud: RESOURCE })), "c2ln"].join(".");
    expect((await mcp("tools/list", {}, 1, forged)).status).toBe(401);
  });

  it("rejects a token that wasn't issued for this /mcp resource (no audience binding)", async () => {
    // Without resource=…/mcp the auth server issues a token that isn't bound to
    // this server (an opaque token here). /mcp must refuse it.
    const user = await connectNewUser(await registerClient(), "NoAudience", { resource: "" });
    expect(user.claims.aud ?? []).not.toContain(RESOURCE);
    const r = await mcp("tools/list", {}, 1, user.accessToken);
    expect(r.status).toBe(401);
  });

  it("issues a JWT bound to /mcp that carries the user and their company", async () => {
    const user = await connectNewUser(await registerClient(), "Claims");
    expect(user.claims.aud).toContain(RESOURCE);
    expect(typeof user.claims.sub).toBe("string");
    expect(typeof user.claims.org_id).toBe("string");
    expect(user.claims.iss).toBe(`${BASE}/api/auth`);
  });
});

describe("two users in different companies", () => {
  let ayesha: SignedInUser;
  let bilal: SignedInUser;

  beforeAll(async () => {
    const clientId = await registerClient();
    ayesha = await connectNewUser(clientId, "Ayesha");
    bilal = await connectNewUser(clientId, "Bilal");
  }, 60_000);

  it("each user got their own personal company", () => {
    expect(ayesha.claims.org_id).not.toBe(bilal.claims.org_id);
  });

  it("the inventory tools are listed with honest annotations, and none of them accepts a company or SQL", async () => {
    const tools = (await mcp("tools/list", {}, 1, ayesha.accessToken)).body.result?.tools as {
      name: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
      inputSchema: { properties?: Record<string, unknown> };
    }[];
    // Every tool and its honest annotation: read-only, writes, or destructive.
    const expected: Record<string, "read" | "write" | "destructive"> = {
      list_my_companies: "read",
      list_company_members: "read",
      invite_member: "write",
      remove_member: "destructive",
      get_company_settings: "read",
      update_company_settings: "write",
      list_stock: "read",
      get_product: "read",
      list_suppliers: "read",
      record_stock_movement: "write",
      open_reorder_form: "read",
      add_to_po_draft: "write",
      view_po_draft: "read",
      clear_po_draft: "write", // only this user's 24-hour scratch draft, re-made in one call
      submit_po_draft: "write",
      list_purchase_orders: "read",
      get_purchase_order: "read",
      approve_purchase_order: "write",
      cancel_purchase_order: "destructive",
      confirm_delivery: "write",
      show_inventory_dashboard: "read",
      get_my_plan: "read",
      upgrade_plan: "write", // opens Stripe Checkout; only the webhook changes the plan
    };
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(expected).sort());
    for (const t of tools) {
      const kind = expected[t.name];
      expect(t.annotations?.readOnlyHint, t.name).toBe(kind === "read");
      if (kind !== "read") expect(t.annotations?.destructiveHint, t.name).toBe(kind === "destructive");
      const inputs = Object.keys(t.inputSchema.properties ?? {});
      expect(inputs.filter((k) => /org|company|user|sql|query|tenant/i.test(k)), t.name).toEqual([]);
    }
  });

  it("list_company_members shows only the caller's own company", async () => {
    const r = (await mcp("tools/call", { name: "list_company_members", arguments: {} }, 1, bilal.accessToken)).body.result;
    expect((r?.structuredContent?.members as { email: string }[]).map((m) => m.email)).toEqual([bilal.email]);
  });

  it("list_my_companies shows only the caller's own company", async () => {
    const r = (await mcp("tools/call", { name: "list_my_companies", arguments: {} }, 1, bilal.accessToken)).body.result;
    const ids = (r?.structuredContent?.companies as { id?: string; company: string }[]);
    expect(ids.length).toBe(1);
    expect(JSON.stringify(ids)).not.toContain(String(ayesha.claims.org_id));
  });
});

// Inventory data isolation (row-level security + org_id from the token) is tested against a
// real Postgres in test-db/inventory.test.ts ("tenant isolation").

describe("roles are re-checked on every request", () => {
  it("a manager passes the manager check; after being demoted to staff the SAME token is refused", async () => {
    const user = await connectNewUser(await registerClient(), "Sana");
    const call = () => mcp("tools/call", { name: "update_company_settings", arguments: { approval_limit: 1000 } }, 1, user.accessToken);

    // (Tests have no Postgres, so the manager's call fails later, at the database, but NOT as forbidden.)
    expect((await call()).body.result?.content?.[0]?.text ?? "").not.toMatch(/Forbidden/);

    await env.DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?")
      .bind(user.claims.org_id, user.claims.sub)
      .run();
    const denied = (await call()).body.result;
    expect(denied?.isError).toBe(true);
    expect(denied?.content?.[0]?.text).toMatch(/Forbidden \(403\)/);
    // A member can still reach the server and see the tools.
    expect((await mcp("tools/list", {}, 1, user.accessToken)).status).toBe(200);
  });

  it("someone removed from their company is refused on their next call, even with an unexpired token", async () => {
    const user = await connectNewUser(await registerClient(), "Omar");
    await env.DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?")
      .bind(user.claims.org_id, user.claims.sub)
      .run();
    const r = await mcp("tools/list", {}, 1, user.accessToken);
    expect(r.status).toBe(403);
    expect(r.body.error?.message).toMatch(/no longer a member/);
  });
});

describe("a user in two companies picks one when connecting", () => {
  it("is asked to pick, gets a token for the picked company, and can't pick someone else's", async () => {
    const clientId = await registerClient();
    const zara = await connectNewUser(clientId, "Zara");
    const stranger = await connectNewUser(clientId, "Stranger");

    // Zara creates a second company with her browser session.
    const created = await exports.default.fetch(`${BASE}/api/auth/organization/create`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: zara.cookie, origin: BASE, host: "localhost" },
      body: JSON.stringify({ name: "Zara Wholesale", slug: `zara-wholesale-${crypto.randomUUID().slice(0, 8)}` }),
    });
    const second = (await created.json()) as { id: string };
    expect(second.id).toBeTruthy();

    // Connecting again: she is asked to pick, and the token carries her pick.
    const picked = await reconnect(zara, clientId, second.id);
    expect(picked.askedToPick).toBe(true);
    expect(picked.user?.claims.org_id).toBe(second.id);
    const companies = (await mcp("tools/call", { name: "list_my_companies", arguments: {} }, 1, picked.user!.accessToken)).body.result;
    expect(companies?.isError).toBeFalsy();
    expect((companies?.structuredContent?.companies as { current: boolean; company: string }[]).find((c) => c.current)?.company).toBe("Zara Wholesale");

    // Picking a company she doesn't belong to is refused, and no token is issued.
    const sneaky = await reconnect(zara, clientId, stranger.claims.org_id as string);
    expect(sneaky.askedToPick).toBe(true);
    expect(sneaky.refused?.status).toBe(403);
    expect(sneaky.user).toBeUndefined();
  }, 60_000);
});

describe("sign-in page", () => {
  it("the consent page refuses an unsigned or tampered OAuth query", async () => {
    const res = await get("/consent?client_id=evil&scope=openid&sig=forged");
    expect(res.status).toBe(400);
  });

  it("pages send security headers (no framing, no caching)", async () => {
    const res = await get("/sign-in");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });
});

describe("CIMD: which client-metadata URLs the server will fetch (SSRF guard)", () => {
  it("allows a normal public https URL", () => {
    expect(isAllowedMetadataUrl("https://claude.ai/oauth/mcp-oauth-client-metadata")).toBe(true);
  });
  it.each([
    "http://client.example.com/meta.json", // not https
    "https://127.0.0.1/meta.json", // IPv4 literal
    "https://[::1]/meta.json", // IPv6 literal
    "https://169.254.169.254/latest/meta-data", // cloud metadata address
    "https://localhost/meta.json", // single-label
    "https://printer.local/meta.json", // local suffix
    "https://db.internal/meta.json", // internal suffix
    "https://client.example.com:8443/meta.json", // non-default port
    "https://user:pass@client.example.com/meta.json", // credentials
    "not a url",
  ])("refuses %s", (url) => {
    expect(isAllowedMetadataUrl(url)).toBe(false);
  });
});
