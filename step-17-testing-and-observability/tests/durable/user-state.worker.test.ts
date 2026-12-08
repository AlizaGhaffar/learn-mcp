/**
 * Step 11 (Workers runtime, real Durable Objects): the per-user draft order and rate limit.
 * Part 1 talks to the UserState object directly; part 2 goes through /mcp with a real
 * OAuth sign-in, the way a client does. Orders in Neon are not reachable from this test
 * pool, so the "save" step of submit is a function the test controls.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { submitDraft } from "../../src/draft";
import { ToolInputError } from "../../src/orders";
import { tenantObjectName } from "../../src/tenant-keys";
import { DRAFT_LIMITS, DRAFT_TTL_MS, RATE_LIMIT, SUBMIT_LOCK_MS, type UserState, userStateFor } from "../../src/user-state";
import { callConfirmed, mcp } from "../../test/helpers";
import { type SignedInUser, connectNewUser, registerClient } from "../../test/oauth";

const uid = () => crypto.randomUUID();
/** A brand-new user in a brand-new company, so tests never share an object. */
const who = () => ({ orgId: `org-${uid()}`, userId: `user-${uid()}` });
const stubFor = (t: { orgId: string; userId: string }) => userStateFor(env.USER_STATE, t);
/** addLine returns { ok, draft } or { ok: false, reason }; most tests only want the draft. */
const add = async (t: { orgId: string; userId: string }, product: string, quantity: number, customer?: string) => {
  const r = await stubFor(t).addLine(product, quantity, customer);
  if (!r.ok) throw new Error(r.reason);
  return r.draft;
};

describe("naming: one object per user, from the verified company and user", () => {
  it("the name is org:<orgId>:user:<userId>", () => {
    expect(tenantObjectName({ orgId: "o1", userId: "u1" })).toBe("org:o1:user:u1");
  });

  it("two users with the SAME user id in different companies never share an object", async () => {
    const a = { orgId: `org-${uid()}`, userId: "same-user" };
    const b = { orgId: `org-${uid()}`, userId: "same-user" };
    await add(a, "Sugar 5kg", 3, "Quetta Mart");
    expect(await stubFor(b).getDraft()).toBeNull();
    expect((await stubFor(a).getDraft())?.lines).toEqual([{ product: "Sugar 5kg", quantity: 3 }]);
  });

  it("a name can't be forged with ':' or other separators in an id", () => {
    expect(() => tenantObjectName({ orgId: "o1:user:victim", userId: "u" })).toThrow();
    expect(() => tenantObjectName({ orgId: "o", userId: "u/../x" })).toThrow();
  });

  it("the same user reaches the same object every time (a new stub, same state)", async () => {
    const t = who();
    await add(t, "Cooking Oil 5L", 2, "Karachi Foods");
    expect((await stubFor(t).getDraft())?.customer).toBe("Karachi Foods");
  });
});

describe("the draft order", () => {
  it("is empty at first, then grows line by line", async () => {
    const t = who();
    expect(await stubFor(t).getDraft()).toBeNull();
    await add(t, "Sugar 5kg", 1, "Quetta Mart");
    const d = await add(t, "Cooking Oil 5L", 2);
    expect(d.customer).toBe("Quetta Mart"); // set once, kept
    expect(d.lines.map((l) => l.product)).toEqual(["Sugar 5kg", "Cooking Oil 5L"]);
  });

  it("adding a product again sets its quantity (so a retried call changes nothing), ignoring case", async () => {
    const t = who();
    await add(t, "Sugar 5kg", 1);
    await add(t, "sugar 5KG", 4);
    const d = await add(t, "Sugar 5kg", 4);
    expect(d.lines).toEqual([{ product: "Sugar 5kg", quantity: 4 }]);
  });

  it("refuses bad quantities, long text and a 21st product", async () => {
    const t = who();
    const reason = async (p: string, q: number, c?: string) => {
      const r = await stubFor(t).addLine(p, q, c);
      return r.ok ? "accepted" : r.reason;
    };
    for (const q of [0, -1, 1.5, DRAFT_LIMITS.maxQuantity + 1]) expect(await reason("Sugar 5kg", q)).toMatch(/whole number/);
    expect(await reason("x".repeat(DRAFT_LIMITS.textLength + 1), 1)).toMatch(/characters/);
    expect(await reason("Sugar 5kg", 1, "")).toMatch(/customer/i);
    for (let i = 0; i < DRAFT_LIMITS.lines; i++) await add(t, `Product ${i}`, 1);
    expect(await reason("One too many", 1)).toMatch(/at most 20/);
    // a rejected add changes nothing
    expect((await stubFor(t).getDraft())?.lines).toHaveLength(DRAFT_LIMITS.lines);
  });

  it("clearing removes the draft", async () => {
    const t = who();
    await add(t, "Sugar 5kg", 1, "Quetta Mart");
    await stubFor(t).clearDraft();
    expect(await stubFor(t).getDraft()).toBeNull();
  });
});

describe("the per-user rate limit (20 write calls a minute)", () => {
  it("allows 20 calls, then refuses the 21st and says how long to wait", async () => {
    const t = who();
    const now = 1_000_000;
    for (let i = 0; i < RATE_LIMIT.max; i++) expect((await stubFor(t).checkRate(now + i)).allowed).toBe(true);
    const r = await stubFor(t).checkRate(now + 25_000);
    expect(r.allowed).toBe(false);
    // the first call (at `now`) leaves the window 60 s after it: 35 s from now
    expect(r).toEqual({ allowed: false, retryAfterSeconds: 35 });
  });

  it("allows again once the oldest calls have left the minute (sliding window)", async () => {
    const t = who();
    const now = 5_000_000;
    for (let i = 0; i < RATE_LIMIT.max; i++) await stubFor(t).checkRate(now);
    expect((await stubFor(t).checkRate(now + 59_999)).allowed).toBe(false);
    expect((await stubFor(t).checkRate(now + 60_000)).allowed).toBe(true);
  });

  it("is per user: one user hitting the limit doesn't slow another, even in the same company", async () => {
    const org = `org-${uid()}`;
    const a = { orgId: org, userId: `user-${uid()}` };
    const b = { orgId: org, userId: `user-${uid()}` };
    for (let i = 0; i < RATE_LIMIT.max; i++) await stubFor(a).checkRate(1);
    expect((await stubFor(a).checkRate(2)).allowed).toBe(false);
    expect((await stubFor(b).checkRate(2)).allowed).toBe(true);
  });

  it("is EXACT under parallel calls: 40 at once let exactly 20 through", async () => {
    const t = who();
    const now = Date.now();
    const results = await Promise.all(Array.from({ length: 40 }, () => stubFor(t).checkRate(now)));
    expect(results.filter((r) => r.allowed)).toHaveLength(RATE_LIMIT.max);
    expect(results.filter((r) => !r.allowed)).toHaveLength(40 - RATE_LIMIT.max);
  });

  it("never reports a wait of 0 seconds", async () => {
    const t = who();
    for (let i = 0; i < RATE_LIMIT.max; i++) await stubFor(t).checkRate(0);
    const r = await stubFor(t).checkRate(59_999);
    expect(r.allowed === false && r.retryAfterSeconds).toBe(1);
  });
});

describe("submitting: the draft is cleared only after the order is saved", () => {
  it("refuses an empty draft and a draft without a customer", async () => {
    const t = who();
    await expect(submitDraft(stubFor(t), async () => "saved")).rejects.toThrow(/draft is empty/);
    await add(t, "Sugar 5kg", 1);
    await expect(submitDraft(stubFor(t), async () => "saved")).rejects.toThrow(/no customer/);
  });

  it("saves, then clears the draft", async () => {
    const t = who();
    await add(t, "Sugar 5kg", 2, "Quetta Mart");
    let seen: unknown;
    const out = await submitDraft(stubFor(t), async (draft) => {
      seen = { customer: draft.customer, lines: draft.lines };
      return "ORDER-1";
    });
    expect(out).toBe("ORDER-1");
    expect(seen).toEqual({ customer: "Quetta Mart", lines: [{ product: "Sugar 5kg", quantity: 2 }] });
    expect(await stubFor(t).getDraft()).toBeNull();
  });

  it("if saving FAILS the draft stays and the lock is released, so the user can try again", async () => {
    const t = who();
    await add(t, "Sugar 5kg", 2, "Nobody Ltd");
    await expect(
      submitDraft(stubFor(t), async () => {
        throw new ToolInputError("Customer not found");
      }),
    ).rejects.toThrow(/Customer not found/);
    expect((await stubFor(t).getDraft())?.lines).toHaveLength(1);
    // and a retry is allowed straight away
    expect(await submitDraft(stubFor(t), async () => "ok")).toBe("ok");
  });

  it("two submits at once save ONE order, the other is refused", async () => {
    const t = who();
    await add(t, "Sugar 5kg", 1, "Quetta Mart");
    let saves = 0;
    const slowSave = async () => {
      saves++;
      await new Promise((r) => setTimeout(r, 50));
      return "ORDER";
    };
    const results = await Promise.allSettled([submitDraft(stubFor(t), slowSave), submitDraft(stubFor(t), slowSave)]);
    expect(saves).toBe(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(String(refused.reason)).toMatch(/already being submitted|draft is empty/);
  });

  it("a submit that never finished stops blocking after a minute", async () => {
    const t = who();
    await add(t, "Sugar 5kg", 1, "Quetta Mart");
    const first = await stubFor(t).beginSubmit(1_000);
    expect(first.ok).toBe(true);
    expect((await stubFor(t).beginSubmit(1_000 + SUBMIT_LOCK_MS - 1)).ok).toBe(false);
    expect((await stubFor(t).beginSubmit(1_000 + SUBMIT_LOCK_MS)).ok).toBe(true);
  });

  it("a stale finish (wrong id) can't clear someone else's draft", async () => {
    const t = who();
    await add(t, "Sugar 5kg", 1, "Quetta Mart");
    await stubFor(t).beginSubmit(1);
    await stubFor(t).finishSubmit("not-the-lock");
    expect(await stubFor(t).getDraft()).not.toBeNull();
  });
});

describe("the alarm clears a draft nobody touched for a day", () => {
  it("adding a line sets an alarm 24 hours ahead", async () => {
    const t = who();
    const before = Date.now();
    await add(t, "Sugar 5kg", 1, "Quetta Mart");
    const alarm = await runInDurableObject(stubFor(t), (_i, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThanOrEqual(before + DRAFT_TTL_MS);
    expect(alarm).toBeLessThan(before + DRAFT_TTL_MS + 5_000);
  });

  it("when the alarm fires on a stale draft, the draft is gone", async () => {
    const t = who();
    await add(t, "Sugar 5kg", 1, "Quetta Mart");
    // pretend the draft was last touched two days ago
    await runInDurableObject(stubFor(t), async (_i, state) => {
      const d = (await state.storage.get<{ updatedAt: number }>("draft"))!;
      await state.storage.put("draft", { ...d, updatedAt: Date.now() - 2 * DRAFT_TTL_MS });
    });
    expect(await runDurableObjectAlarm(stubFor(t))).toBe(true);
    expect(await stubFor(t).getDraft()).toBeNull();
  });

  it("when the alarm fires on a draft that was touched since, the draft stays and the alarm moves", async () => {
    const t = who();
    await add(t, "Sugar 5kg", 1, "Quetta Mart");
    expect(await runDurableObjectAlarm(stubFor(t))).toBe(true);
    expect(await stubFor(t).getDraft()).not.toBeNull();
    expect(await runInDurableObject(stubFor(t), (_i, state) => state.storage.getAlarm())).not.toBeNull();
  });
});

// ---------------------------------------------------------------- through /mcp

type Reply = Awaited<ReturnType<typeof mcp>>;
const call = (user: SignedInUser, name: string, args: Record<string, unknown> = {}): Promise<Reply> =>
  mcp("tools/call", { name, arguments: args }, 1, user.accessToken);
const text = (r: Reply) => String(r.body.result?.content?.[0]?.text ?? r.body.error?.message ?? "");

let ayesha: SignedInUser;
let bilal: SignedInUser;
beforeAll(async () => {
  const client = await registerClient();
  ayesha = await connectNewUser(client, "Ayesha");
  bilal = await connectNewUser(client, "Bilal");
}, 60_000);

describe("through /mcp: a draft built over several separate requests", () => {
  it("add, add, view: the draft survives between messages (the handler itself keeps nothing)", async () => {
    expect(text(await call(ayesha, "view_draft"))).toBe("Your draft order is empty.");
    const a = await call(ayesha, "add_to_draft", { product: "Sugar 5kg", quantity: 2, customer: "Quetta Mart" });
    expect(text(a)).toContain("Draft order for Quetta Mart");
    await call(ayesha, "add_to_draft", { product: "Cooking Oil 5L", quantity: 1 });
    const v = await call(ayesha, "view_draft");
    expect(text(v)).toContain("2 x Sugar 5kg");
    expect(text(v)).toContain("1 x Cooking Oil 5L");
    expect((v.body.result?.structuredContent?.draft as { lines: unknown[] }).lines).toHaveLength(2);
  });

  it("TENANT ISOLATION: another user (another company) sees an empty draft, and can't touch Ayesha's", async () => {
    expect(text(await call(bilal, "view_draft"))).toBe("Your draft order is empty.");
    await call(bilal, "add_to_draft", { product: "Basmati Rice 5kg", quantity: 9, customer: "Lahore Traders" });
    const mine = text(await call(ayesha, "view_draft"));
    expect(mine).not.toContain("Basmati");
    expect(mine).not.toContain("Lahore Traders");
    await callConfirmed(bilal.accessToken, "clear_draft");
    expect(text(await call(ayesha, "view_draft"))).toContain("Quetta Mart"); // still there
  });

  it("no tool takes a company or user: an extra org_id / user_id argument changes nothing", async () => {
    const r = await call(bilal, "add_to_draft", { product: "Sugar 5kg", quantity: 1, org_id: ayesha.claims.org_id, userId: ayesha.claims.sub });
    expect(r.body.result?.isError).toBeFalsy();
    expect(text(await call(ayesha, "view_draft"))).not.toContain("1 x Sugar 5kg"); // hers is 2
    await callConfirmed(bilal.accessToken, "clear_draft");
  });

  it("bad input gets a recoverable message, not a crash", async () => {
    const r = await call(ayesha, "add_to_draft", { product: "Sugar 5kg", quantity: 0 });
    expect(r.body.result?.isError ?? !!r.body.error).toBe(true);
  });

  it("submit with no customer or an empty draft says what to do next (no database needed)", async () => {
    await callConfirmed(bilal.accessToken, "clear_draft");
    const empty = await call(bilal, "submit_draft");
    expect(empty.body.result?.isError).toBe(true);
    expect(text(empty)).toMatch(/draft is empty/);
    await call(bilal, "add_to_draft", { product: "Sugar 5kg", quantity: 1 });
    expect(text(await call(bilal, "submit_draft"))).toMatch(/no customer/);
    await callConfirmed(bilal.accessToken, "clear_draft");
  });
});

describe("through /mcp: the rate limit on write tools", () => {
  it("the 21st write call in a minute is refused with a wait time the model can act on", async () => {
    const user = await connectNewUser(await registerClient(), "Hammer");
    for (let i = 0; i < RATE_LIMIT.max; i++) {
      const ok = await call(user, "clear_draft");
      expect(ok.body.result?.isError, `call ${i + 1}`).toBeFalsy();
    }
    const limited = await call(user, "clear_draft");
    expect(limited.body.result?.isError).toBe(true);
    expect(text(limited)).toMatch(/Rate limit: at most 20 write calls per minute\. Wait \d+ seconds/);
    const sc = limited.body.result?.structuredContent as { rate_limited: boolean; retry_after_seconds: number };
    expect(sc.rate_limited).toBe(true);
    expect(sc.retry_after_seconds).toBeGreaterThanOrEqual(1);
    expect(sc.retry_after_seconds).toBeLessThanOrEqual(60);
    // every other write tool is behind the same gate, before its role or data checks
    for (const [tool, args] of [
      ["add_to_draft", { product: "Sugar 5kg", quantity: 1 }],
      ["create_order", { customer: "X", items: [{ product: "Y", quantity: 1 }] }],
      ["update_company_settings", { currency: "USD" }],
      ["update_company_playbook", { sales_targets: "x" }],
      ["invite_member", { email: "a@example.com" }],
      ["remove_member", { email: "a@example.com" }],
      ["submit_draft", {}],
    ] as const) {
      expect(text(await call(user, tool, args)), tool).toMatch(/Rate limit/);
    }
    // reads are not limited
    expect(text(await call(user, "view_draft"))).not.toMatch(/Rate limit/);
  }, 60_000);

  it("the limit is per user: someone else is unaffected", async () => {
    expect((await call(ayesha, "clear_draft")).body.result?.isError).toBeFalsy();
  });
});
