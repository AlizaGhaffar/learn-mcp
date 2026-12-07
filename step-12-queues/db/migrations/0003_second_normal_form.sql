-- 0003 · SECOND NORMAL FORM (2NF)
--
-- Rule: with a composite key, every non-key column depends on the WHOLE key,
-- not on part of it.
-- Key of sales_1nf: (org_id, order_ref, product_name). Broken by:
-- * order_date, customer_name, customer_email, customer_city depend on order_ref ALONE
-- * category depends on product_name ALONE
-- (unit_price and quantity depend on the whole key: this product IN this order.)
-- Fix: split into orders, products and order lines.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,   -- still here: depends on the customer, not the order (3NF fixes it)
  PRIMARY KEY (org_id, order_ref)
);

CREATE TABLE staging.products_2nf (
  org_id       text NOT NULL,
  product_name text NOT NULL,
  category     text NOT NULL,     -- depends on the product, but category is a thing of its own (3NF)
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_ref    text          NOT NULL,
  product_name text          NOT NULL,
  unit_price   numeric(10,2) NOT NULL,
  quantity     integer       NOT NULL,
  PRIMARY KEY (org_id, order_ref, product_name),
  FOREIGN KEY (org_id, order_ref)    REFERENCES staging.orders_2nf (org_id, order_ref),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

-- One row per order. All lines of an order agree on date and customer.
INSERT INTO staging.orders_2nf
SELECT DISTINCT ON (org_id, order_ref)
       org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_ref;

INSERT INTO staging.products_2nf
SELECT DISTINCT ON (org_id, product_name) org_id, product_name, category
FROM staging.sales_1nf
ORDER BY org_id, product_name;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_ref, product_name, unit_price, quantity
FROM staging.sales_1nf;
