import { describe, expect, it } from "vitest";
import { checkFolder, findUnscopedQueries } from "./query-check.ts";

describe("QUERY CHECK: the bug the data matrix can't see (lesson 19.12)", () => {
  it("every business query in src/ filters by the company", () => {
    expect(checkFolder()).toEqual([]);
  });

  it("catches planted bug 1, a tool query with NO WHERE clause, which RLS hides from the matrix", () => {
    // The same forgotten filter as bug 1 in rls.test.ts, where the matrix stays green.
    const planted = 'const { rows } = await tx.query("SELECT name FROM customers");';
    expect(findUnscopedQueries("planted.ts", planted)).toEqual([{ file: "planted.ts", sql: "SELECT name FROM customers" }]);
  });

  it("catches a filter on the wrong column and an INSERT without org_id", () => {
    const planted = `
      await tx.query(\`SELECT * FROM orders WHERE customer_id = $1\`, [id]);
      await tx.query("INSERT INTO products (name, list_price) VALUES ($1, $2)", [n, p]);`;
    expect(findUnscopedQueries("planted.ts", planted).map((u) => u.sql)).toEqual([
      "SELECT * FROM orders WHERE customer_id = $1",
      "INSERT INTO products (name, list_price) VALUES ($1, $2)",
    ]);
  });

  it("passes a scoped query, a scoped INSERT and a JOIN fragment", () => {
    const fine = `
      await tx.query("SELECT name FROM customers WHERE org_id = $1", [orgId]);
      await tx.query(\`INSERT INTO orders (org_id, order_ref) VALUES ($1, $2)\`, [orgId, ref]);
      const join = "JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id";`;
    expect(findUnscopedQueries("fine.ts", fine)).toEqual([]);
  });
});
