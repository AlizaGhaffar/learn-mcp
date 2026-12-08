// Shared by the embed script, the eval script and the tests: reads the policy
// documents of a policy set (data/policies/<set>/*.md) and the product catalog.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const POLICY_SETS = ["standard", "strict"] as const;
export type PolicySet = (typeof POLICY_SETS)[number];

export function loadPolicyDocuments(set: PolicySet) {
  const dir = path.join(ROOT, "data", "policies", set);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => {
      const text = readFileSync(path.join(dir, f), "utf8");
      const title = text.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? f;
      return { document_id: f.replace(/\.md$/, ""), title, text };
    });
}

export function loadCatalog(): Record<string, string> {
  return JSON.parse(readFileSync(path.join(ROOT, "data", "catalog.json"), "utf8")).products;
}

/** The real bge-m3 embedder, from Node, through Wrangler's login (no API key). */
export async function realEmbedderFromNode() {
  const { getPlatformProxy } = await import("wrangler");
  // getPlatformProxy loads every binding; Hyperdrive needs a local address it will never use here.
  for (const b of ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"]) {
    process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${b}`] ??= "postgresql://unused:unused@127.0.0.1:1/none";
  }
  const proxy = await getPlatformProxy<{ AI: import("../src/embed.ts").AiBinding }>({ configPath: path.join(ROOT, "wrangler.jsonc") });
  const { workersAiEmbedder } = await import("../src/embed.ts");
  return { embed: workersAiEmbedder(proxy.env.AI), dispose: () => proxy.dispose() };
}
