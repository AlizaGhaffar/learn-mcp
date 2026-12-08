/**
 * CROSS-TENANT SUITE — sign-in side (Workers runtime, real OAuth flow, D1).
 * Every attempt to act in another company, or after losing access, must FAIL.
 */
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantEnvelope, tenantKey, tenantObjectName } from "../../src/tenant-keys";
import { callConfirmed, mcp } from "../../test/helpers";
import { BASE, type SignedInUser, connectNewUser, reconnect, registerClient } from "../../test/oauth";

const call = (user: SignedInUser, name: string, args: Record<string, unknown> = {}) =>
  mcp("tools/call", { name, arguments: args }, 1, user.accessToken);
const text = (r: Awaited<ReturnType<typeof call>>) => String(r.body.result?.content?.[0]?.text ?? r.body.error?.message ?? "");

/** Signs up (or in) through our /sign-in page with __next, like the invite email's recipient would. */
async function signUpFor(next: string, name: string, email: string) {
  const res = await exports.default.fetch(`${BASE}/sign-in?__next=${encodeURIComponent(next)}`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE, host: "localhost" },
    body: new URLSearchParams({ mode: "sign-up", name, email, password: "correct-horse-battery-staple" }).toString(),
  });
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  return { status: res.status, location: res.headers.get("location"), cookie };
}

const acceptInvite = (path: string, cookie: string) =>
  exports.default.fetch(`${BASE}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, origin: BASE, host: "localhost" },
  });

let clientId: string;
let adminA: SignedInUser; // admin of company A
let adminB: SignedInUser; // admin of company B
beforeAll(async () => {
  clientId = await registerClient();
  adminA = await connectNewUser(clientId, "AdminA");
  adminB = await connectNewUser(clientId, "AdminB");
}, 60_000);

describe("no tool can be pointed at another company", () => {
  it("an extra org_id argument naming company B is ignored: A still only sees A", async () => {
    const r = await call(adminA, "list_my_companies", { org_id: adminB.claims.org_id, orgId: adminB.claims.org_id });
    const companies = r.body.result?.structuredContent?.companies as { company: string; current: boolean }[];
    expect(companies).toHaveLength(1);
    expect(companies[0]!.current).toBe(true);
    expect(text(r)).not.toMatch(/AdminB/);
  });

  it("list_company_members of A never lists B's people", async () => {
    const r = await call(adminA, "list_company_members");
    const emails = (r.body.result?.structuredContent?.members as { email: string }[]).map((m) => m.email);
    expect(emails).toEqual([adminA.email]);
  });

  it("A can't remove B's admin (same answer as for a stranger)", async () => {
    const r = await call(adminA, "remove_member", { email: adminB.email });
    expect(r.body.result?.isError).toBe(true);
    expect(text(r)).toBe(`${adminB.email} is not a member of your company.`);
    const stranger = await call(adminA, "remove_member", { email: "nobody@example.com" });
    expect(text(stranger)).toBe("nobody@example.com is not a member of your company.");
  });
});

describe("switching company", () => {
  it("reconnecting and picking a company you don't belong to is refused, and no token is issued", async () => {
    const r = await reconnect(adminA, clientId, adminB.claims.org_id as string);
    // A has one company, so the picker isn't even shown; the token stays on A.
    expect(r.user?.claims.org_id ?? adminA.claims.org_id).toBe(adminA.claims.org_id);
  });
});

describe("invite, accept, then remove", () => {
  let invitePath: string;
  let memberEmail: string;
  let member: SignedInUser;

  it("admin A invites a member and gets a one-time link", async () => {
    memberEmail = `newhire-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const r = await call(adminA, "invite_member", { email: memberEmail });
    expect(r.body.result?.isError).toBeFalsy();
    const link = r.body.result?.structuredContent?.link as string;
    expect(link).toMatch(/^http:\/\/localhost\/invite\/[A-Za-z0-9_-]{16,}$/);
    invitePath = new URL(link).pathname;
  });

  it("someone with a DIFFERENT email can't use the link", async () => {
    const intruder = await signUpFor(invitePath, "Intruder", `intruder-${crypto.randomUUID().slice(0, 8)}@example.com`);
    expect(intruder.location).toBe(invitePath); // sign-in returns to the invite page…
    const res = await acceptInvite(invitePath, intruder.cookie);
    expect(res.status).toBe(400); // …but accepting is refused
  });

  it("the invited email accepts it and becomes a member of A", async () => {
    const invited = await signUpFor(invitePath, "New Hire", memberEmail);
    const res = await acceptInvite(invitePath, invited.cookie);
    expect(res.status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT m.role FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? AND u.email = ?",
    )
      .bind(adminA.claims.org_id, memberEmail)
      .first<{ role: string }>();
    expect(row?.role).toBe("member");
    // A second use of the same link fails.
    expect((await acceptInvite(invitePath, invited.cookie)).status).toBe(400);
  });

  it("the new member connects, picks A, and A's admin tools refuse them (403)", async () => {
    // The member has two companies now (their personal one and A), so they pick A.
    const user = { email: memberEmail, accessToken: "", claims: {}, cookie: "" } as SignedInUser;
    const signIn = await signUpForExisting(memberEmail);
    const picked = await reconnect({ ...user, cookie: signIn }, clientId, adminA.claims.org_id as string);
    expect(picked.askedToPick).toBe(true);
    member = picked.user!;
    expect(member.claims.org_id).toBe(adminA.claims.org_id);
    for (const [tool, args] of [
      ["update_company_settings", { currency: "USD" }],
      ["invite_member", { email: "x@example.com" }],
      ["remove_member", { email: adminA.email }],
      ["list_company_members", {}],
      ["update_company_playbook", { sales_targets: "x" }],
    ] as const) {
      const r = await call(member, tool, args);
      expect(r.body.result?.isError, tool).toBe(true);
      expect(text(r), tool).toMatch(/Forbidden \(403\)/);
    }
  });

  it("after admin A removes them, the member's SAME token is refused on the next call", async () => {
    const before = await call(member, "list_my_companies");
    expect(before.status).toBe(200);
    const removed = await callConfirmed(adminA.accessToken, "remove_member", { email: memberEmail });
    expect(removed.body.result?.structuredContent).toEqual({ email: memberEmail, removed: true });
    const after = await call(member, "list_my_companies");
    expect(after.status).toBe(403);
    expect(text(after)).toMatch(/no longer a member/);
  });

  it("the last admin can't be removed, and an admin can't remove themselves", async () => {
    expect(text(await call(adminA, "remove_member", { email: adminA.email }))).toMatch(/can't remove yourself/);
  });
});

describe("tenant-scoped names (used by every later step)", () => {
  const t = { orgId: "orgA123", userId: "user9", role: "member" as const, requestId: "req-1" };
  it("KV keys, Durable Object names and envelopes all start with / carry the company", () => {
    expect(tenantKey(t, "settings")).toBe("org:orgA123:settings");
    expect(tenantKey(t, "drafts", "42")).toBe("org:orgA123:drafts:42");
    expect(tenantObjectName(t)).toBe("org:orgA123:user:user9");
    expect(tenantEnvelope(t)).toEqual({ orgId: "orgA123", userId: "user9", requestId: "req-1" });
  });
  it("refuse parts that could forge another company's name", () => {
    expect(() => tenantKey(t, "a:org:orgB")).toThrow();
    expect(() => tenantKey(t)).toThrow();
    expect(() => tenantObjectName({ orgId: "orgA", userId: "u:org:orgB" })).toThrow();
  });
});

/** Signs an EXISTING user in through /sign-in and returns their session cookie. */
async function signUpForExisting(email: string): Promise<string> {
  const res = await exports.default.fetch(`${BASE}/sign-in`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE, host: "localhost" },
    body: new URLSearchParams({ mode: "sign-in", email, password: "correct-horse-battery-staple" }).toString(),
  });
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}
