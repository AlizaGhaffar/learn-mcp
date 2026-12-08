/**
 * The purchase-order draft lives in one Durable Object per user (org:<orgId>:user:<userId>):
 * strongly consistent, private to that user, gone after 24 hours. These tests drive the object
 * directly and through the MCP tools that need no database.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DRAFT_LIMITS, userStateFor } from "../src/user-state";
import { mcp } from "./helpers";
import { connectNewUser, registerClient } from "./oauth";

const draftOf = (orgId: string, userId: string) => userStateFor(env.USER_STATE, { orgId, userId });

describe("the PO draft object", () => {
  it("adds, changes and removes lines (quantity 0 removes)", async () => {
    const d = draftOf("org_a", `u-${crypto.randomUUID()}`);
    expect((await d.setLine("PPR-A4-80", 10)).ok).toBe(true);
    expect((await d.setLine("PPR-A3-80", 3, "Before Friday")).ok).toBe(true);
    await d.setLine("PPR-A4-80", 25);
    let draft = await d.getDraft();
    expect(draft?.lines).toEqual([{ sku: "PPR-A4-80", quantity: 25 }, { sku: "PPR-A3-80", quantity: 3 }]);
    expect(draft?.notes).toBe("Before Friday");
    await d.setLine("PPR-A4-80", 0);
    draft = await d.getDraft();
    expect(draft?.lines.map((l) => l.sku)).toEqual(["PPR-A3-80"]);
  });

  it("refuses more than the line limit and too large a quantity", async () => {
    const d = draftOf("org_a", `u-${crypto.randomUUID()}`);
    for (let i = 0; i < DRAFT_LIMITS.lines; i++) expect((await d.setLine(`SKU-${i}`, 1)).ok).toBe(true);
    expect((await d.setLine("ONE-MORE", 1)).ok).toBe(false);
    expect((await d.setLine("SKU-1", DRAFT_LIMITS.maxQuantity + 1)).ok).toBe(false);
  });

  it("one submit at a time: a second beginSubmit is refused while the first holds the lock", async () => {
    const d = draftOf("org_a", `u-${crypto.randomUUID()}`);
    await d.setLine("PPR-A4-80", 5);
    const [a, b] = await Promise.all([d.beginSubmit(), d.beginSubmit()]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    const first = a.ok ? a : b.ok ? b : null;
    await d.abortSubmit(first!.ok ? first!.submitId : "");
    // after an abort the draft is still there and can be submitted
    const again = await d.beginSubmit();
    expect(again.ok).toBe(true);
    if (again.ok) await d.finishSubmit(again.submitId);
    expect(await d.getDraft()).toBeNull();
  });

  it("an empty draft can't be submitted", async () => {
    const r = await draftOf("org_a", `u-${crypto.randomUUID()}`).beginSubmit();
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.reason).toMatch(/add_to_po_draft/);
  });

  it("drafts are per user AND per company: the same user id in another company has its own draft", async () => {
    const user = `u-${crypto.randomUUID()}`;
    await draftOf("org_a", user).setLine("PPR-A4-80", 5);
    expect(await draftOf("org_b", user).getDraft()).toBeNull();
    expect(await draftOf("org_a", `u-${crypto.randomUUID()}`).getDraft()).toBeNull();
  });
});

describe("the draft tools are private to the caller", () => {
  it("two users in different companies never see each other's draft", async () => {
    const clientId = await registerClient();
    const a = await connectNewUser(clientId, "DraftA");
    const b = await connectNewUser(clientId, "DraftB");
    await draftOf(a.claims.org_id as string, a.claims.sub as string).setLine("PPR-A4-80", 12);
    // B clears "the draft": only B's own (empty) draft is touched.
    const r = (await mcp("tools/call", { name: "clear_po_draft", arguments: {} }, 1, b.accessToken)).body.result;
    expect(r?.isError).toBeFalsy();
    expect((await draftOf(a.claims.org_id as string, a.claims.sub as string).getDraft())?.lines).toEqual([{ sku: "PPR-A4-80", quantity: 12 }]);
  }, 60_000);
});
