import { beforeAll, describe, expect, it } from "vitest";
import { mcp, useToken } from "./helpers";
import { connectNewUser, registerClient } from "./oauth";

// Every /mcp call now needs a signed-in user: sign one up through the real OAuth flow.
beforeAll(async () => {
  useToken((await connectNewUser(await registerClient(), "Tester")).accessToken);
}, 30_000);

const uniqueAccount = () => `Acct ${crypto.randomUUID().slice(0, 8)}`;

async function createNote(args: Record<string, unknown>) {
  const { body } = await mcp("tools/call", { name: "create_note", arguments: args });
  return body.result?.structuredContent as { id: string; title: string };
}

describe("resources", () => {
  it("lists the note://{id} template", async () => {
    const { body } = await mcp("resources/templates/list");
    const templates = body.result?.resourceTemplates as { uriTemplate: string; mimeType?: string }[];
    expect(templates.map((t) => t.uriTemplate)).toContain("note://{id}");
  });

  it("lists a new note as a resource and reads its text", async () => {
    const account = uniqueAccount();
    const note = await createNote({ title: "Price list by Friday", body: "Ali wants the price list.", account, tags: ["pricing"] });
    const uri = `note://${note.id}`;

    const list = (await mcp("resources/list")).body.result?.resources as { uri: string; title?: string }[];
    const entry = list.find((r) => r.uri === uri);
    expect(entry?.title).toBe(`Price list by Friday [${account}]`);

    const read = (await mcp("resources/read", { uri })).body.result?.contents as { uri: string; text: string; mimeType: string }[];
    expect(read[0]?.mimeType).toBe("text/markdown");
    expect(read[0]?.text).toContain("# Price list by Friday");
    expect(read[0]?.text).toContain(`**Account:** ${account}`);
    expect(read[0]?.text).toContain("Ali wants the price list.");
  });

  it("returns a resource-not-found error for a missing or malformed note", async () => {
    for (const uri of [`note://${crypto.randomUUID()}`, "note://..%2F..%2Fsecret"]) {
      const { body } = await mcp("resources/read", { uri });
      expect(body.result).toBeUndefined();
      expect(body.error?.message).toMatch(/note|not found/i);
    }
  });
});

describe("prompts", () => {
  it("lists summarize_notes with an optional tag argument", async () => {
    const prompts = (await mcp("prompts/list")).body.result?.prompts as {
      name: string;
      arguments?: { name: string; required?: boolean }[];
    }[];
    const p = prompts.find((x) => x.name === "summarize_notes");
    expect(p).toBeDefined();
    expect(p?.arguments?.find((a) => a.name === "tag")?.required).toBeFalsy();
  });

  it("builds messages that point the model at the notes tools", async () => {
    const all = (await mcp("prompts/get", { name: "summarize_notes", arguments: {} })).body.result;
    expect(all?.messages[0].content.text).toMatch(/list_notes/);
    expect(all?.messages[0].content.text).not.toMatch(/tagged/);

    const tagged = (await mcp("prompts/get", { name: "summarize_notes", arguments: { tag: "pricing" } })).body.result;
    expect(tagged?.messages[0].content.text).toMatch(/tag "pricing"/);
  });

  it("rejects an invalid tag argument", async () => {
    const { body } = await mcp("prompts/get", { name: "summarize_notes", arguments: { tag: "Not A Tag!" } });
    expect(body.error).toBeDefined();
  });
});

// The list-changed notification is tested against a real local Worker in
// test-live/notify.test.mjs: inside this test runner every request shares one
// context, so one request may not write to another request's stream.
