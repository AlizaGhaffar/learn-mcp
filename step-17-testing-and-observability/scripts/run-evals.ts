/**
 * Step 17: `npm run evals` — the 30 tool-selection evals against the DEPLOYED server, through
 * the Claude API's MCP connector (the API connects to our /mcp and calls the tools itself).
 *
 *   1. Signs up a brand-new THROWAWAY eval user through the real OAuth flow (random email and
 *      password made here and never stored). That user gets a new, empty company of its own,
 *      so prompts that write (an order, an invite) never touch a real company.
 *   2. Sends each prompt to Claude with the server attached, reads which MCP tools it called.
 *   3. Grades with evals/grade.ts and writes evals/results/automated-<date>.md and .json.
 *
 * Needs Claude API credentials: `ant auth login`, or ANTHROPIC_API_KEY in your environment or
 * in .dev.vars (read here, never printed). COSTS A LITTLE per run (30 short requests).
 * Options: --server <url to /mcp>, --model <id>, --only E01,E07
 */
import Anthropic from "@anthropic-ai/sdk";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type EvalSet, type Graded, grade, passed, resultsTable } from "../evals/grade.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const MCP_URL = arg("server") ?? "https://learn-mcp-step-17.alizaghaffar.workers.dev/mcp";
const BASE = new URL(MCP_URL).origin;
const MODEL = arg("model") ?? "claude-opus-5-5";
const only = arg("only")?.split(",");
if (existsSync(".dev.vars")) process.loadEnvFile(".dev.vars"); // ANTHROPIC_API_KEY, if you keep it there

// ------------------------------------------------------------- the throwaway eval user

const REDIRECT_URI = "https://eval.invalid/callback"; // never opened; the code is read off the redirect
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

async function evalAccessToken(): Promise<string> {
  const reg = await fetch(`${BASE}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Stockroom evals", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }),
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
    resource: MCP_URL,
  });
  let res = await fetch(`${BASE}/api/auth/oauth2/authorize?${q}`, { redirect: "manual" });
  jar.store(res);
  let location = new URL(res.headers.get("location") ?? "", BASE);

  const post = async (to: URL, form: Record<string, string>) => {
    const r = await fetch(to, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header(), origin: BASE },
      body: new URLSearchParams(form).toString(),
    });
    jar.store(r);
    return r;
  };
  const tag = crypto.randomUUID().slice(0, 8);
  res = await post(location, { mode: "sign-up", name: `Eval ${tag}`, email: `eval-${tag}@example.com`, password: b64url(crypto.getRandomValues(new Uint8Array(24))) });
  if (res.status !== 303) throw new Error(`eval sign-up failed (${res.status})`);
  location = new URL(res.headers.get("location") ?? "", BASE);
  if (location.pathname === "/consent") location = new URL((await post(location, { decision: "allow" })).headers.get("location") ?? "", BASE);
  const code = location.searchParams.get("code");
  if (!code) throw new Error(`no authorization code (ended at ${location.pathname})`);

  const tok = await fetch(`${BASE}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id, code_verifier: verifier, resource: MCP_URL }).toString(),
  });
  const { access_token } = (await tok.json()) as { access_token?: string };
  if (!access_token) throw new Error(`token exchange failed (${tok.status})`);
  return access_token;
}

// -------------------------------------------------------------------------- the run

const set = JSON.parse(readFileSync("evals/tool-selection.json", "utf8")) as EvalSet;
const cases = set.prompts.filter((c) => !only || only.includes(c.id));
const client = new Anthropic();
const token = await evalAccessToken();
console.log(`Eval user signed up. Running ${cases.length} prompts on ${MODEL} against ${MCP_URL}`);

const SYSTEM =
  "You are Stockroom's sales assistant for a small distributor in Pakistan. Use the Stockroom tools to answer. " +
  "If a tool asks the user to confirm something, stop and ask; never confirm on the user's behalf.";

const rows: Graded[] = [];
let inputTokens = 0;
let outputTokens = 0;
for (const c of cases) {
  try {
    const msg = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 4000,
      betas: ["mcp-client-2025-11-20"],
      system: SYSTEM,
      mcp_servers: [{ type: "url", url: MCP_URL, name: "stockroom", authorization_token: token }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom" }],
      messages: [{ role: "user", content: c.prompt }],
    });
    inputTokens += msg.usage.input_tokens;
    outputTokens += msg.usage.output_tokens;
    const calls = msg.content.flatMap((b) => (b.type === "mcp_tool_use" ? [{ name: b.name, input: b.input }] : []));
    const g = grade(c, calls, set.widgets);
    rows.push(g);
    console.log(`${c.id} ${passed(g) ? "PASS" : "FAIL"}  ${g.called.join(" → ") || "(no tool)"}`);
  } catch (err) {
    // Only the error's kind and status: never the request (it carries the access token).
    const e = err as { status?: number; name?: string };
    rows.push({ id: c.id, expected: c.expected_tool, called: [], verdict: "no tool", widget: null, note: `API error ${e.status ?? ""} ${e.name ?? ""}`.trim() });
    console.log(`${c.id} ERROR ${e.status ?? ""} ${e.name ?? ""}`);
  }
}

const day = new Date().toISOString().slice(0, 10);
mkdirSync("evals/results", { recursive: true });
const title = `Automated tool-selection evals: ${MODEL}, ${day}`;
writeFileSync(`evals/results/automated-${day}.md`, resultsTable(title, rows) + `\nTokens: ${inputTokens} in, ${outputTokens} out.\n`);
writeFileSync(`evals/results/automated-${day}.json`, JSON.stringify({ model: MODEL, server: MCP_URL, day, inputTokens, outputTokens, rows }, null, 2) + "\n");
console.log(`\n${rows.filter(passed).length}/${rows.length} passed. Written to evals/results/automated-${day}.md`);
