import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { env } from "cloudflare:workers";
import { auth } from "./auth";

/**
 * The three pages a person sees while connecting this server in Claude or
 * ChatGPT. They are plain server-rendered HTML forms: no client-side
 * JavaScript, so nothing to bundle and nothing a script injection could hijack.
 *
 *   /sign-in         → sign in or create an account (email + password)
 *   /select-company  → only if the user belongs to several companies
 *   /consent         → "Allow <client> to use your Stockroom notes?"
 *
 * Each page keeps Better Auth's signed `oauth_query` (the original OAuth
 * request, signed by our server) and sends it back, so the flow continues
 * exactly where it left off and can't be tampered with.
 */

const SECURITY_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:*; frame-ancestors 'none'; base-uri 'none'",
};

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(title: string, body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Stockroom</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;background:#f6f7f9;color:#1d2330;margin:0;display:grid;place-items:center;min-height:100vh}
main{background:#fff;border:1px solid #dde1e8;border-radius:12px;padding:28px 32px;width:min(380px,90vw)}
h1{font-size:20px;margin:0 0 4px} p{color:#555c6b;margin:0 0 16px} label{display:block;font-size:14px;margin:12px 0 4px}
input[type=text],input[type=email],input[type=password]{width:100%;box-sizing:border-box;padding:9px 10px;border:1px solid #c7ccd6;border-radius:8px;font:inherit}
button{margin-top:18px;width:100%;padding:10px;border:0;border-radius:8px;background:#1f6feb;color:#fff;font:inherit;cursor:pointer}
button.secondary{background:#e9ecf1;color:#1d2330} .err{background:#fdecec;color:#9b1c1c;padding:8px 10px;border-radius:8px;font-size:14px}
.row{display:flex;gap:8px} .row button{flex:1} ul{padding-left:20px;color:#555c6b} .opt{display:flex;gap:8px;align-items:center;margin:8px 0}
</style></head><body><main>${body}</main></body></html>`,
    { status, headers: SECURITY_HEADERS },
  );
}

/** The signed OAuth query this page was opened with (without the leading "?"). */
const oauthQueryOf = (url: URL) => url.search.replace(/^\?/, "");

/** Calls a Better Auth endpoint internally, as the browser that sent `request`. */
async function callAuth(request: Request, path: string, body: unknown): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json", origin: new URL(request.url).origin });
  const cookie = request.headers.get("cookie");
  if (cookie) headers.set("cookie", cookie);
  const ua = request.headers.get("user-agent");
  if (ua) headers.set("user-agent", ua);
  return auth.handler(
    new Request(new URL(`/api/auth${path}`, request.url), { method: "POST", headers, body: JSON.stringify(body) }),
  );
}

/** Turns a Better Auth JSON answer into a browser redirect, keeping its cookies. */
async function followAuth(res: Response, fallback: string): Promise<Response> {
  const data = (await res.clone().json().catch(() => ({}))) as { url?: string; redirect?: boolean };
  const headers = new Headers({ location: data.url ?? fallback, "cache-control": "no-store" });
  for (const c of res.headers.getSetCookie()) headers.append("set-cookie", c);
  return new Response(null, { status: 303, headers });
}

async function sessionOf(request: Request) {
  return auth.api.getSession({ headers: request.headers });
}

// ---------------------------------------------------------------- /sign-in

function signInForm(oauthQuery: string, mode: "sign-in" | "sign-up", error?: string, next?: string) {
  const isUp = mode === "sign-up";
  // Keep where to go after signing in (only ever an /invite/<id> page).
  const action = [oauthQuery, next ? `__next=${encodeURIComponent(next)}` : ""].filter(Boolean).join("&");
  const switchTo = isUp ? "sign-in" : "sign-up";
  return page(
    isUp ? "Create account" : "Sign in",
    `<h1>${isUp ? "Create your Stockroom account" : "Sign in to Stockroom"}</h1>
<p>${isUp ? "A personal company is created for you." : "To connect your notes to your AI assistant."}</p>
${error ? `<div class="err">${esc(error)}</div>` : ""}
<form method="post" action="/sign-in?${esc(action)}">
<input type="hidden" name="mode" value="${mode}">
${isUp ? `<label for="name">Your name</label><input id="name" type="text" name="name" required maxlength="80" autocomplete="name">` : ""}
<label for="email">Email</label><input id="email" type="email" name="email" required maxlength="254" autocomplete="email">
<label for="password">Password${isUp ? " (at least 12 characters)" : ""}</label>
<input id="password" type="password" name="password" required minlength="${isUp ? 12 : 1}" maxlength="128" autocomplete="${isUp ? "new-password" : "current-password"}">
<button type="submit">${isUp ? "Create account" : "Sign in"}</button>
</form>
<form method="get" action="/sign-in"><input type="hidden" name="__mode" value="${switchTo}">
${[...new URLSearchParams(action)].map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("")}
<button class="secondary" type="submit">${isUp ? "I already have an account" : "Create an account instead"}</button></form>`,
    error ? 400 : 200,
  );
}

export async function handleSignIn(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const params = new URLSearchParams(url.search);
  const mode = params.get("__mode") === "sign-up" ? "sign-up" : "sign-in";
  params.delete("__mode");
  // Only an invite page may be a "next" target, so this can't become an open redirect.
  const rawNext = params.get("__next") ?? "";
  params.delete("__next");
  const next = /^\/invite\/[A-Za-z0-9_-]{16,128}$/.test(rawNext) ? rawNext : undefined;
  const oauthQuery = params.toString();

  if (request.method === "GET") return signInForm(oauthQuery, mode, undefined, next);
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const form = await request.formData();
  const postedMode = form.get("mode") === "sign-up" ? "sign-up" : "sign-in";
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  const name = String(form.get("name") ?? "").trim();
  if (!email || !password || (postedMode === "sign-up" && !name)) {
    return signInForm(oauthQuery, postedMode, "Please fill in every field.", next);
  }

  const res =
    postedMode === "sign-up"
      ? await callAuth(request, "/sign-up/email", { email, password, name, oauth_query: oauthQuery || undefined })
      : await callAuth(request, "/sign-in/email", { email, password, oauth_query: oauthQuery || undefined });

  if (!res.ok) {
    // Same message for a wrong email or a wrong password, so the form doesn't
    // reveal which emails have accounts.
    const message =
      postedMode === "sign-up"
        ? "Couldn't create the account. Use a valid email and a password of at least 12 characters, or sign in if you already have an account."
        : "Email or password is incorrect.";
    return signInForm(oauthQuery, postedMode, message, next);
  }
  return followAuth(res, next ?? "/signed-in");
}

// ---------------------------------------------------------- /select-company

export async function handleSelectCompany(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = oauthQueryOf(url);
  const session = await sessionOf(request);
  if (!session) return Response.redirect(new URL(`/sign-in?${oauthQuery}`, url).toString(), 303);

  if (request.method === "POST") {
    const form = await request.formData();
    const organizationId = String(form.get("organizationId") ?? "");
    // Better Auth refuses a company the user isn't a member of.
    const set = await callAuth(request, "/organization/set-active", { organizationId });
    if (!set.ok) return page("Pick a company", `<div class="err">You are not a member of that company.</div>`, 403);
    const cont = await callAuth(request, "/oauth2/continue", { postLogin: true, oauth_query: oauthQuery });
    return followAuth(cont, "/signed-in");
  }

  const orgs = (await auth.api.listOrganizations({ headers: request.headers })) as { id: string; name: string }[];
  const active = session.session.activeOrganizationId;
  return page(
    "Pick a company",
    `<h1>Which company?</h1><p>This connection will only see that company's data. To use another company later, reconnect.</p>
<form method="post" action="/select-company?${esc(oauthQuery)}">
${orgs.map((o) => `<label class="opt"><input type="radio" name="organizationId" value="${esc(o.id)}" ${o.id === active ? "checked" : ""} required> ${esc(o.name)}</label>`).join("")}
<button type="submit">Continue</button></form>`,
  );
}

// ---------------------------------------------------------------- /consent

export async function handleConsent(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = oauthQueryOf(url);
  // Only render a consent page for a query our own server signed.
  if (!oauthQuery || !(await verifyOAuthQueryParams(oauthQuery, env.BETTER_AUTH_SECRET))) {
    return page("Consent", `<div class="err">This sign-in link is invalid or has expired. Start connecting again from your AI app.</div>`, 400);
  }
  const session = await sessionOf(request);
  if (!session) return Response.redirect(new URL(`/sign-in?${oauthQuery}`, url).toString(), 303);

  if (request.method === "POST") {
    const form = await request.formData();
    const accept = form.get("decision") === "allow";
    const res = await callAuth(request, "/oauth2/consent", { accept, oauth_query: oauthQuery });
    return followAuth(res, "/signed-in");
  }

  const q = new URLSearchParams(oauthQuery);
  const clientId = q.get("client_id") ?? "";
  const scopes = (q.get("scope") ?? "").split(" ").filter(Boolean);
  let clientName = clientId;
  try {
    const client = (await auth.api.getOAuthClientPublic({ query: { client_id: clientId }, headers: request.headers })) as {
      client_name?: string;
    };
    clientName = client?.client_name || clientId;
  } catch {
    /* fall back to the client id */
  }
  const describe: Record<string, string> = {
    openid: "Know who you are",
    profile: "See your name",
    email: "See your email address",
    offline_access: "Stay connected without asking you to sign in again",
  };
  return page(
    "Allow access",
    `<h1>Allow ${esc(clientName)}?</h1>
<p>Signed in as <b>${esc(session.user.email)}</b>. It will be able to read and change <b>your own</b> Stockroom notes in your current company, and to:</p>
<ul>${scopes.map((s) => `<li>${esc(describe[s] ?? s)}</li>`).join("")}</ul>
<form method="post" action="/consent?${esc(oauthQuery)}" class="row">
<button class="secondary" name="decision" value="deny" type="submit">Deny</button>
<button name="decision" value="allow" type="submit">Allow</button></form>`,
  );
}

export function signedInPage(): Response {
  return page("Signed in", `<h1>You're signed in</h1><p>You can close this window and return to your AI app.</p>`);
}

// ------------------------------------------------------------------ /invite/<id>

/**
 * Accepting an invitation. The link's long random id is the proof (emails aren't
 * verified yet); Better Auth also checks it is pending, not expired, and that the
 * signed-in user's email is exactly the invited one, then adds the membership.
 */
export async function handleInvite(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const id = url.pathname.slice("/invite/".length);
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(id)) return page("Invitation", `<div class="err">This invitation link is not valid.</div>`, 400);

  const session = await sessionOf(request);
  if (!session) {
    return page(
      "Invitation",
      `<h1>You're invited to a Stockroom company</h1><p>Sign in (or create an account) with the email address the invitation was sent to.</p>
<form method="get" action="/sign-in"><input type="hidden" name="__next" value="/invite/${esc(id)}"><button type="submit">Sign in to accept</button></form>`,
    );
  }

  if (request.method === "POST") {
    const res = await callAuth(request, "/organization/accept-invitation", { invitationId: id });
    if (!res.ok) {
      return page(
        "Invitation",
        `<div class="err">This invitation can't be accepted: it may have expired or been used already, or it was sent to a different email than <b>${esc(session.user.email)}</b>.</div>`,
        400,
      );
    }
    return page(
      "Invitation accepted",
      `<h1>You've joined the company</h1><p>To work in it from Claude or ChatGPT, <b>reconnect</b> the Stockroom connector and pick this company on the "Which company?" page.</p>`,
    );
  }

  return page(
    "Invitation",
    `<h1>Join this Stockroom company?</h1><p>Signed in as <b>${esc(session.user.email)}</b>.</p>
<form method="post" action="/invite/${esc(id)}" class="row"><button type="submit">Accept invitation</button></form>`,
  );
}
