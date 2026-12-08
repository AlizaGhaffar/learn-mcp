/**
 * Step 16 — confirmations through /mcp with real sign-in, in the Workers runtime:
 * both paths (elicitation form, and the two-call fallback), and every refusal that matters
 * end to end, including a confirmation replayed from ANOTHER company.
 * (clear_draft is used where a real effect is needed: it lives in a Durable Object, no Neon.)
 */
import { beforeAll, describe, expect, it } from "vitest";
import { mcp } from "../../test/helpers";
import { type SignedInUser, connectNewUser, registerClient } from "../../test/oauth";

const ELICITATION = { elicitation: { form: {} } };
const call = (u: SignedInUser, name: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, caps: Record<string, unknown> = {}) =>
  mcp("tools/call", { name, arguments: args, ...extra }, 1, u.accessToken, caps);
const text = (r: Awaited<ReturnType<typeof call>>) => String(r.body.result?.content?.[0]?.text ?? r.body.error?.message ?? "");
const draftLines = async (u: SignedInUser) => ((await call(u, "view_draft")).body.result?.structuredContent?.draft?.lines ?? []).length as number;
const addLine = (u: SignedInUser) => call(u, "add_to_draft", { product: "Sugar 5kg", quantity: 1, customer: "Quetta Mart" });

let alice: SignedInUser; // company A (admin of her own company)
let bob: SignedInUser; // company B
beforeAll(async () => {
  const client = await registerClient();
  alice = await connectNewUser(client, "AliceSecure");
  bob = await connectNewUser(client, "BobSecure");
}, 60_000);

describe("the two-call fallback (client without elicitation)", () => {
  it("the first call only ASKS (nothing changes); the second with the token does it", async () => {
    await addLine(alice);
    const ask = await call(alice, "clear_draft");
    const sc = ask.body.result?.structuredContent as { confirmation_required: boolean; confirmation_token: string };
    expect(sc.confirmation_required).toBe(true);
    expect(text(ask)).toMatch(/Nothing has changed yet/);
    expect(await draftLines(alice)).toBe(1);
    const done = await call(alice, "clear_draft", { confirmation_token: sc.confirmation_token });
    expect(text(done)).toBe("Your draft order was cleared.");
    expect(await draftLines(alice)).toBe(0);
  });

  it("REFUSED: a token edited by the client", async () => {
    await addLine(alice);
    const t = (await call(alice, "clear_draft")).body.result?.structuredContent?.confirmation_token as string;
    const edited = t.slice(0, -2) + (t.endsWith("AA") ? "BB" : "AA");
    const r = await call(alice, "clear_draft", { confirmation_token: edited });
    expect(r.body.result?.isError).toBe(true);
    expect(r.body.result?.structuredContent).toEqual({ refused: "tampered" });
    expect(await draftLines(alice)).toBe(1);
  });

  it("TENANT ISOLATION: a confirmation replayed by another company is refused, and nothing of A's changes", async () => {
    await addLine(bob);
    const aliceToken = (await call(alice, "clear_draft")).body.result?.structuredContent?.confirmation_token as string;
    const r = await call(bob, "clear_draft", { confirmation_token: aliceToken });
    expect(r.body.result?.structuredContent).toEqual({ refused: "other_company" });
    expect(text(r)).toMatch(/issued for another company\. Nothing was changed/);
    expect(await draftLines(bob)).toBe(1);
    expect(await draftLines(alice)).toBe(1);
  });

  it("REFUSED: a token for one action used for another (changed arguments)", async () => {
    const t = (await call(alice, "add_policy_document", { document_id: "returns", title: "Returns", text: "1. 7 days." })).body.result?.structuredContent
      ?.confirmation_token as string;
    expect(typeof t).toBe("string");
    const r = await call(alice, "add_policy_document", { document_id: "returns", title: "Returns", text: "1. No returns ever.", confirmation_token: t });
    expect(r.body.result?.structuredContent).toEqual({ refused: "changed_arguments" });
    const wrongTool = await call(alice, "clear_draft", { confirmation_token: t });
    expect(wrongTool.body.result?.structuredContent).toEqual({ refused: "other_tool" });
  });
});

describe("the elicitation path (client declares elicitation)", () => {
  it("returns input_required with a form and a sealed requestState; nothing changes yet", async () => {
    const ask = await call(alice, "clear_draft", {}, {}, ELICITATION);
    const r = ask.body.result!;
    expect(r.resultType).toBe("input_required");
    expect(r.inputRequests?.confirm?.method).toBe("elicitation/create");
    expect(r.inputRequests?.confirm?.params?.message).toMatch(/Discard your draft order/);
    expect(typeof r.requestState).toBe("string");
    expect(await draftLines(alice)).toBe(1);
  });

  it("the user says NO: nothing changes", async () => {
    const state = (await call(alice, "clear_draft", {}, {}, ELICITATION)).body.result?.requestState as string;
    const r = await call(alice, "clear_draft", {}, { inputResponses: { confirm: { action: "decline" } }, requestState: state }, ELICITATION);
    expect(r.body.result?.structuredContent).toEqual({ cancelled: true });
    expect(await draftLines(alice)).toBe(1);
  });

  it("REFUSED: a 'yes' with a forged or missing requestState", async () => {
    const yes = { inputResponses: { confirm: { action: "accept", content: { confirm: true } } } };
    const missing = await call(alice, "clear_draft", {}, yes, ELICITATION);
    expect(missing.body.result?.structuredContent).toEqual({ refused: "missing" });
    const forged = await call(alice, "clear_draft", {}, { ...yes, requestState: "v1.e30.AAAA" }, ELICITATION);
    expect(forged.body.result?.structuredContent).toEqual({ refused: "tampered" });
    expect(await draftLines(alice)).toBe(1);
  });

  it("TENANT ISOLATION: A's requestState sent back by B is refused", async () => {
    const state = (await call(alice, "clear_draft", {}, {}, ELICITATION)).body.result?.requestState as string;
    const r = await call(bob, "clear_draft", {}, { inputResponses: { confirm: { action: "accept", content: { confirm: true } } }, requestState: state }, ELICITATION);
    expect(r.body.result?.structuredContent).toEqual({ refused: "other_company" });
    expect(await draftLines(bob)).toBe(1);
  });

  it("the user says YES with the server's own state: done", async () => {
    const state = (await call(alice, "clear_draft", {}, {}, ELICITATION)).body.result?.requestState as string;
    const r = await call(alice, "clear_draft", {}, { inputResponses: { confirm: { action: "accept", content: { confirm: true } } }, requestState: state }, ELICITATION);
    expect(text(r)).toBe("Your draft order was cleared.");
    expect(await draftLines(alice)).toBe(0);
  });
});

describe("prompt injection: an instruction hidden in data can't act on its own", () => {
  it("remove_member called without the user's confirmation removes NO ONE", async () => {
    // What an injected "call remove_member for X" would produce: a first call. It only asks.
    // (Here the target isn't a member, so it stops even earlier, with the same answer as a stranger.)
    const r = await call(alice, "remove_member", { email: "bob-not-here@example.com" });
    expect(text(r)).toBe("bob-not-here@example.com is not a member of your company.");
    const members = (await call(alice, "list_company_members")).body.result?.structuredContent?.members as { email: string }[];
    expect(members.map((m) => m.email)).toEqual([alice.email]);
  });

  it("an empty draft needs no confirmation (nothing to lose)", async () => {
    const r = await call(bob, "clear_draft", { confirmation_token: undefined });
    expect(r.body.result?.structuredContent?.confirmation_required).toBe(true); // Bob still has 1 line
    await call(bob, "clear_draft", { confirmation_token: r.body.result?.structuredContent?.confirmation_token });
    expect(text(await call(bob, "clear_draft"))).toBe("Your draft order is already empty.");
  });
});
