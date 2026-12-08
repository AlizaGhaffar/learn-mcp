/**
 * Turning text into embeddings.
 *
 * The question and the passages MUST use the same model: an embedding only
 * means something next to other embeddings from that model (same dimensions,
 * same "directions" for the same meaning). Mixing models gives similarities
 * that look like numbers but mean nothing.
 */
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const DIMENSIONS = 1024;

export type Embedder = (texts: string[]) => Promise<number[][]>;

/** The minimal slice of the Workers AI binding we use (env.AI). */
export interface AiBinding {
  run(model: string, input: { text: string[] }): Promise<unknown>;
}

/** Real embeddings from bge-m3 on Workers AI. Fails LOUDLY on anything but 1,024 numbers per text. */
export function workersAiEmbedder(ai: AiBinding): Embedder {
  return async (texts) => {
    if (texts.length === 0) return [];
    const out: number[][] = [];
    // Small batches keep each Workers AI call well inside its limits.
    for (let i = 0; i < texts.length; i += 50) {
      const batch = texts.slice(i, i + 50);
      const result = (await ai.run(EMBEDDING_MODEL, { text: batch })) as { data?: number[][] };
      const vectors = result?.data;
      if (!Array.isArray(vectors) || vectors.length !== batch.length) {
        throw new Error(`Embedding failed: expected ${batch.length} vectors from ${EMBEDDING_MODEL}`);
      }
      for (const v of vectors) {
        if (!Array.isArray(v) || v.length !== DIMENSIONS || !v.every(Number.isFinite)) {
          throw new Error(`Embedding failed: every vector must have exactly ${DIMENSIONS} numbers`);
        }
        out.push(v);
      }
    }
    return out;
  };
}

// ---------------------------------------------------------------------------
// A DETERMINISTIC test embedder: no network, same output every time, so unit
// tests and CI can check retrieval without Workers AI. It is NOT a language
// model: it maps words to a few business concepts and hashes them into 1,024
// numbers. Good enough to tell "discount" questions from "returns" questions;
// the real model is what we measure and tune the threshold with.
// ---------------------------------------------------------------------------

const STOP = new Set(
  "a an the of to for in on at by with and or is are be can do does i we our my me you your it this that what how when which who if any there their them from as up out about".split(" "),
);

/** Words that mean the same thing for this domain are folded into one concept. */
const CONCEPTS: Record<string, string> = {
  discount: "discount", discounts: "discount", off: "discount", percent: "discount", "%": "discount", markdown: "discount", cheaper: "discount", reduction: "discount",
  return: "return", returns: "return", returned: "return", refund: "return", refunds: "return", exchange: "return", send: "return", back: "return",
  opened: "opened", open: "opened", unsealed: "opened", seal: "opened", sealed: "opened",
  credit: "credit", later: "credit", terms: "credit", invoice: "credit", invoices: "credit", owe: "credit", "30-day": "credit", days: "days", day: "days",
  pay: "pay", paid: "pay", payment: "pay", payments: "pay", late: "late", overdue: "late",
  new: "new", first: "new", "first-time": "new",
  customer: "customer", customers: "customer", buyer: "customer", client: "customer",
  manager: "manager", approval: "approve", approve: "approve", approved: "approve", sign: "approve", signoff: "approve",
  cold: "cold", chilled: "cold", refrigerated: "cold", fridge: "cold", freezer: "cold", frozen: "cold", vaccine: "cold", vaccines: "cold", cool: "cold",
  damaged: "damaged", broken: "damaged", defective: "damaged", spoiled: "damaged", expired: "damaged",
  limit: "limit", maximum: "limit", max: "limit", most: "limit", cap: "limit", above: "limit", over: "limit", more: "limit",
  rice: "rice", basmati: "rice", oil: "oil", cooking: "oil", ghee: "oil", tea: "tea", sugar: "sugar", lentils: "pulses", chickpeas: "pulses", salt: "salt", flour: "flour", atta: "flour", saffron: "spice", spice: "spice",
  bulk: "bulk", large: "bulk", wholesale: "bulk", quantity: "bulk", units: "bulk", cartons: "bulk",
};

function stem(w: string): string {
  if (CONCEPTS[w]) return CONCEPTS[w]!;
  const s = w.replace(/(ing|ed|es|s)$/, "");
  return CONCEPTS[s] ?? s;
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export const testEmbedder: Embedder = async (texts) =>
  texts.map((text) => {
    const v = new Array<number>(DIMENSIONS).fill(0);
    const words = text
      .toLowerCase()
      .replace(/(\d+)\s*%/g, " % ")
      .split(/[^a-z0-9%-]+/)
      .filter((w) => w && !STOP.has(w) && !/^\d+$/.test(w));
    for (const w of words) {
      const concept = stem(w);
      const h = fnv1a(concept);
      v[h % DIMENSIONS]! += 1;
      v[(h >>> 10) % DIMENSIONS]! += 0.5; // a second slot makes accidental collisions rarer
    }
    const norm = Math.sqrt(v.reduce((t, x) => t + x * x, 0)) || 1;
    return v.map((x) => x / norm);
  });

/** pgvector's text format: '[0.1,0.2,…]'. */
export const toVectorLiteral = (v: number[]) => `[${v.join(",")}]`;
