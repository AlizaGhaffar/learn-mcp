import { beforeAll, describe, expect, it } from "vitest";
import { QUESTIONS, type Question, answerQuestion, compareDesigns, describeSchema } from "../src/sales";
import type { SqlRunner } from "../db/migrate-core.ts";
import { freshDatabase } from "./setup.ts";

let db: SqlRunner;
beforeAll(async () => {
  ({ db } = await freshDatabase());
  // A second, real company with the same demo data, to prove every query stays inside one company.
  await db.query("SELECT staging.copy_demo_company($1)", ["org_b"]);
  await db.query(
    "INSERT INTO customers (org_id, name, email, city) VALUES ('org_b', 'Only In B', 'b@onlyinb.pk', 'Sukkur')",
  );
}, 60_000);

describe("describe_schema", () => {
  it("lists the five 3NF tables (plus tenants, settings, playbook, imports, reports and billing) with their keys", async () => {
    const s = await describeSchema(db);
    expect(s.tables.map((t) => t.table).sort()).toEqual([
      "categories", "checkout_sessions", "company_billing", "company_playbook", "company_settings", "customers", "import_rows", "imports", "order_items", "orders", "plans", "policy_documents", "policy_passages", "products", "reports", "stripe_events", "tenants",
    ]);
    const fks = s.constraints.filter((c) => c.kind === "foreign key").map((c) => c.definition);
    expect(fks).toContain("FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)");
    expect(s.constraints.find((c) => c.table === "orders" && c.kind === "primary key")?.definition).toBe(
      "PRIMARY KEY (org_id, order_id)",
    );
  });
});

describe("answer_business_question", () => {
  // products_never_sold is rightly empty for the demo company (everything sold); it has its own test below.
  const withRows = (Object.keys(QUESTIONS) as Question[]).filter((q) => q !== "products_never_sold");
  it.each(withRows)("%s runs and returns rows for the demo company", async (q) => {
    const rows = await answerQuestion(db, "demo-company", q, 5);
    expect(rows.length).toBeGreaterThan(0);
  });

  it("monthly_revenue covers 12 months", async () => {
    const rows = await answerQuestion(db, "demo-company", "monthly_revenue", 5);
    expect(rows).toHaveLength(12);
  });

  it("top lists respect the limit", async () => {
    expect(await answerQuestion(db, "demo-company", "top_products", 3)).toHaveLength(3);
  });

  it("products_never_sold is empty when everything sold, and finds a new unsold product", async () => {
    expect(await answerQuestion(db, "demo-company", "products_never_sold", 5)).toEqual([]);
    // every product in the demo data was sold at least once, so this question needs a new product:
    await db.exec("BEGIN");
    await db.query(
      `INSERT INTO products (org_id, name, category_id, list_price)
       SELECT 'demo-company', 'Honey 500g', category_id, 1200 FROM categories WHERE org_id = 'demo-company' LIMIT 1`,
    );
    const rows = await answerQuestion(db, "demo-company", "products_never_sold", 5);
    await db.exec("ROLLBACK");
    expect(rows).toEqual([{ product: "Honey 500g", list_price: "1200.00" }]);
  });

  it("price_changes shows cooking oil sold at the old price (the copy on purpose)", async () => {
    const rows = await answerQuestion(db, "demo-company", "price_changes", 5);
    expect(rows).toContainEqual({ product: "Cooking Oil 5L", list_price: "3300.00", prices_sold_at: ["3100.00"] });
  });

  it("stays inside the company: company B's own customer never appears for the demo company", async () => {
    const demo = await answerQuestion(db, "demo-company", "repeat_customers", 20);
    expect(demo.map((r) => r.customer)).not.toContain("Only In B");
    const b = await answerQuestion(db, "org_b", "repeat_customers", 20);
    expect(b.map((r) => r.customer)).toContain("Only In B");
  });

  it("an unknown company sees nothing", async () => {
    expect(await answerQuestion(db, "no-such-company", "best_customers", 5)).toEqual([]);
  });
});

describe("compare_designs", () => {
  it("customer_cities finds Karachi Foods in two cities in the flat sheet, one in 3NF", async () => {
    const r = await compareDesigns(db, "demo-company", "customer_cities");
    expect(r.anomalies.join(" ")).toMatch(/Karachi Foods in 2 cities \(Hyderabad, Karachi\)/);
    expect(r.normalized.filter((c) => c.customer === "Karachi Foods")).toHaveLength(1);
  });

  it("revenue_by_category: the flat sheet misses the multi-product rows", async () => {
    const r = await compareDesigns(db, "demo-company", "revenue_by_category");
    expect(r.anomalies[0]).toMatch(/3 flat rows hold several products/);
    const sum = (rows: Record<string, unknown>[]) => rows.reduce((t, x) => t + Number(x.revenue), 0);
    expect(sum(r.normalized)).toBeGreaterThan(sum(r.flat));
  });

  it("product_list: the flat sheet 'products' include lists; the table doesn't", async () => {
    const r = await compareDesigns(db, "demo-company", "product_list");
    expect(r.flat.some((p) => String(p.product).includes(","))).toBe(true);
    expect(r.normalized.some((p) => String(p.product).includes(","))).toBe(false);
    expect(r.normalized).toHaveLength(11);
  });
});
