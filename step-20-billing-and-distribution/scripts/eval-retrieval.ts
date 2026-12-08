/**
 * npm run eval:retrieval              → the REAL model (bge-m3 via Workers AI, my Wrangler login)
 * npm run eval:retrieval -- --ci      → the deterministic TEST embedder (no network) and FAIL if
 *                                       either number drops below evals/baseline.json
 * add --write-baseline to save the current test-embedder numbers as the new baseline.
 *
 * It loads both policy sets into a fresh PGlite (real Postgres + pgvector) and runs
 * the SAME search SQL the tool runs (searchPolicies), so it measures what users get.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Embedder, testEmbedder } from "../src/embed.ts";
import { THRESHOLDS, replaceDocument, searchPolicies } from "../src/policies.ts";
import { freshDatabase } from "../test-db/setup.ts";
import { POLICY_SETS, ROOT, loadPolicyDocuments, realEmbedderFromNode } from "./policy-data.ts";

const ci = process.argv.includes("--ci");
const writeBaseline = process.argv.includes("--write-baseline");
const mode = ci || writeBaseline ? "test" : "real";
const thresholdArg = process.argv.find((a) => a.startsWith("--threshold="));
const threshold = thresholdArg ? Number(thresholdArg.split("=")[1]) : THRESHOLDS[mode];

const questions: { set: string; q: string; expect: string }[] = JSON.parse(
  readFileSync(path.join(ROOT, "evals", "retrieval.json"), "utf8"),
).questions;

let embed: Embedder = testEmbedder;
let dispose = async () => {};
if (mode === "real") ({ embed, dispose } = await realEmbedderFromNode());

try {
  const { db } = await freshDatabase();
  for (const set of POLICY_SETS) {
    for (const doc of loadPolicyDocuments(set)) await replaceDocument(db, `eval-${set}`, doc, embed);
  }

  let found = 0, answerable = 0, abstainedRight = 0, offTopic = 0;
  const lines: string[] = [];
  const qVectors = await embed(questions.map((x) => x.q));
  for (const [i, x] of questions.entries()) {
    const r = await searchPolicies(db, `eval-${x.set}`, qVectors[i]!, threshold);
    const top = r.passages.map((p) => `${p.document_id}:${p.line}`);
    let ok: boolean;
    if (x.expect === "abstain") {
      offTopic++;
      ok = r.abstained;
      if (ok) abstainedRight++;
    } else {
      answerable++;
      ok = top.includes(x.expect);
      if (ok) found++;
    }
    lines.push(`${ok ? "✓" : "✗"} [${x.set}] best ${r.best_similarity.toFixed(3)} ${r.abstained ? "ABSTAIN" : top.join(" ")}  (want ${x.expect})  ${x.q}`);
  }

  console.log(`Embedder: ${mode === "real" ? "bge-m3 (Workers AI)" : "deterministic test embedder"}, threshold ${threshold}`);
  console.log(lines.join("\n"));
  const result = { found_in_top3: found, answerable, correct_abstentions: abstainedRight, off_topic: offTopic };
  console.log(`\nFound in top 3: ${found}/${answerable}   Correct abstentions: ${abstainedRight}/${offTopic}`);

  const baselinePath = path.join(ROOT, "evals", "baseline.json");
  if (writeBaseline) {
    writeFileSync(baselinePath, JSON.stringify({ embedder: "test", threshold, ...result }, null, 2) + "\n");
    console.log("Baseline written.");
  } else if (ci) {
    const base = JSON.parse(readFileSync(baselinePath, "utf8"));
    if (found < base.found_in_top3 || abstainedRight < base.correct_abstentions) {
      console.error(`FAIL: retrieval dropped below the baseline (${base.found_in_top3} found, ${base.correct_abstentions} abstentions).`);
      process.exit(1);
    }
    console.log("OK: not below the baseline.");
  }
} finally {
  await dispose();
}
