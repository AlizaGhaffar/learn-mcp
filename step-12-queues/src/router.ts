import { forTenant } from "./orders";
import type { Sql } from "./sales";
import type { TenantContext } from "./tenant";

/**
 * The TENANT ROUTER: the one place that turns a tenant context into the right
 * database connection. Tools just call `db()`; none of them knows the tier.
 *
 *   shared tier     → HYPERDRIVE            → Neon step-07 / neondb     (shared tables + RLS)
 *   enterprise tier → HYPERDRIVE_ENTERPRISE → Neon step-07 / enterprise (its own database, + RLS)
 *
 * The tier comes from the `tenants` table in the SHARED database, read through
 * RLS (a company can only read its own row) and written only by the owner role.
 * It is looked up once per request, on the first data access.
 */
export type Tier = "shared" | "enterprise";

/** The only bindings a tenant may be routed to. A row naming anything else is refused. */
export const TIER_BINDINGS: Record<Tier, "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE"> = {
  shared: "HYPERDRIVE",
  enterprise: "HYPERDRIVE_ENTERPRISE",
};

export interface Connection {
  get(): Promise<Sql>;
  close(): Promise<void>;
}

export interface TenantRouter {
  /** The company's database (shared or its own). */
  db(): Promise<Sql>;
  /** Resolved once per request. */
  tier(): Promise<Tier>;
  close(): Promise<void>;
}

/**
 * @param open opens a (lazy) connection for a binding name; injected so tests
 *             can route to two PGlite databases instead of two Hyperdrives.
 */
export function createTenantRouter(tenant: TenantContext, open: (binding: Tier) => Connection): TenantRouter {
  const shared = open("shared");
  let dedicated: Connection | undefined;
  let resolved: Promise<{ tier: Tier; db: Sql }> | undefined;

  const resolve = () =>
    (resolved ??= (async () => {
      const sharedDb = await shared.get();
      const row = await forTenant(sharedDb, tenant.orgId, async (tx) => {
        const r = await tx.query<{ tier: string; db_binding: string }>(
          "SELECT tier, db_binding FROM tenants WHERE org_id = $1",
          [tenant.orgId],
        );
        return r.rows[0];
      });
      if (!row) return { tier: "shared" as const, db: sharedDb }; // no row = shared
      const tier = row.tier as Tier;
      // Defence in depth: the row must name exactly the binding its tier allows.
      if (TIER_BINDINGS[tier] !== row.db_binding) {
        throw new Error(`Tenant routing row is inconsistent for this company (tier ${row.tier})`);
      }
      if (tier === "shared") return { tier, db: sharedDb };
      dedicated = open("enterprise");
      return { tier, db: await dedicated.get() };
    })());

  return {
    db: async () => (await resolve()).db,
    tier: async () => (await resolve()).tier,
    async close() {
      await Promise.all([shared.close(), dedicated?.close()]);
    },
  };
}
