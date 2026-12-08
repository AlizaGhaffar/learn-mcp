/**
 * CROSS-TENANT SUITE — data side (Node + PGlite).
 *
 * Two real Postgres databases stand in for the two Hyperdrive targets:
 *   shared     → company A (shared tier) and company C (shared tier)
 *   enterprise → company B (enterprise tier, its own database)
 * Every test acts as one company, through the tenant router and the connector
 * role, and tries to reach another company. Every attempt must FAIL.
 */
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import type { SqlRunner } from "../../db/migrate-core.ts";
import { freshDatabase } from "../../test-db/setup.ts";
import { forTenant, listOrders } from "../../src/orders";
import { type Connection, type Tier, createTenantRouter } from "../../src/router";
import { answerQuestion } from "../../src/sales";
import { readSettings, updateSettings } from "../../src/settings";
import type { TenantContext } from "../../src/tenant";
import { tenantKey } from "../../src/tenant-keys";

const A = "orgAshared000000000000000000000";
const B = "orgBenterprise00000000000000000";
const C = "orgCshared000000000000000000000";
const ctx = (orgId: string, role: "admin" | "member" = "admin"): TenantContext => ({
  orgId,
  userId: `user-of-${orgId.slice(0, 8)}`,
  role,
  requestId: crypto.randomUUID(),
});

let shared: { db: SqlRunner; pglite: PGlite };
let enterprise: { db: SqlRunner; pglite: PGlite };

/** Opens "a Hyperdrive connection": the right PGlite, logged in as the connector role. */
function open(tier: Tier): Connection {
  const target = tier === "shared" ? shared : enterprise;
  return {
    async get() {
      await target.pglite.exec("SET ROLE stockroom_app");
      return target.db;
    },
    async close() {
      await target.pglite.exec("RESET ROLE");
    },
  };
}

async function asCompany<T>(orgId: string, fn: (db: SqlRunner, tier: Tier) => Promise<T>): Promise<T> {
  const router = createTenantRouter(ctx(orgId), open);
  try {
    const db = (await router.db()) as SqlRunner;
    return await fn(db, await router.tier());
  } finally {
    await router.close();
  }
}

/** A fake Workers KV (a Map) so the settings cache can be inspected. */
function fakeKv() {
  const m = new Map<string, string>();
  return {
    store: m,
    async get(key: string, _type: "json") {
      const v = m.get(key);
      return v === undefined ? null : JSON.parse(v);
    },
    async put(key: string, value: string) {
      m.set(key, value);
    },
    async delete(key: string) {
      m.delete(key);
    },
  } as unknown as KVNamespace & { store: Map<string, string> };
}

beforeAll(async () => {
  shared = await freshDatabase();
  enterprise = await freshDatabase(); // the SAME numbered migrations on both
  // As the owner: A and C get demo sales in the shared database, B in its own database.
  await shared.db.query("SELECT staging.copy_demo_company($1)", [A]);
  await shared.db.query("SELECT staging.copy_demo_company($1)", [C]);
  await enterprise.db.query("SELECT staging.copy_demo_company($1)", [B]);
  await shared.db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Only In C', 'c@onlyinc.pk', 'Mardan')", [C]);
  await enterprise.db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Only In B', 'b@onlyinb.pk', 'Sialkot')", [B]);
  // Only the owner can say B is enterprise.
  await shared.db.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE')", [B]);
}, 120_000);

describe("the tenant router", () => {
  it("sends shared companies to the shared database and B to its own", async () => {
    expect(await asCompany(A, async (_db, tier) => tier)).toBe("shared");
    expect(await asCompany(C, async (_db, tier) => tier)).toBe("shared");
    expect(await asCompany(B, async (db, tier) => [tier, db === enterprise.db])).toEqual(["enterprise", true]);
  });

  it("tools work the same on both tiers without knowing which one they use", async () => {
    for (const org of [A, B]) {
      const page = await asCompany(org, (db) => forTenant(db, org, (tx) => listOrders(tx, org, { limit: 5 })));
      expect(page.orders).toHaveLength(5);
    }
  });

  it("a company can't change its own tier or routing (the app can only READ its row)", async () => {
    await expect(
      asCompany(A, (db) =>
        forTenant(db, A, (tx) => tx.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE')", [A])),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asCompany(B, () => forTenant(shared.db, B, (tx) => tx.query("UPDATE tenants SET tier = 'shared' WHERE org_id = $1", [B]))),
    ).rejects.toThrow(/permission denied/);
  });

  it("refuses a routing row whose binding doesn't match its tier", async () => {
    // Even the owner can't write one (CHECK constraint)…
    await expect(
      shared.db.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ('orgX', 'enterprise', 'HYPERDRIVE')"),
    ).rejects.toThrow(/check constraint/);
  });
});

describe("company A tries to reach company B (dedicated) and company C (shared)", () => {
  it("guessed order ids: B's and C's orders are invisible to A", async () => {
    const bOrderIds = (await enterprise.db.query<{ order_id: number }>("SELECT order_id FROM orders WHERE org_id = $1 LIMIT 5", [B])).rows;
    const cOrderIds = (await shared.db.query<{ order_id: number }>("SELECT order_id FROM orders WHERE org_id = $1 LIMIT 5", [C])).rows;
    const ids = [...bOrderIds, ...cOrderIds].map((r) => r.order_id);
    const found = await asCompany(A, (db) =>
      forTenant(db, A, async (tx) => (await tx.query("SELECT order_id FROM orders WHERE order_id = ANY($1::int[]) AND org_id <> $2", [ids, A])).rows),
    );
    expect(found).toEqual([]);
  });

  it("a query with its WHERE clause removed still returns only A's rows (RLS)", async () => {
    const names = await asCompany(A, (db) =>
      forTenant(db, A, async (tx) => (await tx.query<{ name: string }>("SELECT name FROM customers")).rows.map((r) => r.name)),
    );
    expect(names.length).toBeGreaterThan(0);
    expect(names).not.toContain("Only In C");
    expect(names).not.toContain("Only In B");
  });

  it("B's data isn't even in the shared database, and A's isn't in B's", async () => {
    expect((await shared.db.query("SELECT 1 FROM orders WHERE org_id = $1 LIMIT 1", [B])).rows).toEqual([]);
    expect((await enterprise.db.query("SELECT 1 FROM orders WHERE org_id = $1 LIMIT 1", [A])).rows).toEqual([]);
  });

  it("business questions never mention another company's customers", async () => {
    for (const [org, others] of [
      [A, ["Only In B", "Only In C"]],
      [B, ["Only In C"]],
      [C, ["Only In B"]],
    ] as const) {
      const rows = await asCompany(org, (db) => forTenant(db, org, (tx) => answerQuestion(tx, org, "repeat_customers", 20)));
      for (const other of others) expect(rows.map((r) => r.customer)).not.toContain(other);
    }
  });
});

describe("per-company settings and the KV cache", () => {
  it("A's settings are A's alone, in the database and under A's KV key", async () => {
    const kv = fakeKv();
    const dbA = () => createTenantRouter(ctx(A), open).db();
    const saved = await updateSettings(kv, ctx(A), dbA, { currency: "USD", sales_threshold: 50000 });
    expect(saved).toMatchObject({ currency: "USD", sales_threshold: "50000.00" });

    const readA = await readSettings(kv, ctx(A), dbA);
    expect(readA.currency).toBe("USD");
    expect([...kv.store.keys()]).toEqual([`org:${A}:settings`]);

    // C reads its own (default) settings, never A's — from the DB and from KV.
    const readC = await readSettings(kv, ctx(C), () => createTenantRouter(ctx(C), open).db());
    expect(readC.currency).toBe("PKR");
    expect(kv.store.has(`org:${C}:settings`)).toBe(true);
    await shared.pglite.exec("RESET ROLE");
  });

  it("an update clears the cache, so the next read isn't stale", async () => {
    const kv = fakeKv();
    const dbA = () => createTenantRouter(ctx(A), open).db();
    await readSettings(kv, ctx(A), dbA); // fills the cache
    await updateSettings(kv, ctx(A), dbA, { fiscal_year_start: 1 });
    expect(kv.store.has(`org:${A}:settings`)).toBe(false);
    expect((await readSettings(kv, ctx(A), dbA)).fiscal_year_start).toBe(1);
    await shared.pglite.exec("RESET ROLE");
  });

  it("A can't write a settings row for C (WITH CHECK)", async () => {
    await expect(
      asCompany(A, (db) => forTenant(db, A, (tx) => tx.query("INSERT INTO company_settings (org_id) VALUES ($1)", [C]))),
    ).rejects.toThrow(/row-level security/);
  });

  it("guessed KV keys: a key part can't smuggle in another company", () => {
    expect(tenantKey(ctx(A), "settings")).toBe(`org:${A}:settings`);
    expect(() => tenantKey(ctx(A), `x:org:${C}:settings`)).toThrow(/Invalid key part/);
    expect(() => tenantKey({ orgId: `${A}:org:${C}` }, "settings")).toThrow(/Invalid key part/);
  });
});
