import { env } from "cloudflare:workers";
import { BASE_URL, auth } from "./auth";
import { ToolInputError } from "./orders";
import type { TenantContext } from "./tenant";

/**
 * A company's life (book lesson 18.14): which companies I'm in, inviting and
 * removing people. Auth data stays in D1. Every query is limited to the
 * caller's company (tenant.orgId from the token) or to the caller's own user.
 */

/** The companies the signed-in user belongs to. Never switches company: reconnect to do that. */
export async function listMyCompanies(tenant: TenantContext) {
  const { results } = await env.DB.prepare(
    `SELECT o.id AS id, o.name AS name, m.role AS role
       FROM member m JOIN organization o ON o.id = m.organizationId
      WHERE m.userId = ?
      ORDER BY o.name`,
  )
    .bind(tenant.userId)
    .all<{ id: string; name: string; role: string }>();
  // The company ids stay on the server: the model only needs names and which one is current.
  return results.map((r) => ({ company: r.name, role: r.role, current: r.id === tenant.orgId }));
}

const INVITE_DAYS = 2;

/**
 * Admin only. Creates a pending invitation and returns a ONE-TIME LINK.
 * Emails aren't verified in this server yet (step 04 gap), so the proof is the
 * link: its id is long and random, it expires in 2 days, Better Auth accepts it
 * only once and only for a signed-in user with exactly this email.
 * The admin sends the link to the person themselves.
 */
export async function inviteMember(tenant: TenantContext, email: string, role: "member" | "admin") {
  if (tenant.role !== "admin") throw forbidden("invite people");
  const ctx = await auth.$context;
  const already = await env.DB.prepare(
    `SELECT 1 FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? AND lower(u.email) = lower(?)`,
  )
    .bind(tenant.orgId, email)
    .first();
  if (already) throw new ToolInputError(`${email} is already a member of your company.`);

  const invitation = (await ctx.adapter.create({
    model: "invitation",
    data: {
      organizationId: tenant.orgId, // from the token, never from input
      email: email.toLowerCase(),
      role,
      status: "pending",
      expiresAt: new Date(Date.now() + INVITE_DAYS * 24 * 3600 * 1000),
      inviterId: tenant.userId,
      createdAt: new Date(),
    },
  })) as { id: string };
  return {
    email: email.toLowerCase(),
    role,
    expires_in_days: INVITE_DAYS,
    link: `${BASE_URL}/invite/${invitation.id}`,
  };
}

/**
 * Admin only. Checks that the person CAN be removed (step 16: done before asking the user to
 * confirm, and again right before the delete, so a change in between is caught).
 */
export async function checkRemovable(tenant: TenantContext, email: string) {
  if (tenant.role !== "admin") throw forbidden("remove people");
  const target = await env.DB.prepare(
    `SELECT m.id AS member_id, m.userId AS user_id, m.role AS role
       FROM member m JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ? AND lower(u.email) = lower(?)`,
  )
    .bind(tenant.orgId, email)
    .first<{ member_id: string; user_id: string; role: string }>();
  // Same answer whether the person doesn't exist or belongs to another company.
  if (!target) throw new ToolInputError(`${email} is not a member of your company.`);
  if (target.user_id === tenant.userId) {
    throw new ToolInputError("You can't remove yourself. Ask another admin of your company to do it.");
  }
  if (target.role === "admin" || target.role === "owner") {
    const admins = await env.DB.prepare(
      `SELECT count(*) AS n FROM member WHERE organizationId = ? AND role IN ('admin','owner')`,
    )
      .bind(tenant.orgId)
      .first<{ n: number }>();
    if ((admins?.n ?? 0) <= 1) throw new ToolInputError("That is the company's last admin, so they can't be removed.");
  }
  return target;
}

/** Admin only. Removes a member; they lose access on their very next call. */
export async function removeMember(tenant: TenantContext, email: string) {
  const target = await checkRemovable(tenant, email);
  await env.DB.prepare("DELETE FROM member WHERE id = ? AND organizationId = ?").bind(target.member_id, tenant.orgId).run();
  return { email: email.toLowerCase(), removed: true };
}

function forbidden(what: string) {
  return new ToolInputError(`Forbidden (403): only company admins can ${what}. Ask an admin of your company.`);
}
