/**
 * A tiny MCP client for a DEPLOYED server, shared by `npm run evals` (step 17) and
 * `npm run test:staging` (step 18).
 *
 * signUpThrowaway() signs up a brand-new user through the real OAuth flow (random email and
 * password made here and never stored or printed). Each such user gets a new, empty company of
 * its own, so whatever the scripts do never touches a real company.
 */
const REDIRECT_URI = "https://eval.invalid/callback"; // never opened; the code is read off the redirect
const PROTOCOL_VERSION = "2026-07-28";
const b64url = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes as ArrayBuffer).toString("base64url");

class Jar {
  private c = new Map<string, string>();
  store(res: Response) {
    for (const s of res.headers.getSetCookie()) {
      const [pair] = s.split(";");
      const i = pair!.indexOf("=");
      this.c.set(pair!.slice(0, i).trim(), pair!.slice(i + 1).trim());
    }
  }
  header() {
    return [...this.c].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

/** Signs up a throwaway user on the server behind `mcpUrl` and returns an access token for it. */
export async function signUpThrowaway(mcpUrl: string, label = "Eval"): Promise<string> {
  const base = new URL(mcpUrl).origin;
  const reg = await fetch(`${base}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: `Stockroom Inventory ${label}`, redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }),
  });
  const { client_id } = (await reg.json()) as { client_id?: string };
  if (!client_id) throw new Error(`client registration failed (${reg.status})`);

  const jar = new Jar();
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const q = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: crypto.randomUUID(),
    resource: mcpUrl,
  });
  let res = await fetch(`${base}/api/auth/oauth2/authorize?${q}`, { redirect: "manual" });
  jar.store(res);
  // Better Auth answers a fetch() with JSON {redirect: true, url} instead of a 302 (a browser
  // gets the redirect). Accept both.
  const goTo = res.headers.get("location") ?? ((await res.json().catch(() => ({}))) as { url?: string }).url;
  if (!goTo) throw new Error(`authorize gave no next page (${res.status})`);
  let location = new URL(goTo, base);

  const post = async (to: URL, form: Record<string, string>) => {
    const r = await fetch(to, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header(), origin: base },
      body: new URLSearchParams(form).toString(),
    });
    jar.store(r);
    return r;
  };
  const tag = crypto.randomUUID().slice(0, 8);
  res = await post(location, { mode: "sign-up", name: `${label} ${tag}`, email: `${label.toLowerCase()}-${tag}@example.com`, password: b64url(crypto.getRandomValues(new Uint8Array(24))) });
  if (res.status !== 303) throw new Error(`sign-up failed (${res.status})`);
  location = new URL(res.headers.get("location") ?? "", base);
  if (location.pathname === "/consent") location = new URL((await post(location, { decision: "allow" })).headers.get("location") ?? "", base);
  const code = location.searchParams.get("code");
  if (!code) throw new Error(`no authorization code (ended at ${location.pathname})`);

  const tok = await fetch(`${base}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id, code_verifier: verifier, resource: mcpUrl }).toString(),
  });
  const { access_token } = (await tok.json()) as { access_token?: string };
  if (!access_token) throw new Error(`token exchange failed (${tok.status})`);
  return access_token;
}

export interface McpReply {
  status: number;
  // The JSON-RPC reply: `result` or `error`. Its shape depends on the method.
  body: { result?: { structuredContent?: Record<string, unknown>; content?: { type: string; text?: string }[]; isError?: boolean; tools?: { name: string }[] }; error?: { message: string } };
}

/** One stateless MCP request (2026-07-28: no session, version and client info in _meta). */
export async function callMcp(mcpUrl: string, token: string | undefined, method: string, params: Record<string, unknown> = {}): Promise<McpReply> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-live-check", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await res.text();
  if (!text) return { status: res.status, body: {} };
  const json = text.startsWith("{") ? text : (text.match(/^data: (.*)$/m)?.[1] ?? "{}");
  return { status: res.status, body: JSON.parse(json) as McpReply["body"] };
}
