-- 0012 · Bulk order imports (step 12).
--
-- bulk_import_orders records ONE row in `imports` and puts the CSV rows on a queue in
-- batches. The queue consumer writes ONE row in `import_rows` per CSV row: the order it
-- created, or why the row failed. Progress is COUNTED from import_rows, never kept in a
-- counter, so a batch that is delivered twice can't count its rows twice.
-- Runs on every tenant database.

CREATE TABLE imports (
  org_id         text        NOT NULL,
  import_id      uuid        NOT NULL,
  started_by     text        NOT NULL,              -- the user id from the verified token
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  -- queued: on the queue · refused: stopped (the starter lost the right to import) ·
  -- failed: the batches could not even be queued.
  status         text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'refused', 'failed')),
  stop_reason    text        CHECK (char_length(stop_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE import_rows (
  org_id     text    NOT NULL,
  import_id  uuid    NOT NULL,
  row_no     integer NOT NULL CHECK (row_no >= 1),  -- 1 = the first data row under the header
  ok         boolean NOT NULL,
  order_ref  text,                                   -- set when ok
  error      text    CHECK (char_length(error) <= 300),  -- set when not ok
  -- The idempotency key: one result per (company, import, row), whatever retries happen.
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE,
  CHECK ((ok AND order_ref IS NOT NULL AND error IS NULL) OR (NOT ok AND order_ref IS NULL AND error IS NOT NULL))
);

-- Row-level security, forced, exactly as in 0007, 0008 and 0011.
ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON import_rows TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The app may start imports, change their status and record row results. No DELETE.
GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT ON import_rows TO stockroom_app;
