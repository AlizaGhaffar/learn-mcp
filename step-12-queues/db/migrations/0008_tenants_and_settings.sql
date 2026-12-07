-- 0008 · Which isolation tier each company is on, and each company's settings.
--
-- Runs on EVERY tenant database (shared and dedicated), like all migrations:
-- `npm run db:migrate-all` loops over them.

-- The tenant router reads this to decide which database a company's queries go to.
-- Only the OWNER writes it (npm run tenant:set-tier); the app may only read its own row.
-- No row = tier 'shared'.
CREATE TABLE tenants (
  org_id     text PRIMARY KEY,
  tier       text NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  -- The Hyperdrive binding that reaches this company's database. Must match the tier,
  -- and the Worker also checks it against a fixed allow-list.
  db_binding text NOT NULL CHECK (
    (tier = 'shared' AND db_binding = 'HYPERDRIVE') OR
    (tier = 'enterprise' AND db_binding = 'HYPERDRIVE_ENTERPRISE')
  ),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Per-company settings (book lesson 19.11): rules as DATA, not per-company code.
CREATE TABLE company_settings (
  org_id            text PRIMARY KEY,
  currency          text          NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR')),
  fiscal_year_start smallint      NOT NULL DEFAULT 7 CHECK (fiscal_year_start BETWEEN 1 AND 12),  -- July, as in Pakistan
  sales_threshold   numeric(14,2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at        timestamptz   NOT NULL DEFAULT now(),
  updated_by        text
);

-- Row-level security, forced, exactly as in 0007.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true));

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The app may READ its own tier but never change it.
GRANT SELECT ON tenants TO stockroom_app;
-- Settings: read, create and change its own row (no DELETE, no TRUNCATE).
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
