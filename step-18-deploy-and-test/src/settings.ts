import { forTenant } from "./orders";
import type { Sql } from "./sales";
import type { TenantContext } from "./tenant";
import { tenantKey } from "./tenant-keys";

/**
 * Per-company settings (book lesson 19.11): stored in the company's database
 * (table company_settings, under RLS) and cached in Workers KV under
 * org:<orgId>:settings. The cache is cleared on every update.
 * KV is eventually consistent (another region can serve the old value for up to
 * ~60 s), which is fine for display settings; business data stays in Postgres.
 */
export const CURRENCIES = ["PKR", "USD", "EUR", "GBP", "AED", "SAR"] as const;

export interface CompanySettings {
  currency: (typeof CURRENCIES)[number];
  fiscal_year_start: number; // month 1–12
  sales_threshold: string; // PKR amount, as text to keep 2 decimals exact
}

export const DEFAULT_SETTINGS: CompanySettings = { currency: "PKR", fiscal_year_start: 7, sales_threshold: "0.00" };
const CACHE_SECONDS = 300;

type SettingsCache = Pick<KVNamespace, "get" | "put" | "delete">;

export async function readSettings(kv: SettingsCache, tenant: TenantContext, db: () => Promise<Sql>) {
  const key = tenantKey(tenant, "settings");
  const cached = await kv.get<CompanySettings>(key, "json");
  if (cached) return { ...cached, source: "cache" as const };

  const row = await forTenant(await db(), tenant.orgId, async (tx) => {
    const r = await tx.query<CompanySettings>(
      `SELECT currency, fiscal_year_start, sales_threshold::text AS sales_threshold
         FROM company_settings WHERE org_id = $1`,
      [tenant.orgId],
    );
    return r.rows[0];
  });
  const settings = row ? { ...row, fiscal_year_start: Number(row.fiscal_year_start) } : DEFAULT_SETTINGS;
  await kv.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
  return { ...settings, source: "database" as const };
}

export async function updateSettings(
  kv: SettingsCache,
  tenant: TenantContext,
  db: () => Promise<Sql>,
  patch: Partial<{ currency: CompanySettings["currency"]; fiscal_year_start: number; sales_threshold: number }>,
) {
  const saved = await forTenant(await db(), tenant.orgId, async (tx) => {
    const r = await tx.query<CompanySettings>(
      `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_by)
       VALUES ($1, COALESCE($2, 'PKR'), COALESCE($3::smallint, 7), COALESCE($4::numeric, 0), $5)
       ON CONFLICT (org_id) DO UPDATE SET
         currency          = COALESCE($2, company_settings.currency),
         fiscal_year_start = COALESCE($3::smallint, company_settings.fiscal_year_start),
         sales_threshold   = COALESCE($4::numeric, company_settings.sales_threshold),
         updated_at        = now(),
         updated_by        = $5
       RETURNING currency, fiscal_year_start, sales_threshold::text AS sales_threshold`,
      [tenant.orgId, patch.currency ?? null, patch.fiscal_year_start ?? null, patch.sales_threshold ?? null, tenant.userId],
    );
    return r.rows[0]!;
  });
  // Clear the cache AFTER the commit, so the next read can't cache the old row.
  await kv.delete(tenantKey(tenant, "settings"));
  return { ...saved, fiscal_year_start: Number(saved.fiscal_year_start) };
}
