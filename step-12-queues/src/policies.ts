import { type Embedder, toVectorLiteral } from "./embed";
import { ToolInputError } from "./orders";
import type { Sql } from "./sales";

/**
 * Search by meaning over each company's policies, with citations or an honest
 * "not covered". Every function runs inside forTenant() (the caller's
 * transaction with app.tenant_id set), and every query also says WHERE org_id = $1.
 */

/**
 * The lowest similarity (1 - cosine distance) we accept as "the policy covers this".
 * Tuned with the real model on evals/retrieval.json (see NOTES.md). The test
 * embedder is a different, cruder function, so it has its own threshold.
 */
export const THRESHOLDS = { real: 0.5, test: 0.3 } as const;
export const TOP_K = 3;

export const MAX_DOCUMENT_CHARS = 8000;
export const MAX_RULES = 60;

export interface Passage {
  line: number;
  content: string;
}

/**
 * One passage per numbered rule ("1. …", "2) …"). Text before the first rule
 * (a title) is skipped; a rule's following lines are joined to it.
 */
export function splitRules(text: string): Passage[] {
  const passages: Passage[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const m = line.match(/^(\d{1,3})[.)]\s+(.+)$/);
    if (m) passages.push({ line: Number(m[1]), content: m[2]!.trim() });
    else if (line && passages.length && !line.startsWith("#")) passages.at(-1)!.content += ` ${line}`;
  }
  const seen = new Set<number>();
  for (const p of passages) {
    if (seen.has(p.line)) throw new ToolInputError(`Rule number ${p.line} appears twice. Number each rule once (1., 2., 3., …).`);
    seen.add(p.line);
    if (p.content.length > 1000) throw new ToolInputError(`Rule ${p.line} is longer than 1,000 characters. Split it into shorter rules.`);
  }
  return passages;
}

/**
 * Replaces one policy document for the company IN ONE TRANSACTION (the caller's):
 * the old passages disappear and the new ones appear together, never half.
 */
export async function replaceDocument(
  tx: Sql,
  orgId: string,
  doc: { document_id: string; title: string; text: string },
  embed: Embedder,
) {
  if (doc.text.length > MAX_DOCUMENT_CHARS) {
    throw new ToolInputError(`The document is longer than ${MAX_DOCUMENT_CHARS} characters. Split it into several documents.`);
  }
  const passages = splitRules(doc.text);
  if (passages.length === 0) throw new ToolInputError('No numbered rules found. Write each rule on its own line as "1. …", "2. …".');
  if (passages.length > MAX_RULES) throw new ToolInputError(`At most ${MAX_RULES} rules per document.`);

  // Embed BEFORE writing, so a model error changes nothing.
  const vectors = await embed(passages.map((p) => p.content));

  const version = (
    await tx.query<{ version: number }>(
      `INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)
       ON CONFLICT (org_id, document_id) DO UPDATE
         SET title = EXCLUDED.title, version = policy_documents.version + 1, updated_at = now()
       RETURNING version`,
      [orgId, doc.document_id, doc.title],
    )
  ).rows[0]!.version;
  await tx.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, doc.document_id]);
  for (const [i, p] of passages.entries()) {
    await tx.query(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5::vector)`,
      [orgId, doc.document_id, p.line, p.content, toVectorLiteral(vectors[i]!)],
    );
  }
  return { document_id: doc.document_id, title: doc.title, version, rules: passages.length };
}

export interface SearchHit {
  document_id: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

/** The three nearest passages of THIS company, or abstain below the threshold. */
export async function searchPolicies(tx: Sql, orgId: string, questionVector: number[], threshold: number) {
  const { rows } = await tx.query<SearchHit & { similarity: string | number }>(
    `SELECT p.document_id, d.title, p.line, p.content,
            round((1 - (p.embedding <=> $2::vector))::numeric, 3) AS similarity
       FROM policy_passages p
       JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
      WHERE p.org_id = $1
      ORDER BY p.embedding <=> $2::vector
      LIMIT ${TOP_K}`,
    [orgId, toVectorLiteral(questionVector)],
  );
  const hits = rows.map((r) => ({ ...r, similarity: Number(r.similarity) }));
  const best = hits[0]?.similarity ?? 0;
  if (best < threshold) {
    return {
      abstained: true as const,
      best_similarity: best,
      passages: [] as SearchHit[],
      message:
        "The company's policies don't cover this. Tell the user the policies don't answer it; don't guess or use general knowledge as if it were policy.",
    };
  }
  // Only passages above the threshold are offered as evidence.
  return { abstained: false as const, best_similarity: best, passages: hits.filter((h) => h.similarity >= threshold), message: "" };
}

/**
 * Products of THIS company, by WORDS and by MEANING (hybrid).
 * Measured on three product-code queries ("800g", "5L", "1g"): meaning ranked the
 * right product first every time, but "1g" scored only 0.475 (below the 0.50
 * threshold, 0.011 ahead of "Desi Ghee 1kg"), while a plain word match on the
 * name found all three exactly. So exact name matches come first, then matches
 * by meaning above the threshold.
 */
export async function findProducts(tx: Sql, orgId: string, queryText: string, queryVector: number[], threshold: number, limit = 5) {
  const { rows } = await tx.query<{ product: string; description: string | null; list_price: string; similarity: string; matched_by: string }>(
    `SELECT name AS product, description, list_price::text AS list_price,
            round((1 - (description_embedding <=> $2::vector))::numeric, 3) AS similarity,
            CASE WHEN position(lower($4) IN lower(name)) > 0 THEN 'words' ELSE 'meaning' END AS matched_by
       FROM products
      WHERE org_id = $1 AND description_embedding IS NOT NULL
      ORDER BY (position(lower($4) IN lower(name)) > 0) DESC, description_embedding <=> $2::vector
      LIMIT $3`,
    [orgId, toVectorLiteral(queryVector), limit, queryText.trim()],
  );
  return rows
    .map((r) => ({ ...r, similarity: Number(r.similarity) }))
    .filter((r) => r.matched_by === "words" || r.similarity >= threshold);
}

/** Writes descriptions (from data/catalog.json) and their embeddings for a company's products. */
export async function embedProductDescriptions(tx: Sql, orgId: string, catalog: Record<string, string>, embed: Embedder) {
  const { rows } = await tx.query<{ product_id: number; name: string }>("SELECT product_id, name FROM products WHERE org_id = $1", [orgId]);
  const known = rows.filter((r) => catalog[r.name]);
  const vectors = await embed(known.map((r) => catalog[r.name]!));
  for (const [i, r] of known.entries()) {
    await tx.query(
      "UPDATE products SET description = $3, description_embedding = $4::vector WHERE org_id = $1 AND product_id = $2",
      [orgId, r.product_id, catalog[r.name], toVectorLiteral(vectors[i]!)],
    );
  }
  return known.length;
}
