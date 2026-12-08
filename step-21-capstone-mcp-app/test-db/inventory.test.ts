import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import type { SqlRunner } from "../db/migrate-core.ts";
import { buildDashboard } from "../src/dashboard.ts";
import { type Sql, ToolInputError } from "../src/db.ts";
import { getProduct, listStock, listSuppliers, recordMovement, reorderSuggestions } from "../src/inventory.ts";
import {
  autoApprove, cancelPurchaseOrder, confirmDelivery, createPurchaseOrder, getPurchaseOrder, listPurchaseOrders, markSent,
} from "../src/purchasing.ts";
import { asCompany, asConnector, freshDatabase } from "./setup.ts";

let db: SqlRunner;
let pglite: PGlite;
let applied: string[];
const PAPER = "org_paper"; // a stationery distributor
const GROCERY = "org_grocery"; // a grocery wholesaler

const TABLES = [
  "company_settings", "suppliers", "products", "purchase_orders", "purchase_order_lines", "stock_movements", "po_activity",
] as const;

beforeAll(async () => {
  ({ db, pglite, applied } = await freshDatabase());
  // Seeded as the OWNER, like `npm run db:seed`. Each call sets its own company (forced RLS).
  await db.query("SELECT inventory_admin.seed_demo($1, 'paper')", [PAPER]);
  await db.query("SELECT inventory_admin.seed_demo($1, 'grocery')", [GROCERY]);
}, 60_000);

const asPaper = <T>(fn: (tx: Sql) => Promise<T>) => asCompany(db, pglite, PAPER, fn);
const asGrocery = <T>(fn: (tx: Sql) => Promise<T>) => asCompany(db, pglite, GROCERY, fn);
const count = async (tx: Sql, sql: string, params?: unknown[]) => Number((await tx.query<{ n: number }>(sql, params)).rows[0]?.n ?? 0);

describe("migrations", () => {
  it("apply in order, once, into their own schema", async () => {
    expect(applied).toEqual(["0101_inventory_schema", "0102_inventory_tables", "0103_inventory_billing", "0104_inventory_demo"]);
    const tables = await db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'schema_migrations'");
    expect(tables.rows).toEqual([]); // nothing lands next to the sales assistant's tables
  });

  it("seeding a company twice is refused (nothing doubled)", async () => {
    await expect(db.query("SELECT inventory_admin.seed_demo($1, 'paper')", [PAPER])).rejects.toThrow(/already has products/);
  });
});

describe("the connector role (least privilege)", () => {
  it("has no BYPASSRLS, no superuser, can't create roles or databases", async () => {
    const r = (await db.query<Record<string, boolean>>("SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'stockroom_app'")).rows[0];
    expect(r).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false });
  });

  it.each([
    ["create a table", "CREATE TABLE inventory.sneaky (x int)"],
    ["change a table", "ALTER TABLE products ADD COLUMN sneaky int"],
    ["TRUNCATE (which skips row-level security)", "TRUNCATE stock_movements"],
    ["rewrite the stock ledger", "UPDATE stock_movements SET quantity = 0"],
    ["delete from the stock ledger", "DELETE FROM stock_movements"],
    ["delete a purchase order", "DELETE FROM purchase_orders"],
    ["delete the PO activity log", "DELETE FROM po_activity"],
    ["read the migration log", "SELECT * FROM public.schema_migrations"],
    ["run the owner's seed function", "SELECT inventory_admin.seed_demo('org_x', 'paper')"],
  ])("can't %s", async (_what, sql) => {
    await expect(asPaper((tx) => tx.query(sql))).rejects.toThrow(/permission denied|must be owner/);
  });

  it("no SECURITY DEFINER functions and no views it could read around RLS (lesson 19.10)", async () => {
    const schemas = "('inventory'::regnamespace, 'inventory_admin'::regnamespace)";
    expect((await db.query(`SELECT proname FROM pg_proc WHERE prosecdef AND pronamespace IN ${schemas}`)).rows).toEqual([]);
    expect((await db.query(`SELECT relname FROM pg_class WHERE relkind IN ('v','m') AND relnamespace IN ${schemas}`)).rows).toEqual([]);
  });

  it("every inventory table has row-level security ENABLED and FORCED", async () => {
    const r = await db.query<{ relname: string }>(
      "SELECT relname FROM pg_class WHERE relnamespace = 'inventory'::regnamespace AND relkind = 'r' AND relname <> 'plans' AND NOT (relrowsecurity AND relforcerowsecurity)",
    );
    expect(r.rows).toEqual([]);
  });
});

describe("tenant isolation: the data matrix (paper company acting, grocery company as the other)", () => {
  it.each(TABLES)("%s: sees its own rows, none of the other company's", async (t) => {
    await asPaper(async (tx) => {
      expect(await count(tx, `SELECT count(*)::int AS n FROM ${t}`)).toBeGreaterThan(0);
      expect(await count(tx, `SELECT count(*)::int AS n FROM ${t} WHERE org_id <> $1`, [PAPER])).toBe(0);
    });
  });

  it.each(TABLES)("%s: can't move its rows into the other company", async (t) => {
    await expect(asPaper((tx) => tx.query(`UPDATE ${t} SET org_id = $1 WHERE org_id = $2`, [GROCERY, PAPER]))).rejects.toThrow(/row-level security|permission denied/);
  });

  it("can't insert a row for the other company", async () => {
    await expect(
      asPaper((tx) => tx.query("INSERT INTO suppliers (org_id, name) VALUES ($1, 'Planted Supplier')", [GROCERY])),
    ).rejects.toThrow(/row-level security/);
  });

  it("fails closed: with NO company set, the connector sees nothing", async () => {
    await asConnector(pglite, async () => {
      for (const t of TABLES) expect(await count(db, `SELECT count(*)::int AS n FROM inventory.${t}`)).toBe(0);
    });
  });

  it("the company setting does not leak into the next transaction on the same connection", async () => {
    await asPaper(async () => undefined);
    await asConnector(pglite, async () => {
      expect(await count(db, "SELECT count(*)::int AS n FROM inventory.products")).toBe(0);
    });
  });
});

describe("tenant isolation: every tool function", () => {
  it("list_stock shows only the paper company's SKUs, even when searching for the other's", async () => {
    const all = await asPaper((tx) => listStock(tx, PAPER, { limit: 50 }));
    expect(all.rows.length).toBe(8);
    expect(all.rows.every((r) => r.sku.startsWith("PPR") || /^(NTB|ENV|TNR|INK|PEN|CHR)-/.test(r.sku))).toBe(true);
    const rice = await asPaper((tx) => listStock(tx, PAPER, { search: "rice", limit: 50 }));
    expect(rice.rows).toEqual([]);
  });

  it("get_product can't open the other company's SKU", async () => {
    await expect(asPaper((tx) => getProduct(tx, PAPER, "RICE-BAS-25"))).rejects.toThrow(ToolInputError);
  });

  it("list_suppliers lists only the company's own suppliers", async () => {
    const names = (await asPaper((tx) => listSuppliers(tx, PAPER))).map((s) => s.name);
    expect(names).toContain("Karachi Paper Co.");
    expect(names).not.toContain("Sindh Rice Mills");
  });

  it("purchase orders: the other company's PO number can't be read, cancelled or received", async () => {
    const theirs = (await asGrocery((tx) => listPurchaseOrders(tx, GROCERY, { limit: 10 }))).orders[0]!.po;
    const mine = (await asPaper((tx) => listPurchaseOrders(tx, PAPER, { limit: 10 }))).orders.map((o) => o.po);
    expect(mine).not.toContain(theirs);
    await expect(asPaper((tx) => getPurchaseOrder(tx, PAPER, theirs))).rejects.toThrow(/No purchase order/);
    await expect(asPaper((tx) => cancelPurchaseOrder(tx, PAPER, "u1", theirs, "test"))).rejects.toThrow(/No purchase order/);
    await expect(asPaper((tx) => confirmDelivery(tx, PAPER, "u1", theirs))).rejects.toThrow(/No purchase order/);
    // ...and it is untouched.
    expect((await asGrocery((tx) => getPurchaseOrder(tx, GROCERY, theirs))).status).toBe("sent");
  });

  it("stock movements can't touch the other company's product", async () => {
    await expect(asPaper((tx) => recordMovement(tx, PAPER, "u1", { sku: "OIL-CAN-16", kind: "receive", quantity: 5 }))).rejects.toThrow(/No product/);
  });

  it("the dashboard counts only the company's own stock and orders", async () => {
    const d = await asPaper((tx) => buildDashboard(tx, PAPER, ["kpis", "low_stock", "open_orders", "by_supplier"]));
    expect(d.kpis!.products).toBe(8);
    expect(d.by_supplier!.map((s) => s.supplier)).not.toContain("Sindh Rice Mills");
    expect(d.low_stock!.every((r) => !r.sku.startsWith("RICE"))).toBe(true);
  });
});

describe("stock rules", () => {
  it("a sale can't take stock below zero; a count sets the number on the shelf", async () => {
    await asPaper(async (tx) => {
      const p = (await getProduct(tx, PAPER, "PEN-BL-50")).product;
      await expect(recordMovement(tx, PAPER, "u1", { sku: "PEN-BL-50", kind: "sale", quantity: p.on_hand + 1 })).rejects.toThrow(/can't be recorded/);
      const counted = await recordMovement(tx, PAPER, "u1", { sku: "pen-bl-50", kind: "count", quantity: 7 });
      expect(counted).toMatchObject({ on_hand: 7, change: 7 - p.on_hand, recorded: true });
      expect((await getProduct(tx, PAPER, "PEN-BL-50")).product.on_hand).toBe(7);
    });
  });

  it("an adjustment needs a reason", async () => {
    await expect(asPaper((tx) => recordMovement(tx, PAPER, "u1", { sku: "PPR-A4-80", kind: "adjust", quantity: -1 }))).rejects.toThrow(/reason/);
  });

  it("a supplier is matched forgivingly, and another company's supplier is an error listing our own", async () => {
    const own = await asPaper((tx) => listStock(tx, PAPER, { supplier: "karachi paper co", limit: 50 }));
    expect(own.rows.length).toBe(4);
    await expect(asGrocery((tx) => reorderSuggestions(tx, GROCERY, "Karachi Paper Co"))).rejects.toThrow(
      /No supplier named "Karachi Paper Co" in this company. Its suppliers are: Clifton Cooking Oils, Hyderabad Spices, Sindh Rice Mills/,
    );
  });

  it("reorder suggestions cover low products not already on order", async () => {
    const s = await asPaper((tx) => reorderSuggestions(tx, PAPER));
    expect(s.length).toBeGreaterThan(0);
    for (const r of s) {
      expect(r.on_hand + r.on_order).toBeLessThanOrEqual(r.reorder_level);
      expect(r.on_hand + r.on_order + r.suggested_qty).toBeGreaterThan(r.reorder_level);
    }
  });
});

describe("purchase orders", () => {
  it("one PO goes to one supplier: a mixed draft is refused with what to do", async () => {
    await expect(
      asPaper((tx) => createPurchaseOrder(tx, PAPER, "u1", [{ sku: "PPR-A4-80", quantity: 10 }, { sku: "TNR-HP-85A", quantity: 2 }], null)),
    ).rejects.toThrow(/one supplier.*Karachi Paper Co\..*Lahore Ink/);
  });

  it("under the limit: auto-approved, sent once, received once (retries add nothing)", async () => {
    const po = await asPaper((tx) => createPurchaseOrder(tx, PAPER, "u1", [{ sku: "INK-EP-664", quantity: 10 }], "Before Friday"));
    expect(po).toMatchObject({ supplier: "Lahore Ink & Toner", total: 9500, needs_manager: false });
    expect(await asPaper((tx) => autoApprove(tx, PAPER, po.po_id))).toBe(true);
    expect(await asPaper((tx) => autoApprove(tx, PAPER, po.po_id))).toBe(false); // already approved
    expect(await asPaper((tx) => markSent(tx, PAPER, po.po_id))).toBe("sent");
    expect(await asPaper((tx) => markSent(tx, PAPER, po.po_id))).toBe("already_sent"); // a retried Workflow step

    const before = (await asPaper((tx) => getProduct(tx, PAPER, "INK-EP-664"))).product;
    expect(before.on_order).toBe(10);
    const got = await asPaper((tx) => confirmDelivery(tx, PAPER, "u1", po.po, [{ sku: "INK-EP-664", quantity: 8 }]));
    expect(got.lines).toEqual([{ sku: "INK-EP-664", ordered: 10, received: 8, short: 2 }]);
    const after = (await asPaper((tx) => getProduct(tx, PAPER, "INK-EP-664"))).product;
    expect(after.on_hand).toBe(before.on_hand + 8);
    expect(after.on_order).toBe(0);

    await expect(asPaper((tx) => confirmDelivery(tx, PAPER, "u1", po.po))).rejects.toThrow(/already received/);
    expect((await asPaper((tx) => getProduct(tx, PAPER, "INK-EP-664"))).product.on_hand).toBe(after.on_hand);
    await expect(asPaper((tx) => cancelPurchaseOrder(tx, PAPER, "u1", po.po, "late"))).rejects.toThrow(/can't be cancelled/);
  });

  it("over the limit: not auto-approved (a manager must approve)", async () => {
    const po = await asPaper((tx) => createPurchaseOrder(tx, PAPER, "u1", [{ sku: "CHR-OFC-01", quantity: 5 }], null));
    expect(po).toMatchObject({ total: 122500, needs_manager: true, approval_limit: 50000 });
    expect(await asPaper((tx) => autoApprove(tx, PAPER, po.po_id))).toBe(false);
    expect((await asPaper((tx) => getPurchaseOrder(tx, PAPER, po.po))).status).toBe("pending_approval");
    expect(await asPaper((tx) => markSent(tx, PAPER, po.po_id))).toBe("not_approved");
  });

  it("a limit lowered after submitting still wins: no auto-approval", async () => {
    const po = await asPaper((tx) => createPurchaseOrder(tx, PAPER, "u1", [{ sku: "PEN-BL-50", quantity: 10 }], null));
    await asPaper((tx) => tx.query("UPDATE company_settings SET approval_limit = 100 WHERE org_id = $1", [PAPER]));
    try {
      expect(await asPaper((tx) => autoApprove(tx, PAPER, po.po_id))).toBe(false);
    } finally {
      await asPaper((tx) => tx.query("UPDATE company_settings SET approval_limit = 50000 WHERE org_id = $1", [PAPER]));
    }
  });

  it("a cancelled PO can't be received or sent", async () => {
    const po = await asPaper((tx) => createPurchaseOrder(tx, PAPER, "u1", [{ sku: "PPR-A3-80", quantity: 3 }], null));
    await asPaper((tx) => cancelPurchaseOrder(tx, PAPER, "u1", po.po, "Ordered by mistake"));
    expect(await asPaper((tx) => markSent(tx, PAPER, po.po_id))).toBe("not_approved");
    await expect(asPaper((tx) => confirmDelivery(tx, PAPER, "u1", po.po))).rejects.toThrow(/cancelled/);
    const detail = await asPaper((tx) => getPurchaseOrder(tx, PAPER, po.po));
    expect(detail.status).toBe("cancelled");
  });
});
