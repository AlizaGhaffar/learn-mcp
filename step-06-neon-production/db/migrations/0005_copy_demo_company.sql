-- 0005 · A function that copies the demo company's data into a real company,
-- so a signed-in user sees sales when they try the tools (npm run seed).
--
-- It copies by NATURAL keys (category name, customer email, product name,
-- order ref), so the new company gets its own ids, and it is safe to run twice.

CREATE FUNCTION staging.copy_demo_company(target_org text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF target_org IS NULL OR length(trim(target_org)) = 0 OR target_org = 'demo-company' THEN
    RAISE EXCEPTION 'copy_demo_company needs a real company id';
  END IF;

  INSERT INTO staging.flat_sales
  SELECT line_no + (SELECT coalesce(max(line_no), 0) FROM staging.flat_sales),
         target_org, order_ref, order_date, customer_name, customer_email, customer_city,
         products, categories, unit_prices, quantities
  FROM staging.flat_sales
  WHERE org_id = 'demo-company'
    AND NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = target_org);

  INSERT INTO categories (org_id, name)
  SELECT target_org, name FROM categories WHERE org_id = 'demo-company'
  ON CONFLICT (org_id, name) DO NOTHING;

  INSERT INTO customers (org_id, name, email, city)
  SELECT target_org, name, email, city FROM customers WHERE org_id = 'demo-company'
  ON CONFLICT (org_id, email) DO NOTHING;

  INSERT INTO products (org_id, name, category_id, list_price)
  SELECT target_org, p.name, tc.category_id, p.list_price
  FROM products p
  JOIN categories dc ON dc.org_id = p.org_id AND dc.category_id = p.category_id
  JOIN categories tc ON tc.org_id = target_org AND tc.name = dc.name
  WHERE p.org_id = 'demo-company'
  ON CONFLICT (org_id, name) DO NOTHING;

  INSERT INTO orders (org_id, order_ref, customer_id, order_date)
  SELECT target_org, o.order_ref, tcu.customer_id, o.order_date
  FROM orders o
  JOIN customers dcu ON dcu.org_id = o.org_id AND dcu.customer_id = o.customer_id
  JOIN customers tcu ON tcu.org_id = target_org AND tcu.email = dcu.email
  WHERE o.org_id = 'demo-company'
  ON CONFLICT (org_id, order_ref) DO NOTHING;

  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT target_org, tor.order_id, tp.product_id, i.quantity, i.unit_price
  FROM order_items i
  JOIN orders   dor ON dor.org_id = i.org_id AND dor.order_id = i.order_id
  JOIN orders   tor ON tor.org_id = target_org AND tor.order_ref = dor.order_ref
  JOIN products dp  ON dp.org_id = i.org_id AND dp.product_id = i.product_id
  JOIN products tp  ON tp.org_id = target_org AND tp.name = dp.name
  WHERE i.org_id = 'demo-company'
  ON CONFLICT (org_id, order_id, product_id) DO NOTHING;
END;
$$;
