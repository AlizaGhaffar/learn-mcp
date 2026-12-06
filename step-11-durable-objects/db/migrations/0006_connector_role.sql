-- 0006 · The CONNECTOR role: the only role the Worker uses (via Hyperdrive).
--
-- Two roles, two jobs:
-- * the OWNER (neondb_owner) runs these migrations and owns the tables;
-- * the CONNECTOR (stockroom_app) reads and writes business rows, nothing more.
--
-- Created here with SQL on purpose: Neon gives roles made in its Console the
-- neon_superuser privileges, which include BYPASSRLS. A role created with SQL
-- has none of that. It is created WITHOUT a password, so no secret is ever in
-- git: I set the password myself on each branch in Neon's SQL Editor with
--   ALTER ROLE stockroom_app WITH PASSWORD '<my own long random password>';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

-- No CREATE on any schema: it can't add, change or drop tables.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public  TO stockroom_app;
GRANT USAGE ON SCHEMA staging TO stockroom_app;

-- Business rows: read and write, but NO TRUNCATE (row-level security does not
-- apply to TRUNCATE, so neither role may use it on these tables).
GRANT SELECT, INSERT, UPDATE, DELETE ON categories, customers, products, orders, order_items TO stockroom_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO stockroom_app;   -- for new order ids

-- The old flat sheet is read-only for the app (compare_designs). The 1NF/2NF
-- working tables are not the app's business at all.
GRANT SELECT ON staging.flat_sales TO stockroom_app;

-- The migration log and the demo-copy function belong to the owner only.
REVOKE ALL ON schema_migrations FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION staging.copy_demo_company(text) FROM PUBLIC;
