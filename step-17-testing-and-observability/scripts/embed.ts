/**
 * npm run embed -- <orgId> <standard|strict> [database]
 *
 * Loads a policy set (data/policies/<set>) into one company, one passage per
 * rule, embedded with the REAL model (bge-m3 via Workers AI, through my Wrangler
 * login), and embeds the company's product descriptions (data/catalog.json).
 * Writes as the OWNER (DATABASE_URL pasted into this terminal only, never printed),
 * into the company's own database: neondb (shared tier) or enterprise.
 */
import pg from "pg";
import { replaceDocument, embedProductDescriptions } from "../src/policies.ts";
import { POLICY_SETS, type PolicySet, loadCatalog, loadPolicyDocuments, realEmbedderFromNode } from "./policy-data.ts";

const [orgId, set, database = "neondb"] = process.argv.slice(2);
if (!orgId || !POLICY_SETS.includes(set as PolicySet) || !["neondb", "enterprise"].includes(database)) {
  console.error("Usage: npm run embed -- <company id> <standard|strict> [neondb|enterprise]");
  process.exit(1);
}
const ownerUrl = process.env.DATABASE_URL?.trim();
if (!ownerUrl) {
  console.error("Paste the OWNER connection string first (DATABASE_URL is empty). Nothing was changed.");
  process.exit(1);
}
const url = new URL(ownerUrl);
url.pathname = `/${database}`;
console.log(`Database: ${url.hostname}/${database}, company ${orgId}, policy set ${set}`);

const { embed, dispose } = await realEmbedderFromNode();
const client = new pg.Client({ connectionString: url.toString() });
await client.connect();
const db = { query: <T>(text: string, params?: unknown[]) => client.query(text, params) as unknown as Promise<{ rows: T[] }> };
try {
  await client.query("BEGIN");
  for (const doc of loadPolicyDocuments(set as PolicySet)) {
    const saved = await replaceDocument(db, orgId, doc, embed);
    console.log(`  ${saved.document_id}: ${saved.rules} rules (version ${saved.version})`);
  }
  const products = await embedProductDescriptions(db, orgId, loadCatalog(), embed);
  console.log(`  products: ${products} descriptions embedded`);
  await client.query("COMMIT");
  console.log("Done.");
} catch (err) {
  await client.query("ROLLBACK");
  throw err;
} finally {
  await client.end();
  await dispose();
}
