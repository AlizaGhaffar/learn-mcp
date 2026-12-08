-- 0007 · ROW-LEVEL SECURITY on every business table (book lessons 19.8, 19.9).
--
-- The tool code already filters WHERE org_id = $1. RLS is the SECOND guard:
-- Postgres itself hides every row whose org_id isn't the company set for the
-- current transaction, so one forgotten WHERE can't leak another company's data.
--
-- * ENABLE turns RLS on; FORCE applies it even to the table's owner, so no role
--   we connect as can skip it by accident (only BYPASSRLS roles skip it).
-- * USING decides which rows a query may SEE (and update or delete);
--   WITH CHECK decides which rows it may WRITE.
-- * current_setting('app.tenant_id', true) is NULL when no company is set, and
--   org_id = NULL is never true → no company set means NO rows (fails closed).
-- * The company is set per transaction by forTenant() with
--   set_config('app.tenant_id', $1, true) — "true" = local to the transaction,
--   so a pooled connection never carries one call's company into the next.

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['categories', 'customers', 'products', 'orders', 'order_items', 'staging.flat_sales'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s TO stockroom_app
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END
$$;
