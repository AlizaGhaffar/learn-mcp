import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { mcp, useToken } from "./helpers";
import { connectNewUser, registerClient } from "./oauth";

// Every /mcp call now needs a signed-in user: sign one up through the real OAuth flow.
beforeAll(async () => {
  useToken((await connectNewUser(await registerClient(), "Tester")).accessToken);
}, 30_000);

// KV storage is shared across tests in this file, so each test uses its own
// unique account name and filters by it, instead of assuming an empty store.
const uniqueAccount = () => `Acct ${crypto.randomUUID().slice(0, 8)}`;

type Tool = { name: string; description?: string; annotations?: Record<string, boolean> };

async function call(name: string, args: Record<string, unknown>) {
  return (await mcp("tools/call", { name, arguments: args })).body;
}

async function create(args: Record<string, unknown>) {
  const body = await call("create_note", args);
  expect(body.result?.isError).toBeFalsy();
  return body.result?.structuredContent as { id: string; title: string };
}

describe("tools/list", () => {
  it("exposes the four notes tools plus list_company_members, with honest annotations", async () => {
    const tools = (await mcp("tools/list")).body.result?.tools as Tool[];
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(["create_note", "delete_note", "get_note", "list_company_members", "list_notes"]);
    expect(byName.list_notes?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get_note?.annotations?.readOnlyHint).toBe(true);
    expect(byName.create_note?.annotations?.readOnlyHint).toBe(false);
    expect(byName.delete_note?.annotations?.destructiveHint).toBe(true);
    for (const t of tools) expect(t.description?.length ?? 0).toBeGreaterThan(40);
  });
});

describe("notes lifecycle", () => {
  it("create → list → get → delete → get fails", async () => {
    const account = uniqueAccount();
    const note = await create({
      title: "Wants price list by Friday",
      body: "Called Ali at Karachi Foods. He wants the new price list before Friday.",
      account,
      tags: ["pricing", "follow-up"],
    });

    const list = (await call("list_notes", { account })).result?.structuredContent;
    expect(list?.total).toBe(1);
    expect(list?.notes[0].id).toBe(note.id);
    expect(list?.notes[0]).not.toHaveProperty("body"); // summaries stay small

    const got = (await call("get_note", { id: note.id })).result;
    expect(got?.structuredContent?.body).toMatch(/Karachi Foods/);

    const del = (await call("delete_note", { id: note.id })).result;
    expect(del?.structuredContent).toEqual({ id: note.id, deleted: true });

    const again = (await call("get_note", { id: note.id })).result;
    expect(again?.isError).toBe(true);
    expect(again?.content?.[0]?.text).toMatch(/Call list_notes/);
  });

  it("filters by account (case-insensitive) and tag, newest first", async () => {
    const a = uniqueAccount();
    const b = uniqueAccount();
    const tag = `t-${crypto.randomUUID().slice(0, 8)}`;
    await create({ title: "A1", body: "x", account: a, tags: [tag] });
    await create({ title: "B1", body: "x", account: b, tags: [tag] });
    await create({ title: "A2", body: "x", account: a, tags: ["visit"] });

    const byAccount = (await call("list_notes", { account: a.toUpperCase() })).result?.structuredContent;
    expect(byAccount?.notes.map((n: { title: string }) => n.title)).toEqual(["A2", "A1"]);

    const byTag = (await call("list_notes", { tag })).result?.structuredContent;
    expect(byTag?.total).toBe(2);

    const limited = (await call("list_notes", { account: a, limit: 1 })).result?.structuredContent;
    expect(limited?.returned).toBe(1);
    expect(limited?.total).toBe(2);
  });
});

describe("input validation and errors", () => {
  const rejected = (body: { error?: unknown; result?: { isError?: boolean } }) =>
    body.error !== undefined || body.result?.isError === true;

  it("rejects a missing title, an over-long body and bad tags", async () => {
    expect(rejected(await call("create_note", { body: "no title" }))).toBe(true);
    expect(rejected(await call("create_note", { title: "t", body: "x".repeat(2001) }))).toBe(true);
    expect(rejected(await call("create_note", { title: "t", body: "b", tags: ["Has Spaces"] }))).toBe(true);
    expect(rejected(await call("create_note", { title: "t", body: "b", tags: ["a", "b", "c", "d", "e", "f"] }))).toBe(true);
  });

  it("rejects an id that is not a uuid before touching KV", async () => {
    expect(rejected(await call("get_note", { id: "../../secret" }))).toBe(true);
  });

  it("deleting a missing note is a recoverable error, not a crash", async () => {
    const r = (await call("delete_note", { id: crypto.randomUUID() })).result;
    expect(r?.isError).toBe(true);
    expect(r?.content?.[0]?.text).toMatch(/No note has id/);
  });

  it("rejects limits outside 1 to 50", async () => {
    expect(rejected(await call("list_notes", { limit: 0 }))).toBe(true);
    expect(rejected(await call("list_notes", { limit: 51 }))).toBe(true);
  });
});

describe("statelessness", () => {
  it("20 concurrent create_note calls each store and return their own note", async () => {
    const account = uniqueAccount();
    const titles = Array.from({ length: 20 }, (_, i) => `Note ${i}`);
    const replies = await Promise.all(
      titles.map((title, i) =>
        mcp("tools/call", { name: "create_note", arguments: { title, body: "b", account } }, i + 1),
      ),
    );
    replies.forEach((r, i) => expect(r.body.result?.structuredContent?.title).toBe(titles[i]));
    const list = (await call("list_notes", { account, limit: 50 })).result?.structuredContent;
    expect(list?.total).toBe(20);
  });
});

describe("routing", () => {
  it("returns 404 for unknown paths", async () => {
    const res = await exports.default.fetch("http://localhost/nope");
    expect(res.status).toBe(404);
  });
});
