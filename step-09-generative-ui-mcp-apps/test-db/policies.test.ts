import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import type { SqlRunner } from "../db/migrate-core.ts";
import { DIMENSIONS, testEmbedder, workersAiEmbedder } from "../src/embed";
import { forTenant } from "../src/orders";
import { THRESHOLDS, embedProductDescriptions, findProducts, replaceDocument, searchPolicies, splitRules } from "../src/policies";
import type { Sql } from "../src/sales";
import { loadCatalog, loadPolicyDocuments } from "../scripts/policy-data.ts";
import { asConnector } from "./matrix.ts";
import { freshDatabase } from "./setup.ts";

// Company A uses the "standard" policies (15% limit), company B the "strict" ones (10% limit).
const A = "org_policy_a";
const B = "org_policy_b";
let db: SqlRunner;
let pglite: PGlite;

const as = <T>(org: string, fn: (tx: Sql) => Promise<T>) => asConnector(pglite, () => forTenant(db, org, fn));
const ask = async (org: string, question: string) => {
  const [v] = await testEmbedder([question]);
  return as(org, (tx) => searchPolicies(tx, org, v!, THRESHOLDS.test));
};

beforeAll(async () => {
  ({ db, pglite } = await freshDatabase());
  await db.query("SELECT staging.copy_demo_company($1)", [A]);
  await db.query("SELECT staging.copy_demo_company($1)", [B]);
  // As the owner, like `npm run embed`.
  for (const [org, set] of [[A, "standard"], [B, "strict"]] as const) {
    for (const doc of loadPolicyDocuments(set)) await replaceDocument(db, org, doc, testEmbedder);
    await embedProductDescriptions(db, org, loadCatalog(), testEmbedder);
  }
}, 120_000);

describe("splitting a document into one passage per rule", () => {
  it("numbers, joins wrapped lines, skips the title", () => {
    expect(splitRules("# Title\n1. First rule\n   continues here\n2) Second rule")).toEqual([
      { line: 1, content: "First rule continues here" },
      { line: 2, content: "Second rule" },
    ]);
  });
  it("refuses duplicate rule numbers and over-long rules", () => {
    expect(() => splitRules("1. a\n1. b")).toThrow(/appears twice/);
    expect(() => splitRules(`1. ${"x".repeat(1001)}`)).toThrow(/longer than 1,000/);
  });
});

describe("embeddings", () => {
  it("the test embedder is deterministic and gives 1,024 numbers", async () => {
    const [a, b] = await testEmbedder(["Discounts above 10%", "Discounts above 10%"]);
    expect(a).toHaveLength(DIMENSIONS);
    expect(a).toEqual(b);
  });
  it("the Workers AI embedder fails LOUDLY on a vector that isn't 1,024 numbers", async () => {
    const fakeAi = { run: async () => ({ data: [[0.1, 0.2, 0.3]] }) };
    await expect(workersAiEmbedder(fakeAi)(["x"])).rejects.toThrow(/exactly 1024 numbers/);
  });
});

describe("search_sales_policy: cites or abstains, inside one company", () => {
  it("answers with document and rule number", async () => {
    const r = await ask(A, "Can a brand new customer get 20% off their first order?");
    expect(r.abstained).toBe(false);
    expect(r.passages[0]).toMatchObject({ document_id: "discounts", line: 3, title: "Discount policy" });
  });

  it("the same question gets EACH company's own rule", async () => {
    const q = "How many percent discount can a rep give without approval?";
    const a = await ask(A, q);
    const b = await ask(B, q);
    expect(a.passages.map((p) => p.content).join(" ")).toMatch(/15%/);
    expect(b.passages.map((p) => p.content).join(" ")).toMatch(/10%/);
  });

  it("abstains when the policies don't cover the question", async () => {
    const r = await ask(A, "What time does the Lahore warehouse open on Sundays?");
    expect(r.abstained).toBe(true);
    expect(r.passages).toEqual([]);
    expect(r.message).toMatch(/don't cover/);
  });

  it("TENANT ISOLATION: company A's search never returns a company B passage, and vice versa", async () => {
    const bTexts = new Set((await db.query<{ content: string }>("SELECT content FROM policy_passages WHERE org_id = $1", [B])).rows.map((r) => r.content));
    const aTexts = new Set((await db.query<{ content: string }>("SELECT content FROM policy_passages WHERE org_id = $1", [A])).rows.map((r) => r.content));
    for (const q of ["discount for new customers", "returning opened goods", "late payment fee", "credit limit", "regional director approval"]) {
      for (const p of (await ask(A, q)).passages) expect(bTexts.has(p.content), `A got a B passage for "${q}"`).toBe(false);
      for (const p of (await ask(B, q)).passages) expect(aTexts.has(p.content), `B got an A passage for "${q}"`).toBe(false);
    }
  });

  it("…even with the WHERE clause removed: RLS returns only A's passages", async () => {
    const orgs = await as(A, async (tx) => (await tx.query<{ org_id: string }>("SELECT DISTINCT org_id FROM policy_passages")).rows);
    expect(orgs).toEqual([{ org_id: A }]);
  });

  it("A can't write a passage or a document for B (WITH CHECK)", async () => {
    await expect(as(A, (tx) => tx.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'evil', 'x')", [B]))).rejects.toThrow(
      /row-level security/,
    );
  });
});

describe("add_policy_document: replace in one transaction", () => {
  it("a new version replaces the old passages completely", async () => {
    const v2 = await as(A, (tx) =>
      replaceDocument(tx, A, { document_id: "returns", title: "Returns policy", text: "1. All returns need a photo.\n2. Refunds take 7 days." }, testEmbedder),
    );
    expect(v2).toMatchObject({ version: 2, rules: 2 });
    const lines = await as(A, async (tx) => (await tx.query<{ line: number }>("SELECT line FROM policy_passages WHERE document_id = 'returns' ORDER BY line")).rows);
    expect(lines.map((r) => r.line)).toEqual([1, 2]);
  });

  it("all or nothing: if embedding fails, the old version is untouched", async () => {
    const broken = async () => {
      throw new Error("model down");
    };
    await expect(
      as(A, (tx) => replaceDocument(tx, A, { document_id: "returns", title: "Returns policy", text: "1. Something new." }, broken)),
    ).rejects.toThrow(/model down/);
    const count = await as(A, async (tx) => (await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE document_id = 'returns'")).rows[0]!.n);
    expect(count).toBe(2);
  });

  it("refuses a document with no numbered rules", async () => {
    await expect(as(A, (tx) => replaceDocument(tx, A, { document_id: "x", title: "X", text: "just prose" }, testEmbedder))).rejects.toThrow(/No numbered rules/);
  });
});

describe("find_products: words first, then meaning", () => {
  it("a product code matches by words", async () => {
    const [v] = await testEmbedder(["800g"]);
    const r = await as(A, (tx) => findProducts(tx, A, "800g", v!, THRESHOLDS.test));
    expect(r[0]).toMatchObject({ product: "Iodized Salt 800g", matched_by: "words" });
  });

  it("a description matches by meaning, within the company only", async () => {
    const [v] = await testEmbedder(["something for cooking oil frying"]);
    const r = await as(A, (tx) => findProducts(tx, A, "something for frying", v!, THRESHOLDS.test));
    expect(r[0]).toMatchObject({ product: "Cooking Oil 5L", matched_by: "meaning" });
  });
});
