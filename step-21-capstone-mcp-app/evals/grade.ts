/**
 * Grading the tool-selection evals (from step 17). Pure functions (no network), so the grading
 * itself is unit-tested (test-db/grade.test.ts) and the same rules grade the
 * automated run and the manual pass in each client.
 */

export interface EvalCase {
  id: string;
  persona: "manager" | "staff";
  prompt: string;
  expected_tool: string;
  expected_args?: Record<string, unknown>;
  also_ok?: string[];
  /** Step 19: for show_dashboard, panel types that must be in the screen (more are fine). */
  expected_panels?: string[];
}

export interface EvalSet {
  widgets: Record<string, string>;
  prompts: EvalCase[];
}

export type Verdict = "pass" | "pass (alternative)" | "wrong args" | "wrong tool" | "no tool";

export interface Graded {
  id: string;
  expected: string;
  called: string[]; // every MCP tool the model called, in order
  verdict: Verdict;
  widget: string | null; // the widget the expected tool shows, when it was called
  note: string;
}

const norm = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : JSON.stringify(v));

/** Every expected argument must be present with the same value (strings: case-insensitive). */
export function argsMatch(expected: Record<string, unknown> | undefined, actual: unknown): boolean {
  if (!expected) return true;
  const a = (actual && typeof actual === "object" ? actual : {}) as Record<string, unknown>;
  return Object.entries(expected).every(([k, v]) => k in a && norm(a[k]) === norm(v));
}

/** Step 19: every expected panel type is among the panels the model asked for. */
export function panelsMatch(expected: string[] | undefined, actual: unknown): boolean {
  if (!expected?.length) return true;
  // Inventory dashboard panels are plain names: ["kpis", "low_stock", ...].
  const panels = (actual as { panels?: unknown[] } | null)?.panels;
  const types = Array.isArray(panels) ? panels : [];
  return expected.every((t) => types.includes(t));
}

/**
 * The FIRST tool decides the verdict: that is the model's choice for the prompt. A reasonable
 * look-up first (also_ok) passes as an alternative if the expected tool follows.
 */
export function grade(c: EvalCase, calls: { name: string; input: unknown }[], widgets: Record<string, string>): Graded {
  const called = calls.map((x) => x.name);
  const base = { id: c.id, expected: c.expected_tool, called };
  const widget = called.includes(c.expected_tool) ? (widgets[c.expected_tool] ?? null) : null;
  if (calls.length === 0) return { ...base, verdict: "no tool", widget, note: "answered without calling a tool" };
  const first = calls[0]!;
  if (first.name === c.expected_tool) {
    return argsMatch(c.expected_args, first.input) && panelsMatch(c.expected_panels, first.input)
      ? { ...base, verdict: "pass", widget, note: "" }
      : { ...base, verdict: "wrong args", widget, note: `expected ${JSON.stringify(c.expected_args ?? {})}${c.expected_panels ? ` with panels ${c.expected_panels.join(", ")}` : ""}` };
  }
  if (c.also_ok?.includes(first.name)) {
    const later = calls.find((x) => x.name === c.expected_tool);
    if (!later) return { ...base, verdict: "pass (alternative)", widget, note: `looked up with ${first.name} first` };
    return argsMatch(c.expected_args, later.input) && panelsMatch(c.expected_panels, later.input)
      ? { ...base, verdict: "pass (alternative)", widget, note: `${first.name} first, then ${c.expected_tool}` }
      : { ...base, verdict: "wrong args", widget, note: `expected ${JSON.stringify(c.expected_args ?? {})}${c.expected_panels ? ` with panels ${c.expected_panels.join(", ")}` : ""}` };
  }
  return { ...base, verdict: "wrong tool", widget, note: `first called ${first.name}` };
}

export const passed = (g: Graded) => g.verdict === "pass" || g.verdict === "pass (alternative)";

/** The results table written to evals/results/ (Markdown, so it reads well on GitHub). */
export function resultsTable(title: string, rows: Graded[]): string {
  const ok = rows.filter(passed).length;
  const lines = [
    `# ${title}`,
    "",
    `**${ok} / ${rows.length} passed** (${Math.round((100 * ok) / Math.max(rows.length, 1))}%)`,
    "",
    "| Id | Expected tool | Called | Verdict | Widget | Note |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows.map((g) => `| ${g.id} | \`${g.expected}\` | ${g.called.map((n) => `\`${n}\``).join(" → ") || "—"} | ${g.verdict} | ${g.widget ?? "—"} | ${g.note} |`),
  ];
  return lines.join("\n") + "\n";
}
