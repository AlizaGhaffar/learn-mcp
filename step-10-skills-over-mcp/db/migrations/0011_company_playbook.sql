-- 0011 · The company playbook: what makes ONE company's way of working different.
--
-- The per-company skill `company-playbook` (step 10) is built from this row. It is
-- DATA, not code: three short texts an admin writes, which the skill shows to the
-- model as quoted data (never as instructions). Runs on every tenant database.
CREATE TABLE company_playbook (
  org_id         text PRIMARY KEY,
  -- Hard length limits in the database too, not only in the tool's schema.
  sales_targets  text NOT NULL DEFAULT '' CHECK (char_length(sales_targets) <= 600),
  product_terms  text NOT NULL DEFAULT '' CHECK (char_length(product_terms) <= 800),
  sign_off_steps text NOT NULL DEFAULT '' CHECK (char_length(sign_off_steps) <= 800),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     text
);

-- Row-level security, forced, exactly as in 0007 and 0008.
ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbook TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read, create and change its own row (no DELETE, no TRUNCATE).
GRANT SELECT, INSERT, UPDATE ON company_playbook TO stockroom_app;
