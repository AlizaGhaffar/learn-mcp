# Step 08: Search by Meaning with pgvector — Notes

**Live MCP URL:** https://learn-mcp-step-08.alizaghaffar.workers.dev/mcp

**Defence video (milestone 2, steps 05–08):** [defence.mp4](defence.mp4) (recorded 8 Dec 2026)

## What I built

The step 07 multi-tenant server, now able to answer questions from each company's own **policy documents**, citing the rule or saying honestly that the policies don't cover it.

| Piece | File |
| --- | --- |
| Migration **0009**: `vector` extension; `policy_documents` and `policy_passages` (`org_id, document_id, line, content, embedding vector(1024)`, company in every key); `products.description` and `description_embedding`; **forced RLS** with `USING` and `WITH CHECK` | `db/migrations/0009_policies_pgvector.sql` |
| Migration **0010**: HNSW indexes (`vector_cosine_ops`) | `db/migrations/0010_vector_indexes.sql` |
| `embed()`: bge-m3 on Workers AI (`AI` binding). It **fails loudly** unless every vector has exactly 1,024 numbers. Plus a **deterministic test embedder** (no network) | `src/embed.ts` |
| Policies for two companies: `standard` (15% discount limit) and `strict` (10%), with discounts, returns and credit terms as numbered rules | `data/policies/` |
| Search, cite-or-abstain, replace a document, hybrid product search | `src/policies.ts` |
| Tools: `search_sales_policy`, `find_products` (read-only), `add_policy_document` (admin, replaces in one transaction) | `src/server.ts` |
| `npm run embed -- <orgId> <standard\|strict> [neondb\|enterprise]`: real model, into the company's own database | `scripts/embed.ts` |
| `evals/retrieval.json` (12 questions) and `npm run eval:retrieval` (real model) / `-- --ci` (test embedder, fails below `evals/baseline.json`) | `evals/`, `scripts/eval-retrieval.ts` |
| CI: tests and the retrieval eval on every push to this step | `.github/workflows/step-08-retrieval.yml` |

## In plain words

- **Passage:** one rule of a policy, stored as one row with its document and rule number, so an answer can **cite** "Discount policy, rule 3".
- **Embedding:** 1,024 numbers the model makes from a text. Texts that *mean* similar things get numbers that point in a similar direction, even with different words ("first-time customer" ≈ "brand new buyer").
- **Cosine distance** (`<=>`): how far apart two of those directions are. **Similarity** = 1 − distance; higher means closer in meaning.
- **Threshold and abstain:** if even the best passage is below the threshold, the tool returns no passages, `abstained: true`, and tells the model to say the policies don't cover the question instead of guessing.
- **Same model for questions and passages:** an embedding only means something next to embeddings from the same model, so both go through bge-m3.

## Measured retrieval and the threshold (evals/retrieval.json)

12 questions in users' own words: per company, 5 the policies answer (expected `document:line` must be in the top 3) and 1 off-topic (must abstain). The same question ("12% off without asking anyone?") is asked of both companies, and expects each company's own rule.

| Embedder | Threshold | Found in top 3 | Correct abstentions |
| --- | --- | --- | --- |
| bge-m3 (real) | 0.55 (first guess) | 9/10 | 2/2 |
| bge-m3 (real) | **0.50 (chosen)** | **10/10** | **2/2** |
| test embedder (CI baseline) | 0.30 | 9/10 | 2/2 |

- **Why 0.50:** with the real model, the off-topic questions scored at most **0.438** and every answerable question's best passage scored at least **0.573**. At 0.55 the right rule for "opened a tin of ghee" (strict returns, rule 2) was cut from the citations. 0.50 sits in the gap.
- **Honest caveat:** 12 questions is a small set, and the margin to off-topic is 0.062. More real questions from the client should be added before trusting it widely.
- **CI** runs the eval with the test embedder and **fails** if found-in-top-3 or abstentions drop below `evals/baseline.json`.

## Words vs meaning for product codes (hybrid search)

| Query | By words (product name) | By meaning (description) |
| --- | --- | --- |
| `800g` | Iodized Salt 800g | Iodized Salt 800g, 0.675 |
| `5L` | Cooking Oil 5L | Cooking Oil 5L, 0.564 |
| `1g` | Saffron 1g | Saffron 1g, **0.475** (below 0.50; Desi Ghee 1kg 0.464 right behind) |

Meaning alone would have **missed `1g`** (below the threshold, almost tied), while a word match found all three exactly. So `find_products` is **hybrid**: exact name matches first, then matches by meaning above the threshold. That's the case the step describes for adding hybrid search: the measurements showed it helps.

## Tenant isolation

- Passages and product embeddings live in the company's **own database** (the step 07 router: shared, or the enterprise database), under **forced RLS**, and every search runs in `forTenant()` and also says `WHERE org_id = $1`. The company never comes from tool input.
- Tests (`test-db/policies.test.ts`, as the connector role): company A's search never returns a company B passage and vice versa, across 5 questions each; with the `WHERE` clause removed, RLS still returns only A's passages; A can't write a document for B.
- The same question asked by the two companies returns **each company's own rule** (15% vs 10%).

## Indexes and cost

- **EXPLAIN** at this size (13 passages for a company): Postgres uses the primary-key index to fetch **that company's** rows and sorts them by distance. That is exact and fast; the HNSW index isn't used, and doesn't need to be.
- **When HNSW matters:** from tens of thousands of passages per company, comparing against every row gets slow. HNSW finds approximate nearest neighbours instead. With a per-company filter, check with `EXPLAIN` that the index is used together with the `org_id` filter (pgvector's iterative index scans), and re-run the question set, because approximate search can change results.
- **Storage:** a `vector(1024)` of 4-byte floats is about **4 KB per passage**, plus the text and roughly as much again for the HNSW index: about **8–9 MB per thousand passages**.
- **Workers AI:** one embedding per passage when a document is added, and one per question. A thousand short rules is a small one-off job (check Cloudflare's Workers AI pricing page for the current bge-m3 rate and the free daily allocation).

## How to run

```powershell
cd step-08-semantic-search-pgvector
npm install
npm test                          # 125 tests (no network): worker 40 + db 85
npm run eval:retrieval -- --ci    # question set with the test embedder; fails if it drops
npm run eval:retrieval            # question set with the real model (uses my Wrangler login)
```

## Verified (1 Dec 2026)

- `tsc` passes; `npm test` **125/125**, including 15 search tests (splitting, determinism, loud failure on bad vectors, cite, abstain, the same question giving each company's own rule, isolation both ways, RLS with no WHERE, WITH CHECK, replace-in-one-transaction, all-or-nothing on a model error, hybrid products) and all step 07 tests.
- Real-model eval: **10/10 found, 2/2 abstained** at threshold 0.50.

## Deployed and tested (2 Dec 2026)

- Own D1 `learn-mcp-step-08-auth` and KV `SETTINGS-step-08`; Hyperdrives `learn-mcp-step-08` (neondb) and `learn-mcp-step-08-enterprise` (enterprise), both `stockroom_app` with caching off; the `AI` binding; my own `BETTER_AUTH_SECRET`; deployed.
- **Live check, new company, real bge-m3:** 15 tools; with no policies the search **abstained**; `add_policy_document` saved 3 rules (version 1); "a brand new buyer, 20% off their first order?" → rule 2 at similarity **0.765**; "who won the cricket match?" → abstained (0.354 < 0.50); saving again made version 2 and replaced the rules.
- **Two real accounts**, seeded by my one command (`db:seed`, `tenant:set-tier`, `npm run embed`): *manahilnaz's company* on the **shared** database with the **standard** policies (15% limit), and *Arisha's company* on the **enterprise** tier, in its **own** database, with the **strict** policies (10% limit).
  - `claude.png`: standard company asks "How much discount can I give a customer without asking anyone?" → **15%**, "Discount policy, rule 1", plus rule 3 (first order 10%) and rule 2 (15–25% needs the sales manager); then "What time does the Lahore warehouse open on Sundays?" → "the policies don't cover this, so I won't guess".
  - `claude-2.png`: strict company, the **same question** → **10%**, "rule 1", rule 3 (first order **no** discount), rule 2 (above 10% needs the regional director).
  - `claude-3.png`: the abstention again, and "I need something for frying" → **Cooking Oil 5L, PKR 3,300**, found by the meaning of its description.
  - The same question gave **each company its own rule**, and neither answer mentions the other company's numbers.
- **ChatGPT** (`@Stockroom 08 Search`):
  - `chatgpt.png`: "How much discount can I give a customer without asking anyone" → **15%**, with citations to Discount policy rules 1, 2 and 3 (the standard company). The second question in that picture was **not** a real abstention test: I had pasted a line of my own guide into the prompt, so ChatGPT answered about that text without calling the tool. The abstention is shown properly in Claude (`claude.png`, `claude-3.png`).
  - `chatgpt-2.png`: "I need something for frying … using @Stockroom 08 Search" → **Cooking Oil 5L, PKR 3,300** (found by the meaning of its description), then Desi Ghee 1kg. The product photos are added by ChatGPT, not sent by our server.

## Defence pointers

- One tool end to end: `search_sales_policy` → embed the question (bge-m3) → `forTenant` → nearest 3 passages of **this** company (`<=>`) → cite or abstain.
- Tenant isolation: passages under forced RLS in the company's own database; the isolation test.
- How I chose the threshold (0.438 vs 0.573), and why hybrid for product codes.
- Milestone 2 overall: 3NF (05), RLS + Hyperdrive (06), tenant router (07), cited search (08).

## What I would do differently next time

_To fill in._

## Retired from the live server (7 Dec 2026)

To stay inside the Cloudflare free plan (at most 10 Hyperdrive configs), this step's two Hyperdrive configs were deleted after it was tagged, screenshotted and tested in Claude and ChatGPT. The Worker and sign-in still answer at the live URL, but tools that read the database now fail. The Neon branch and its data are kept: running `npm run db:setup-connector` again in this folder recreates the configs (then put the new ids in `wrangler.jsonc` and redeploy).

## Reflection

**Learned:** Semantic search looks for meaning, not words. And "I don't know" is also a correct answer.
**Hard:** Choosing the threshold was hard, that is, deciding when to say "I don't know". I made a set of questions and chose the threshold by testing on it.
**Next on my own:** I will read the pgvector README.
