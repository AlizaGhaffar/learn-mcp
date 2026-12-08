-- 0102 · Products, suppliers, stock movements and purchase orders, in third normal form.
--
-- * Every row carries org_id, and every foreign key includes it: a product can only point at
--   a supplier of the SAME company, even if a bug passed another company's supplier id.
-- * Stock on hand is NOT stored: it is the sum of stock_movements, an append-only ledger
--   (the app can insert movements, never update or delete them), so it can't drift.
-- * Row-level security is forced on every table, for the connector role.
SET LOCAL search_path = inventory, public;

-- Per-company settings: one row per company (no row = the defaults below).
CREATE TABLE company_settings (
  org_id                text          PRIMARY KEY,
  currency              text          NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'AED', 'GBP', 'EUR')),
  default_reorder_level integer       NOT NULL DEFAULT 10 CHECK (default_reorder_level BETWEEN 0 AND 100000),
  -- A purchase order whose total is AT OR BELOW this is approved without a manager.
  approval_limit        numeric(14,2) NOT NULL DEFAULT 50000 CHECK (approval_limit >= 0),
  updated_at            timestamptz   NOT NULL DEFAULT now()
);

CREATE TABLE suppliers (
  org_id         text        NOT NULL,
  supplier_id    bigint      GENERATED ALWAYS AS IDENTITY,
  name           text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  email          text        CHECK (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' AND char_length(email) <= 200),
  phone          text        CHECK (char_length(phone) <= 40),
  lead_time_days integer     NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 365),
  payment_terms  text        NOT NULL DEFAULT 'Net 30' CHECK (char_length(payment_terms) <= 80),
  notes          text        CHECK (char_length(notes) <= 1000),   -- supplier-written text: untrusted
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (supplier_id),
  UNIQUE (org_id, supplier_id)
);
CREATE UNIQUE INDEX suppliers_name_per_company ON suppliers (org_id, lower(name));

CREATE TABLE products (
  org_id        text          NOT NULL,
  product_id    bigint        GENERATED ALWAYS AS IDENTITY,
  sku           text          NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{1,31}$'),
  name          text          NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  unit          text          NOT NULL DEFAULT 'each' CHECK (unit IN ('each', 'box', 'pack', 'ream', 'carton', 'kg', 'litre')),
  unit_cost     numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  reorder_level integer       NOT NULL CHECK (reorder_level BETWEEN 0 AND 100000),   -- reorder when on hand <= this
  reorder_qty   integer       NOT NULL CHECK (reorder_qty BETWEEN 1 AND 100000),     -- the usual order size
  supplier_id   bigint,
  active        boolean       NOT NULL DEFAULT true,
  created_at    timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id),
  UNIQUE (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE purchase_orders (
  org_id       text          NOT NULL,
  po_id        bigint        GENERATED ALWAYS AS IDENTITY,
  supplier_id  bigint        NOT NULL,
  status       text          NOT NULL DEFAULT 'pending_approval'
                 CHECK (status IN ('pending_approval', 'approved', 'sent', 'received', 'cancelled')),
  total        numeric(14,2) NOT NULL CHECK (total >= 0),       -- sum of its lines, fixed when created
  notes        text          CHECK (char_length(notes) <= 1000), -- typed by staff: untrusted
  created_by   text          NOT NULL,                           -- user id from the verified token
  created_at   timestamptz   NOT NULL DEFAULT now(),
  approved_by  text,
  approved_at  timestamptz,
  sent_at      timestamptz,
  received_at  timestamptz,
  cancelled_at timestamptz,
  workflow_id  text          CHECK (char_length(workflow_id) <= 100),
  PRIMARY KEY (po_id),
  UNIQUE (org_id, po_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);
CREATE INDEX purchase_orders_by_status ON purchase_orders (org_id, status, created_at DESC);

CREATE TABLE purchase_order_lines (
  org_id       text          NOT NULL,
  po_id        bigint        NOT NULL,
  product_id   bigint        NOT NULL,
  quantity     integer       NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  unit_cost    numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  received_qty integer       CHECK (received_qty BETWEEN 0 AND 100000),
  PRIMARY KEY (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE TABLE stock_movements (
  org_id      text        NOT NULL,
  movement_id bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id  bigint      NOT NULL,
  kind        text        NOT NULL CHECK (kind IN ('receive', 'sale', 'adjust', 'count')),
  quantity    integer     NOT NULL CHECK (quantity <> 0 AND quantity BETWEEN -100000 AND 100000),
  reason      text        CHECK (char_length(reason) <= 200),
  po_id       bigint,                                   -- set when a delivery is received
  created_by  text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'receive' OR quantity > 0),
  CHECK (kind <> 'sale' OR quantity < 0),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id)
);
CREATE INDEX stock_movements_by_product ON stock_movements (org_id, product_id);
-- A delivery is received ONCE per PO and product: a retried confirm_delivery adds nothing.
CREATE UNIQUE INDEX stock_movements_one_receipt ON stock_movements (org_id, po_id, product_id) WHERE po_id IS NOT NULL;

-- What happened to each purchase order (the purchase-order card shows it).
CREATE TABLE po_activity (
  org_id      text        NOT NULL,
  activity_id bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  po_id       bigint      NOT NULL,
  kind        text        NOT NULL CHECK (kind IN ('created', 'approved', 'auto_approved', 'sent', 'reminder', 'received', 'cancelled', 'stopped')),
  detail      text        NOT NULL DEFAULT '' CHECK (char_length(detail) <= 300),
  actor       text        NOT NULL,                     -- a user id, or 'workflow'
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id)
);
-- A Workflow step that is retried writes the same line again: the second is ignored.
CREATE UNIQUE INDEX po_activity_once ON po_activity (org_id, po_id, kind, detail);

-- Row-level security, FORCED (it applies to the table owner too), for the connector role.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_settings', 'suppliers', 'products', 'purchase_orders', 'purchase_order_lines', 'stock_movements', 'po_activity']
  LOOP
    EXECUTE format('ALTER TABLE inventory.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE inventory.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON inventory.%I TO stockroom_app
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END
$$;

-- Least privilege. No DELETE anywhere (a cancelled order keeps its row), no TRUNCATE
-- (row-level security doesn't apply to it), and the ledgers are insert-only.
GRANT SELECT, INSERT, UPDATE ON company_settings, suppliers, products, purchase_orders, purchase_order_lines TO stockroom_app;
GRANT SELECT, INSERT ON stock_movements, po_activity TO stockroom_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA inventory TO stockroom_app;
