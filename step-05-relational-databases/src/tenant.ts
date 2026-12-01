import type { JWTPayload } from "jose";
import { ORG_CLAIM, roleIn } from "./auth";

/**
 * Who is calling, resolved ONCE per request from the verified access token:
 * - userId: the token's `sub` (signed by our auth server, can't be forged);
 * - orgId:  the company the user chose when they connected (our `org_id` claim);
 * - role:   their CURRENT role in that company, read from D1 on every request,
 *           so removing or demoting someone takes effect on their next call.
 *
 * No tool, resource or prompt ever takes a company or user id as input.
 */
export interface TenantContext {
  userId: string;
  orgId: string;
  role: "admin" | "member";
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
  return { ok: true, tenant: { userId, orgId, role: role === "admin" || role === "owner" ? "admin" : "member" } };
}
