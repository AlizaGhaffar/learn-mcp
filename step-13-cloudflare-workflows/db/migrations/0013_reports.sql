-- 0013 · Year-end sales reports (step 13).
--
-- start_sales_report records ONE row here and starts a Cloudflare Workflow run whose id
-- is report_id. The Workflow's steps move the row along:
--   running → awaiting_approval (report saved) → published | refused | expired
-- Every update is written so that running it twice changes nothing (a retried step).
-- Runs on every tenant database.

CREATE TABLE reports (
  org_id       text        NOT NULL,
  report_id    text        NOT NULL CHECK (report_id ~ '^rpt-[A-Za-z0-9_-]{1,64}-[0-9a-f-]{36}$'),
  year         integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  started_by   text        NOT NULL,                       -- user id from the verified token
  status       text        NOT NULL DEFAULT 'running'
               CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  stage        text        NOT NULL DEFAULT 'queued' CHECK (char_length(stage) <= 80),
  summary      jsonb,                                       -- the finished report (small: totals and top 5s)
  approved_by  text,
  stop_reason  text        CHECK (char_length(stop_reason) <= 300),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  PRIMARY KEY (org_id, report_id),
  -- A published report always says who approved it.
  CHECK (status <> 'published' OR (approved_by IS NOT NULL AND published_at IS NOT NULL AND summary IS NOT NULL))
);

-- Row-level security, forced, exactly as in 0007, 0011 and 0012.
ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reports TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Start reports and move them along. No DELETE.
GRANT SELECT, INSERT, UPDATE ON reports TO stockroom_app;
