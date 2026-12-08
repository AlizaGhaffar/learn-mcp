-- 0103 · Plans and billing for Stockroom Inventory (as in the sales assistant's step 20).
--
-- The same table design, in the `inventory` schema: a company's Inventory plan is separate
-- from its sales-assistant plan, and the Inventory webhook can only write these rows.
-- Payment happens on Stripe's own page; Neon is the source of truth for each company's plan,
-- and the company's Durable Object keeps a copy for the per-call check.
SET LOCAL search_path = inventory, public;

-- The three plans. Reference data, the same for everyone: no org_id, read-only to the app.
CREATE TABLE plans (
  id             text    PRIMARY KEY CHECK (id IN ('free', 'team', 'business')),
  name           text    NOT NULL,
  monthly_units  integer NOT NULL CHECK (monthly_units > 0),   -- usage units per calendar month (UTC)
  price_usd      integer NOT NULL CHECK (price_usd >= 0),      -- per month, whole dollars
  background_jobs boolean NOT NULL,                             -- purchase orders with approval (Workflows)
  rank           smallint NOT NULL UNIQUE                       -- free < team < business
);
INSERT INTO plans VALUES
  ('free',     'Free',      300,  0, false, 0),
  ('team',     'Team',     5000, 29, true,  1),
  ('business', 'Business', 25000, 99, true,  2);
GRANT SELECT ON plans TO stockroom_app;

-- Each company's plan. No row = free. Written only by the webhook (and tests).
CREATE TABLE company_billing (
  org_id              text        PRIMARY KEY,
  plan                text        NOT NULL DEFAULT 'free' REFERENCES plans (id),
  status              text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'canceled')),
  stripe_customer     text        CHECK (stripe_customer ~ '^cus_[A-Za-z0-9]{1,100}$'),
  stripe_subscription text        CHECK (stripe_subscription ~ '^sub_[A-Za-z0-9]{1,100}$'),
  -- Stripe's `created` time of the LAST event applied. An older event arriving late is ignored.
  last_event_at       timestamptz,
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- Every Checkout session the server created, for the company that asked for it.
-- The webhook finds the company HERE, by session id, never from Stripe metadata.
CREATE TABLE checkout_sessions (
  org_id       text        NOT NULL,
  session_id   text        PRIMARY KEY CHECK (session_id ~ '^cs_(test|live)_[A-Za-z0-9]{1,200}$'),
  plan         text        NOT NULL REFERENCES plans (id) CHECK (plan <> 'free'),
  created_by   text        NOT NULL,                     -- user id from the verified token
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

-- Each Stripe event processed once: a duplicate delivery finds its id here and changes nothing.
CREATE TABLE stripe_events (
  org_id       text        NOT NULL,
  event_id     text        PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9]{1,100}$'),
  type         text        NOT NULL CHECK (char_length(type) <= 80),
  event_at     timestamptz NOT NULL,                     -- Stripe's `created`
  outcome      text        NOT NULL CHECK (char_length(outcome) <= 200),
  processed_at timestamptz NOT NULL DEFAULT now()
);

-- Row-level security, forced, as in 0102.
ALTER TABLE company_billing ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_billing FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_billing TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON checkout_sessions TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE stripe_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stripe_events TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_billing TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON stripe_events TO stockroom_app;

-- No lookup table or SECURITY DEFINER function for the webhook (the rls test forbids them,
-- book lesson 19.10). The webhook gets a CANDIDATE company from a reference the server signed
-- when it created the Checkout session, then confirms it against the rows above, read under
-- row-level security for that company only (src/billing.ts).
