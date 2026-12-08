import type { TenantContext } from "./tenant";

// ---------------------------------------------------------------------------
// Tenant-scoped names. EVERY later step builds its keys, object names and
// messages with these, so nothing the server stores or sends can lack the company.
// ---------------------------------------------------------------------------

/** One part of a key: no ":" (so a part can't fake another key's structure), not empty, short. */
function safePart(part: string): string {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(part)) {
    throw new Error(`Invalid key part "${part}": use letters, digits, _ . - only (max 64)`);
  }
  return part;
}

/** A Workers KV key that always starts with the company: org:<orgId>:<part>:<part>… */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part");
  return ["org", safePart(ctx.orgId), ...parts.map(safePart)].join(":");
}

/** A Durable Object name for one user in one company (step 11): org:<orgId>:user:<userId>. */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return `org:${safePart(ctx.orgId)}:user:${safePart(ctx.userId)}`;
}

/** A Durable Object name for company-wide state (step 15: the event log): org:<orgId>:company. */
export function companyObjectName(orgId: string): string {
  return `org:${safePart(orgId)}:company`;
}

/**
 * Carried by every queue message, Workflow run, task and event (steps 12–15).
 * The handler re-checks membership and role from these ids before acting,
 * because background work can run long after the request that started it.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function tenantEnvelope(ctx: TenantContext): TenantEnvelope {
  return { orgId: safePart(ctx.orgId), userId: safePart(ctx.userId), requestId: ctx.requestId };
}
