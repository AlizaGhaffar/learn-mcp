-- 0010 · HNSW indexes for nearest-neighbour search on large tables.
--
-- At today's size (a few dozen passages per company) Postgres reads every row
-- anyway and EXPLAIN shows a sequential scan: that is exact and fast. HNSW starts
-- to matter at tens of thousands of vectors: it finds APPROXIMATE nearest
-- neighbours without comparing against every row. vector_cosine_ops matches the
-- <=> operator the search uses. (NOTES.md has the EXPLAIN output and cost estimate.)

CREATE INDEX policy_passages_embedding_hnsw ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_hnsw ON products USING hnsw (description_embedding vector_cosine_ops);
