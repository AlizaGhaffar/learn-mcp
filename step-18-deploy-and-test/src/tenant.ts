import type { JWTPayload } from "jose";
import { ORG_CLAIM, roleIn } from "./auth";

/**
 * Who is calling, resolved ONCE per request from the verified access token:
 * - userId:    the token's `sub` (signed by our auth server, can't be forged);
 * - orgId:     the company the user chose when they connected (our `org_id` claim).
 *              A token speaks for ONE company for its whole life; to work in
 *              another company the user reconnects and picks it;
 * - role:      their CURRENT role in that company, read from D1 on every request,
 *              so a removed member or demoted admin loses access on the next call.
 *              Membership decides WHICH company's data a call may touch; the role
 *              decides WHAT the call may do there;
 * - requestId: a fresh id for this request, carried into logs and envelopes.
 * The isolation tier (shared / enterprise) is resolved by the tenant router on
 * the request's first data access, once, from the `tenants` table (see router.ts).
 *
 * No tool, resource or prompt ever takes a company or user id as input.
 */
export interface TenantContext {
  userId: string;
  orgId: string;
  role: "admin" | "member";
  requestId: string;
}

export type TenantResult = { ok: true; tenant: TenantContext } | { ok: false; status: 403; message: string };

export async function resolveTenant(claims: JWTPayload): Promise<TenantResult> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims[ORG_CLAIM] === "string" ? (claims[ORG_CLAIM] as string) : "";
  if (!userId || !orgId) {
    return { ok: false, status: 403, message: "This token has no company. Reconnect the server and pick a company." };
  }
  const role = await roleIn(orgId, userId);
  if (!role) {
    return { ok: false, status: 403, message: "You are no longer a member of this company. Reconnect to use another company." };
  }
  // Better Auth's organization roles are owner / admin / member. Owners count as admins.
  return {
    ok: true,
    tenant: { userId, orgId, role: role === "admin" || role === "owner" ? "admin" : "member", requestId: crypto.randomUUID() },
  };
}

// Tenant-scoped names live in tenant-keys.ts (no imports, so Node tests and
// every later step can use them); re-exported here for convenience.
export { type TenantEnvelope, companyObjectName, tenantEnvelope, tenantKey, tenantObjectName } from "./tenant-keys";
