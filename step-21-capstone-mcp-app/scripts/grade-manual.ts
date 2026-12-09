/**
 * Grades the manual eval pass without any AI or API key, using the same rules as the automated
 * run (evals/grade.ts).
 *
 *   npm run eval:manual            -> claude.ai   (evals/manual-claude.txt)
 *   npm run eval:manual -- chatgpt -> ChatGPT     (evals/manual-chatgpt.txt)
 *   npm run eval:manual -- agent   -> a blind dry run by a separate agent (evals/manual-agent.txt)
 *
 * First run: creates the answer file with all 25 prompts. Fill in the first tool after each "=",
 * then run again: it grades, writes evals/results/manual-<client>.md and updates the row in NOTES.md.
 * A short unique part of a tool name is enough ("dash" for show_inventory_dashboard); "none" means
 * the model answered without a tool.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type EvalSet, type Graded, grade, passed, resultsTable } from "../evals/grade.ts";

// claude.ai and ChatGPT are typed in by hand; "agent" is a blind dry run by a separate Claude Code
// agent that saw only the tool descriptions, never the expected answers.
const labels = { claude: "claude.ai", chatgpt: "ChatGPT", agent: "Claude Code blind agent (dry run)" } as const;
const arg = (process.argv[2] ?? "claude").toLowerCase();
const client: keyof typeof labels = arg === "chatgpt" || arg === "agent" ? arg : "claude";
const label = labels[client];
const answers = `evals/manual-${client}.txt`;
const set = JSON.parse(readFileSync("evals/tool-selection.json", "utf8")) as EvalSet;

// Every tool name the answers may use (the eval's tools plus the member tools).
const tools = [
  ...new Set([
    ...set.prompts.flatMap((p) => [p.expected_tool, ...(p.also_ok ?? [])]),
    "list_my_companies", "list_company_members", "invite_member", "remove_member",
  ]),
];

if (!existsSync(answers)) {
  const lines = [
    `# Manual eval answers for ${label}. One NEW chat per prompt.`,
    "# After each '=' write the FIRST Stockroom tool the model called (a short unique part is enough, e.g. dash, reorder, view).",
    "# Write 'none' if it answered without a tool. Then run the same command again to grade.",
    "",
    ...set.prompts.flatMap((p) => [`# ${p.id} (${p.persona}): ${p.prompt}`, `${p.id} = `, ""]),
  ];
  writeFileSync(answers, lines.join("\n"));
  console.log(`Created ${answers}. Fill it in, then run the same command again.`);
} else {
  gradeAnswers();
}

/** Turns what was typed into a tool name: exact, or the one tool that contains it. */
function resolve(typed: string): string | null | "ambiguous" {
  const t = typed.trim().toLowerCase().replace(/[`\s]+/g, "_");
  if (t === "none" || t === "no_tool") return null;
  if (tools.includes(t)) return t;
  const hits = tools.filter((n) => n.includes(t));
  return hits.length === 1 ? hits[0]! : "ambiguous";
}

function gradeAnswers(): void {
  const typed = new Map<string, string>();
  for (const line of readFileSync(answers, "utf8").split(/\r?\n/)) {
    const m = /^\s*(I\d{2})\s*=\s*(.*)$/.exec(line);
    if (m) typed.set(m[1]!, m[2]!.trim());
  }

  const problems: string[] = [];
  const rows: Graded[] = [];
  for (const c of set.prompts) {
    const raw = typed.get(c.id) ?? "";
    if (!raw) { problems.push(`${c.id}: empty`); continue; }
    const name = resolve(raw);
    if (name === "ambiguous") { problems.push(`${c.id}: "${raw}" matches no tool or more than one, write more of the name`); continue; }
    // Only the first tool is known in a manual pass, so the input is empty (no argument checks).
    rows.push(grade({ ...c, expected_args: undefined, expected_panels: undefined }, name ? [{ name, input: {} }] : [], set.widgets));
  }

  if (problems.length) {
    console.log(`Fix these lines in ${answers}, then run again:\n  ${problems.join("\n  ")}`);
    process.exitCode = 1;
    return;
  }

  const ok = rows.filter(passed).length;
  mkdirSync("evals/results", { recursive: true });
  const out = `evals/results/manual-${client}.md`;
  writeFileSync(out, resultsTable(`Manual eval pass: ${label}`, rows));

  // Update this client's row in NOTES.md, keeping the rest of the file as it is.
  const notes = readFileSync("NOTES.md", "utf8");
  const failed = rows.filter((g) => !passed(g)).map((g) => `${g.id} (${g.note || g.verdict})`);
  const row = `| Manual | ${label} | ${ok} / ${rows.length} | ${failed.length ? `Failed: ${failed.join("; ")}. ` : ""}Details: [${out}](${out}) |`;
  const updated = notes.replace(new RegExp(`^\\| Manual \\| ${label.replace(".", "\\.")} \\|.*$`, "m"), row);
  if (updated !== notes) writeFileSync("NOTES.md", updated);

  console.log(`${label}: ${ok} / ${rows.length} passed. Wrote ${out}${updated !== notes ? " and updated NOTES.md" : ""}.`);
  for (const g of rows.filter((x) => !passed(x))) console.log(`  ${g.id}: ${g.verdict}, ${g.note}`);
}
