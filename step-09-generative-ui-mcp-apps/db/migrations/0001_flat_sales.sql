-- 0001 · The messy spreadsheet, loaded as-is.
--
-- This is how a small distributor's sales history usually arrives: ONE sheet,
-- one row per order line, with the customer's and the product's details typed
-- again on every row. It belongs to the demo company 'demo-company'.
--
-- What's wrong with it (the next migrations fix it):
-- * some cells hold SEVERAL products ("Basmati Rice 5kg, Cooking Oil 5L")  → breaks 1NF
-- * customer and product facts repeat on every row                         → 2NF / 3NF problems
-- * so the same customer can end up with two different cities (update anomaly)

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  line_no        integer PRIMARY KEY,  -- the spreadsheet row number
  org_id         text    NOT NULL,     -- the company this sheet belongs to
  order_ref      text    NOT NULL,     -- e.g. SO-0042
  order_date     date    NOT NULL,
  customer_name  text    NOT NULL,
  customer_email text    NOT NULL,
  customer_city  text    NOT NULL,
  -- Imported as text, exactly as typed: a cell may hold a comma-separated list.
  products       text    NOT NULL,
  categories     text    NOT NULL,
  unit_prices    text    NOT NULL,
  quantities     text    NOT NULL
);

-- A year of realistic sales (Dec 2025 – Nov 2026): 180 orders, 1–3 lines each,
-- 8 customers, 10 products. Generated deterministically so every database
-- (and every test) gets exactly the same rows.
WITH customers(i, name, email, city) AS (
  VALUES
    (0, 'Karachi Foods',       'orders@karachifoods.pk',     'Karachi'),
    (1, 'Lahore Traders',      'buying@lahoretraders.pk',    'Lahore'),
    (2, 'Quetta Mart',         'sana@quettamart.pk',         'Quetta'),
    (3, 'Peshawar Wholesale',  'info@peshawarwholesale.pk',  'Peshawar'),
    (4, 'Multan Grocers',      'stock@multangrocers.pk',     'Multan'),
    (5, 'Islamabad Fresh',     'hello@islamabadfresh.pk',    'Islamabad'),
    (6, 'Hyderabad Stores',    'po@hyderabadstores.pk',      'Hyderabad'),
    (7, 'Faisalabad Supply',   'admin@faisalabadsupply.pk',  'Faisalabad')
),
products(i, name, category, price) AS (
  VALUES
    (0, 'Basmati Rice 5kg',   'Grains',    2400.00),
    (1, 'Atta Flour 10kg',    'Grains',    1650.00),
    (2, 'Cooking Oil 5L',     'Oils',      3100.00),
    (3, 'Desi Ghee 1kg',      'Oils',      2200.00),
    (4, 'Red Lentils 1kg',    'Pulses',     420.00),
    (5, 'Chickpeas 1kg',      'Pulses',     380.00),
    (6, 'Green Tea 200g',     'Beverages',  650.00),
    (7, 'Black Tea 950g',     'Beverages', 1450.00),
    (8, 'Sugar 5kg',          'Staples',    900.00),
    (9, 'Iodized Salt 800g',  'Staples',     70.00)
),
orders AS (
  SELECT n,
         'SO-' || lpad(n::text, 4, '0')            AS order_ref,
         DATE '2025-12-01' + (n * 2)               AS order_date,
         (n * 5) % 8                               AS customer_i,
         1 + n % 3                                 AS line_count
  FROM generate_series(1, 180) AS n
),
lines AS (
  SELECT o.*, k,
         (o.n * 3 + k * 7) % 10                    AS product_i,
         1 + (o.n + k * 4) % 12                    AS quantity
  FROM orders o, generate_series(0, 2) AS k
  WHERE k < o.line_count
)
INSERT INTO staging.flat_sales
  (line_no, org_id, order_ref, order_date, customer_name, customer_email, customer_city,
   products, categories, unit_prices, quantities)
SELECT row_number() OVER (ORDER BY l.n, l.k),
       'demo-company', l.order_ref, l.order_date,
       c.name, c.email, c.city,
       p.name, p.category,
       -- Cooking oil went up from 3,100 to 3,300 on 1 June 2026. Old orders
       -- keep the old price: that's why order lines store the price they were sold at.
       (CASE WHEN p.i = 2 AND l.order_date >= DATE '2026-06-01' THEN 3300.00 ELSE p.price END)::text,
       l.quantity::text
FROM lines l
JOIN customers c ON c.i = l.customer_i
JOIN products  p ON p.i = l.product_i;

-- The messy rows a person typed by hand ----------------------------------------

-- Several products squeezed into one cell (breaks 1NF), with matching lists.
INSERT INTO staging.flat_sales VALUES
  (1001, 'demo-company', 'SO-0901', DATE '2026-03-14', 'Quetta Mart', 'sana@quettamart.pk', 'Quetta',
   'Basmati Rice 5kg, Cooking Oil 5L', 'Grains, Oils', '2400.00, 3100.00', '4, 2'),
  (1002, 'demo-company', 'SO-0902', DATE '2026-07-02', 'Lahore Traders', 'buying@lahoretraders.pk', 'Lahore',
   'Green Tea 200g, Black Tea 950g, Sugar 5kg', 'Beverages, Beverages, Staples', '650.00, 1450.00, 900.00', '6, 3, 10'),
  (1003, 'demo-company', 'SO-0903', DATE '2026-10-20', 'Multan Grocers', 'stock@multangrocers.pk', 'Multan',
   'Red Lentils 1kg, Chickpeas 1kg', 'Pulses, Pulses', '420.00, 380.00', '20, 15');

-- A product sold only ONCE: delete this row and every fact about saffron is gone (delete anomaly).
INSERT INTO staging.flat_sales VALUES
  (1004, 'demo-company', 'SO-0904', DATE '2026-11-05', 'Islamabad Fresh', 'hello@islamabadfresh.pk', 'Islamabad',
   'Saffron 1g', 'Spices', '950.00', '5');

-- Someone corrected Karachi Foods' city on only SOME of its rows (update anomaly):
-- now the sheet says the same customer is in two cities.
UPDATE staging.flat_sales
SET customer_city = 'Hyderabad'
WHERE customer_name = 'Karachi Foods' AND line_no % 4 = 0;
