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

describe("tenant isolation between two users in different companies", () => {
  let ayesha: SignedInUser;
  let bilal: SignedInUser;
  let ayeshaNoteId: string;

  beforeAll(async () => {
    const clientId = await registerClient();
    ayesha = await connectNewUser(clientId, "Ayesha");
    bilal = await connectNewUser(clientId, "Bilal");
    const created = await mcp(
      "tools/call",
      { name: "create_note", arguments: { title: "Ayesha's secret deal", body: "20% discount for Karachi Foods", account: "Karachi Foods" } },
      1,
      ayesha.accessToken,
    );
    ayeshaNoteId = created.body.result?.structuredContent?.id;
  }, 60_000);

  it("each user got their own personal company", () => {
    expect(ayesha.claims.org_id).not.toBe(bilal.claims.org_id);
  });

  it("Bilal's list_notes and resources/list never show Ayesha's note", async () => {
    const list = (await mcp("tools/call", { name: "list_notes", arguments: {} }, 1, bilal.accessToken)).body.result?.structuredContent;
    expect(list?.notes.map((n: { id: string }) => n.id)).not.toContain(ayeshaNoteId);
    const res = (await mcp("resources/list", {}, 1, bilal.accessToken)).body.result?.resources as { uri: string }[];
    expect(res.map((r) => r.uri)).not.toContain(`note://${ayeshaNoteId}`);
  });

  it("Bilal can't read, attach or delete Ayesha's note even with its exact id", async () => {
    expect(isError((await mcp("tools/call", { name: "get_note", arguments: { id: ayeshaNoteId } }, 1, bilal.accessToken)).body)).toBe(true);
    expect(isError((await mcp("resources/read", { uri: `note://${ayeshaNoteId}` }, 1, bilal.accessToken)).body)).toBe(true);
    expect(isError((await mcp("tools/call", { name: "delete_note", arguments: { id: ayeshaNoteId } }, 1, bilal.accessToken)).body)).toBe(true);
    // ...and the note is still there for Ayesha.
    const mine = await mcp("tools/call", { name: "get_note", arguments: { id: ayeshaNoteId } }, 1, ayesha.accessToken);
    expect(mine.body.result?.structuredContent?.title).toBe("Ayesha's secret deal");
  });

  it("notes are stored under org:<orgId>:user:<userId>:note:<id> in KV", async () => {
    const key = `org:${ayesha.claims.org_id}:user:${ayesha.claims.sub}:note:${ayeshaNoteId}`;
    expect(await env.NOTES.get(key)).not.toBeNull();
  });

  it("list_company_members shows only the caller's own company", async () => {
    const r = (await mcp("tools/call", { name: "list_company_members", arguments: {} }, 1, bilal.accessToken)).body.result;
    const emails = (r?.structuredContent?.members as { email: string }[]).map((m) => m.email);
    expect(emails).toEqual([bilal.email]);
  });
});

describe("roles are re-checked on every request", () => {
  it("an admin can list members; after being demoted to member the SAME token is refused", async () => {
    const user = await connectNewUser(await registerClient(), "Sana");
    const call = () => mcp("tools/call", { name: "list_company_members", arguments: {} }, 1, user.accessToken);

    expect((await call()).body.result?.isError).toBeFalsy();

    await env.DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?")
      .bind(user.claims.org_id, user.claims.sub)
      .run();
    const denied = (await call()).body.result;
    expect(denied?.isError).toBe(true);
    expect(denied?.content?.[0]?.text).toMatch(/Forbidden \(403\)/);
    // A member can still use their own notes.
    expect((await mcp("tools/call", { name: "list_notes", arguments: {} }, 1, user.accessToken)).body.result?.isError).toBeFalsy();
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
    const members = (await mcp("tools/call", { name: "list_company_members", arguments: {} }, 1, picked.user!.accessToken)).body.result;
    expect(members?.isError).toBeFalsy();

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
