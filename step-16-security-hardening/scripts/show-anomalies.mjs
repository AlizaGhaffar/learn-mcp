// npm run db:anomalies — shows the update, insert and delete anomalies of the flat
// spreadsheet on the database in .env (dev branch). Changes nothing: the delete
// runs inside a transaction that is rolled back. Never prints the connection string.
import pg from "pg";
if (!process.env.DATABASE_URL) process.loadEnvFile(".env");
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const show = async (title, sql) => { const r = await c.query(sql); console.log(`\n### ${title}\n${sql.trim()}\n→`, JSON.stringify(r.rows)); };
try {
  await show("Size of the flat sheet", "SELECT count(*) AS rows, count(DISTINCT order_ref) AS orders FROM staging.flat_sales WHERE org_id = 'demo-company'");
  await show("UPDATE anomaly: one customer, two cities", "SELECT customer_city, count(*) AS rows FROM staging.flat_sales WHERE customer_email = 'orders@karachifoods.pk' GROUP BY 1 ORDER BY 1");
  try {
    await c.query("INSERT INTO staging.flat_sales (line_no, org_id, products, categories, unit_prices, quantities) VALUES (9001, 'demo-company', 'Honey 500g', 'Spreads', '1200.00', '0')");
    console.log("\n### INSERT anomaly → unexpectedly succeeded");
  } catch (e) { console.log("\n### INSERT anomaly: a new product with no order can't be recorded\nINSERT … 'Honey 500g' without order_ref/date/customer\n→ ERROR:", e.message); }
  await c.query("BEGIN");
  await show("DELETE anomaly — before: facts about saffron", "SELECT products, categories, unit_prices FROM staging.flat_sales WHERE products LIKE '%Saffron%'");
  await c.query("DELETE FROM staging.flat_sales WHERE order_ref = 'SO-0904'");
  await show("DELETE anomaly — after deleting order SO-0904", "SELECT count(*) AS saffron_rows FROM staging.flat_sales WHERE products LIKE '%Saffron%'");
  await c.query("ROLLBACK");
  await show("…in 3NF saffron survives on its own", "SELECT name, list_price FROM products WHERE org_id = 'demo-company' AND name = 'Saffron 1g'");
  await show("Totals match (flat 1NF vs 3NF)", "SELECT (SELECT sum(unit_price*quantity) FROM staging.sales_1nf WHERE org_id='demo-company') AS flat_total, (SELECT sum(unit_price*quantity) FROM order_items WHERE org_id='demo-company') AS normalized_total");
} finally { await c.end(); }
