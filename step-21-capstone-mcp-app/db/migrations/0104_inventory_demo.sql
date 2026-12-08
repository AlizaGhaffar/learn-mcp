-- 0104 · Demo data for a company, run by the OWNER only (npm run db:seed -- <orgId> <profile>).
--
-- Two profiles, so the two sample companies have visibly different data for the cross-tenant
-- checks: 'paper' (a stationery distributor) and 'grocery' (a grocery wholesaler).
-- The function is in inventory_admin, which the app role can't use: only the owner seeds.
-- It is NOT security definer (the owner calls it as the owner).
SET LOCAL search_path = inventory, public;

CREATE FUNCTION inventory_admin.seed_demo(p_org text, p_profile text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  s1 bigint; s2 bigint; s3 bigint;
  p record;
  po bigint;
  n integer := 0;
BEGIN
  IF p_org IS NULL OR p_org !~ '^[A-Za-z0-9_.-]{1,64}$' THEN
    RAISE EXCEPTION 'bad company id';
  END IF;
  -- Row-level security is FORCED, so it applies to the owner too: act as this company only,
  -- for the rest of this transaction.
  PERFORM set_config('app.tenant_id', p_org, true);
  IF EXISTS (SELECT 1 FROM inventory.products WHERE org_id = p_org) THEN
    RAISE EXCEPTION 'company % already has products: nothing seeded', p_org;
  END IF;

  IF p_profile = 'paper' THEN
    INSERT INTO inventory.company_settings (org_id, currency, default_reorder_level, approval_limit) VALUES (p_org, 'PKR', 20, 50000);
    INSERT INTO inventory.suppliers (org_id, name, email, phone, lead_time_days, payment_terms, notes)
      VALUES (p_org, 'Karachi Paper Co.', 'orders@karachipaper.example', '+92 21 555 0101', 5, 'Net 30', 'Delivers Mon and Thu.')
      RETURNING supplier_id INTO s1;
    INSERT INTO inventory.suppliers (org_id, name, email, lead_time_days, payment_terms)
      VALUES (p_org, 'Lahore Ink & Toner', 'sales@lahoreink.example', 3, 'Net 15') RETURNING supplier_id INTO s2;
    INSERT INTO inventory.suppliers (org_id, name, email, lead_time_days, payment_terms)
      VALUES (p_org, 'Punjab Office Furniture', 'hello@punjaboffice.example', 14, '50% upfront') RETURNING supplier_id INTO s3;
    INSERT INTO inventory.products (org_id, sku, name, unit, unit_cost, reorder_level, reorder_qty, supplier_id) VALUES
      (p_org, 'PPR-A4-80',  'A4 copy paper 80gsm',      'ream',  950, 40, 100, s1),
      (p_org, 'PPR-A3-80',  'A3 copy paper 80gsm',      'ream', 1850, 10,  30, s1),
      (p_org, 'NTB-A5-200', 'A5 ruled notebook',        'each',  320, 50, 150, s1),
      (p_org, 'ENV-DL-500', 'DL envelopes, box of 500', 'box',  2400,  8,  20, s1),
      (p_org, 'TNR-HP-85A', 'HP 85A toner cartridge',   'each', 7800,  6,  12, s2),
      (p_org, 'INK-EP-664', 'Epson 664 ink bottle',     'each',  950, 20,  60, s2),
      (p_org, 'PEN-BL-50',  'Blue ballpoint pens, 50',  'box',   900, 15,  40, s2),
      (p_org, 'CHR-OFC-01', 'Office chair, mesh',       'each', 24500, 3,   5, s3);
  ELSIF p_profile = 'grocery' THEN
    INSERT INTO inventory.company_settings (org_id, currency, default_reorder_level, approval_limit) VALUES (p_org, 'PKR', 25, 100000);
    INSERT INTO inventory.suppliers (org_id, name, email, phone, lead_time_days, payment_terms)
      VALUES (p_org, 'Sindh Rice Mills', 'trade@sindhrice.example', '+92 22 555 0199', 4, 'Net 30') RETURNING supplier_id INTO s1;
    INSERT INTO inventory.suppliers (org_id, name, email, lead_time_days, payment_terms)
      VALUES (p_org, 'Clifton Cooking Oils', 'orders@cliftonoils.example', 2, 'Cash on delivery') RETURNING supplier_id INTO s2;
    INSERT INTO inventory.suppliers (org_id, name, email, lead_time_days, payment_terms)
      VALUES (p_org, 'Hyderabad Spices', 'sales@hydspice.example', 6, 'Net 15') RETURNING supplier_id INTO s3;
    INSERT INTO inventory.products (org_id, sku, name, unit, unit_cost, reorder_level, reorder_qty, supplier_id) VALUES
      (p_org, 'RICE-BAS-25', 'Basmati rice, 25 kg sack',  'each', 9500, 30, 80, s1),
      (p_org, 'RICE-SEL-10', 'Sella rice, 10 kg bag',     'each', 3400, 40, 100, s1),
      (p_org, 'OIL-CAN-16',  'Cooking oil, 16 L tin',     'each', 8200, 25, 60, s2),
      (p_org, 'GHEE-5',      'Banaspati ghee, 5 kg tin',  'each', 2900, 30, 80, s2),
      (p_org, 'SPC-RED-1',   'Red chilli powder, 1 kg',   'pack',  950, 50, 120, s3),
      (p_org, 'SPC-TUR-1',   'Turmeric powder, 1 kg',     'pack',  780, 40, 100, s3),
      (p_org, 'SPC-GAR-500', 'Garam masala, 500 g',       'pack',  650, 30, 80, s3);
  ELSE
    RAISE EXCEPTION 'unknown profile % (use paper or grocery)', p_profile;
  END IF;

  -- Opening stock: each product starts at 2x its reorder quantity, then some sales, so a
  -- few products sit at or below their reorder level (what "what's running low?" finds).
  FOR p IN SELECT product_id, reorder_level, reorder_qty, row_number() OVER (ORDER BY product_id) AS i
             FROM inventory.products WHERE org_id = p_org LOOP
    INSERT INTO inventory.stock_movements (org_id, product_id, kind, quantity, reason, created_by, created_at)
      VALUES (p_org, p.product_id, 'count', p.reorder_qty * 2, 'Opening stock count', 'seed', now() - interval '45 days');
    INSERT INTO inventory.stock_movements (org_id, product_id, kind, quantity, reason, created_by, created_at)
      VALUES (p_org, p.product_id, 'sale',
              -(CASE WHEN p.i % 3 = 0 THEN p.reorder_qty * 2 - greatest(p.reorder_level - 2, 0)   -- below reorder level
                     ELSE p.reorder_qty END),
              'Sales last month', 'seed', now() - interval '10 days');
    n := n + 1;
  END LOOP;

  -- One purchase order already sent to the first supplier and waiting for delivery.
  INSERT INTO inventory.purchase_orders (org_id, supplier_id, status, total, created_by, created_at, approved_by, approved_at, sent_at)
    SELECT p_org, s1, 'sent', sum(reorder_qty * unit_cost), 'seed', now() - interval '3 days', 'seed', now() - interval '3 days', now() - interval '3 days'
      FROM (SELECT reorder_qty, unit_cost FROM inventory.products WHERE org_id = p_org AND supplier_id = s1 ORDER BY product_id LIMIT 2) x
    RETURNING po_id INTO po;
  INSERT INTO inventory.purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost)
    SELECT p_org, po, product_id, reorder_qty, unit_cost FROM inventory.products WHERE org_id = p_org AND supplier_id = s1 ORDER BY product_id LIMIT 2;
  INSERT INTO inventory.po_activity (org_id, po_id, kind, detail, actor, created_at) VALUES
    (p_org, po, 'created', '', 'seed', now() - interval '3 days'),
    (p_org, po, 'approved', '', 'seed', now() - interval '3 days'),
    (p_org, po, 'sent', '', 'seed', now() - interval '3 days');

  RETURN n;
END
$$;
REVOKE ALL ON FUNCTION inventory_admin.seed_demo(text, text) FROM PUBLIC;
