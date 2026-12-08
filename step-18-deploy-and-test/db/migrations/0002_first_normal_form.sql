-- 0002 · FIRST NORMAL FORM (1NF)
--
-- Rule: every cell holds ONE value, and there are no repeating groups.
-- Broken by: products / categories / unit_prices / quantities, where a cell
-- can be a list ("Basmati Rice 5kg, Cooking Oil 5L").
-- Fix: one row per product per order, with each value in its own typed column.
-- Key: (org_id, order_ref, product_name) — an order lists each product once.

CREATE TABLE staging.sales_1nf (
  org_id         text          NOT NULL,
  order_ref      text          NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,
  category       text          NOT NULL,
  unit_price     numeric(10,2) NOT NULL,
  quantity       integer       NOT NULL,
  PRIMARY KEY (org_id, order_ref, product_name)
);

-- unnest(a, b, c, d) walks the four lists side by side, so the 2nd product
-- gets the 2nd category, the 2nd price and the 2nd quantity.
INSERT INTO staging.sales_1nf
SELECT f.org_id, f.order_ref, f.order_date, f.customer_name, f.customer_email, f.customer_city,
       trim(item.product), trim(item.category), trim(item.price)::numeric(10,2), trim(item.qty)::integer
FROM staging.flat_sales f,
     unnest(string_to_array(f.products,    ','),
            string_to_array(f.categories,  ','),
            string_to_array(f.unit_prices, ','),
            string_to_array(f.quantities,  ',')) AS item(product, category, price, qty);
