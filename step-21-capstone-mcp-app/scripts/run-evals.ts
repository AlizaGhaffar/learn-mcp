/**
 * `npm run evals` — the 25 tool-selection evals against the DEPLOYED server, through
 * the Claude API's MCP connector (the API connects to our /mcp and calls the tools itself).
 *
 *   1. Signs up a brand-new THROWAWAY eval user through the real OAuth flow (random email and
 *      password made here and never stored). That user gets a new, empty company of its own,
 *      so prompts that write (a stock movement, a draft) never touch a real company.
 *   2. Sends each prompt to Claude with the server attached, reads which MCP tools it called.
 *   3. Grades with evals/grade.ts and writes evals/results/automated-<date>.md and .json.
 *
 * Needs Claude API credentials: `ant auth login`, or ANTHROPIC_API_KEY in your environment or
 * in .dev.vars (read here, never printed). COSTS A LITTLE per run (25 short requests).
 * Options: --server <url to /mcp>, --model <id>, --only E01,E07, --min-pass 0.9 (exit 1 below it), --set evals/dashboard.json
 */
import Anthropic from "@anthropic-ai/sdk";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { signUpThrowaway } from "./live-client.ts";
import { type EvalSet, type Graded, grade, passed, resultsTable } from "../evals/grade.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const MCP_URL = arg("server") ?? "https://learn-mcp-step-21.alizaghaffar.workers.dev/mcp";
const BASE = new URL(MCP_URL).origin;
const MODEL = arg("model") ?? "claude-opus-5-5";
const only = arg("only")?.split(",");
// Step 18: the release gate. Exit 1 when the pass rate is below this (0 to 1), so CI blocks the release.
const minPass = Number(arg("min-pass") ?? "0");
if (existsSync(".dev.vars")) process.loadEnvFile(".dev.vars"); // ANTHROPIC_API_KEY, if you keep it there

// -------------------------------------------------------------------------- the run

const set = JSON.parse(readFileSync(arg("set") ?? "evals/tool-selection.json", "utf8")) as EvalSet;
const cases = set.prompts.filter((c) => !only || only.includes(c.id));
const client = new Anthropic();
const token = await signUpThrowaway(MCP_URL, "Eval");
console.log(`Eval user signed up. Running ${cases.length} prompts on ${MODEL} against ${MCP_URL}`);

const SYSTEM =
  "You are Stockroom Inventory's assistant for a small distributor in Pakistan. Use the Stockroom Inventory tools to answer. " +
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
      mcp_servers: [{ type: "url", url: MCP_URL, name: "inventory", authorization_token: token }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "inventory" }],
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
const rate = rows.length ? rows.filter(passed).length / rows.length : 0;
if (rate < minPass) {
  console.error(`Pass rate ${(rate * 100).toFixed(0)}% is below the gate of ${(minPass * 100).toFixed(0)}%: release blocked.`);
  process.exit(1);
}
