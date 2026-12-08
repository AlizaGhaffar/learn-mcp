-- 0009 · Search by MEANING with pgvector, in the same database, under the same RLS.
--
-- A policy document (discounts, returns, credit terms) is split into one PASSAGE
-- per numbered rule. Each passage stores its EMBEDDING: 1,024 numbers from the
-- bge-m3 model (Workers AI). Texts with similar meaning get vectors that point in
-- a similar direction; pgvector's <=> is the cosine DISTANCE between two vectors
-- (0 = same direction), so 1 - distance is the similarity we compare to a threshold.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE policy_documents (
  org_id      text        NOT NULL,
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9-]{1,40}$'),   -- e.g. 'discounts'
  title       text        NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120),
  version     integer     NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE policy_passages (
  org_id      text         NOT NULL,
  document_id text         NOT NULL,
  line        integer      NOT NULL CHECK (line > 0),          -- the rule number, for citations
  content     text         NOT NULL CHECK (length(content) BETWEEN 1 AND 1000),
  embedding   vector(1024) NOT NULL,                           -- must match the model: bge-m3 = 1,024
  PRIMARY KEY (org_id, document_id, line),                     -- the company in every key
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products get a description and its embedding, for "find a product by meaning".
ALTER TABLE products ADD COLUMN description text CHECK (description IS NULL OR length(description) <= 500);
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

-- Row-level security, forced, exactly as in 0007.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The app reads policies, and an admin's add_policy_document replaces one (no TRUNCATE).
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;
