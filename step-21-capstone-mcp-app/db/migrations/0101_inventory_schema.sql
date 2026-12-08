-- 0101 · Stockroom Inventory gets its OWN Postgres schema, `inventory`.
--
-- Why a schema and not a new Neon branch: the free plan's 10 branches and 10 Hyperdrive
-- configs are all used by steps 1 to 20 (see NOTES.md). A schema keeps the new product's
-- tables apart from the sales assistant's: the app sets `search_path = inventory` in every
-- transaction (src/db.ts), so an inventory query can't even name a sales table.
--
-- Migrations run as the OWNER (neondb_owner). The Worker logs in as the CONNECTOR role.

-- The connector role. On Neon it already exists (sales assistant, migration 0006 there, with a
-- password I set by hand); a fresh test database creates it here. Created with SQL, so it has
-- no BYPASSRLS, and without a password, so no secret is ever in git.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

CREATE SCHEMA inventory;
-- Owner-only: the demo seed function (0104). The app gets no USAGE on it.
CREATE SCHEMA inventory_admin;

-- The app may USE the inventory schema, never create, change or drop anything in it.
REVOKE ALL ON SCHEMA inventory FROM PUBLIC;
REVOKE ALL ON SCHEMA inventory_admin FROM PUBLIC;
GRANT USAGE ON SCHEMA inventory TO stockroom_app;

-- The migration log belongs to the owner only.
REVOKE ALL ON schema_migrations FROM PUBLIC;
