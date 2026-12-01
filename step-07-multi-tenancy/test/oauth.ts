import { exports } from "cloudflare:workers";

/**
 * Drives the REAL OAuth 2.1 flow against the Worker, the way Claude or ChatGPT
 * does: register a client (DCR), open /authorize with PKCE and resource=/mcp,
 * sign up on our /sign-in page, approve on /consent, then swap the code for a
 * JWT access token at /oauth2/token. No shortcuts into the database.
 */
export const BASE = "http://localhost";
export const RESOURCE = `${BASE}/mcp`;
// We never follow this redirect; we just read the code off it.
const REDIRECT_URI = "https://client.example.com/callback";

const fetchWorker = (path: string, init?: RequestInit) =>
  exports.default.fetch(new URL(path, BASE).toString(), { redirect: "manual", ...init });

class CookieJar {
  private cookies = new Map<string, string>();
  store(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair!.indexOf("=");
      this.cookies.set(pair!.slice(0, i).trim(), pair!.slice(i + 1).trim());
    }
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function registerClient(): Promise<string> {
  const res = await fetchWorker("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test MCP Client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  const body = (await res.json()) as { client_id?: string };
  if (!body.client_id) throw new Error(`DCR failed: ${res.status} ${JSON.stringify(body)}`);
  return body.client_id;
}

export interface SignedInUser {
  email: string;
  accessToken: string;
  claims: Record<string, unknown>;
  /** The browser session cookie, to come back and connect again. */
  cookie: string;
}

interface Pending {
  verifier: string;
  resource: string;
}

/** Opens /authorize with PKCE, like the AI app does; returns where it redirected. */
async function startAuthorize(clientId: string, resource: string, jar: CookieJar): Promise<{ location: string; pending: Pending }> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URL("/api/auth/oauth2/authorize", BASE);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email offline_access",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: crypto.randomUUID(),
    ...(resource ? { resource } : {}),
  }).toString();
  const res = await fetchWorker(authorize.pathname + authorize.search, { headers: { cookie: jar.header() } });
  jar.store(res);
  return { location: res.headers.get("location") ?? "", pending: { verifier, resource } };
}

/** Posts a form on one of our pages, as the browser holding `jar`. */
async function postForm(location: string, jar: CookieJar, form: Record<string, string>): Promise<Response> {
  const url = new URL(location, BASE);
  const res = await fetchWorker(url.pathname + url.search, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header(), origin: BASE },
    body: new URLSearchParams(form).toString(),
  });
  jar.store(res);
  return res;
}

/** From consent (if shown) to the redirect_uri, then code → token. */
async function finish(location: string, jar: CookieJar, clientId: string, pending: Pending, email: string): Promise<SignedInUser> {
  if (location.includes("/consent")) {
    location = (await postForm(location, jar, { decision: "allow" })).headers.get("location") ?? "";
  }
  const code = new URL(location, BASE).searchParams.get("code");
  if (!code) throw new Error(`no authorization code; ended at ${location}`);

  const res = await fetchWorker("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: pending.verifier,
      ...(pending.resource ? { resource: pending.resource } : {}),
    }).toString(),
  });
  const token = (await res.json()) as { access_token?: string };
  if (!token.access_token) throw new Error(`token exchange failed: ${res.status} ${JSON.stringify(token)}`);
  // A JWT has three dot-separated parts; an opaque token has none to decode.
  const payload = token.access_token.split(".")[1];
  const claims = payload
    ? (JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>)
    : {};
  return { email, accessToken: token.access_token, claims, cookie: jar.header() };
}

/** Signs up a NEW user through the OAuth flow and returns their access token. */
export async function connectNewUser(clientId: string, name: string, opts: { resource?: string } = {}): Promise<SignedInUser> {
  const email = `${name.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const jar = new CookieJar();
  // resource: "" means "don't ask for a token bound to /mcp".
  const { location, pending } = await startAuthorize(clientId, opts.resource ?? RESOURCE, jar);
  if (!location.includes("/sign-in")) throw new Error(`authorize did not redirect to sign-in: ${location}`);

  const res = await postForm(location, jar, { mode: "sign-up", name, email, password: "correct-horse-battery-staple" });
  if (res.status !== 303) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`);
  return finish(res.headers.get("location") ?? "", jar, clientId, pending, email);
}

/**
 * Connects AGAIN as an already signed-in user (their session cookie), picking
 * `orgId` on /select-company if the server asks. Returns the new token, or the
 * failed picker response when the pick is refused.
 */
export async function reconnect(
  user: SignedInUser,
  clientId: string,
  orgId: string,
): Promise<{ askedToPick: boolean; user?: SignedInUser; refused?: Response }> {
  const jar = new CookieJar();
  for (const part of user.cookie.split("; ")) {
    const i = part.indexOf("=");
    jar.store(new Response(null, { headers: { "set-cookie": `${part.slice(0, i)}=${part.slice(i + 1)}` } }));
  }
  let { location, pending } = await startAuthorize(clientId, RESOURCE, jar);
  const askedToPick = location.includes("/select-company");
  if (askedToPick) {
    const res = await postForm(location, jar, { organizationId: orgId });
    if (res.status !== 303) return { askedToPick, refused: res };
    location = res.headers.get("location") ?? "";
  }
  return { askedToPick, user: await finish(location, jar, clientId, pending, user.email) };
}
