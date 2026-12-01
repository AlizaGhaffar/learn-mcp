import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { mcp } from "./helpers";

describe("tools/list", () => {
  it("exposes exactly greet and get_time, both read-only", async () => {
    const { status, body } = await mcp("tools/list");
    expect(status).toBe(200);
    const tools = body.result?.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[];
    expect(tools.map((t) => t.name).sort()).toEqual(["get_time", "greet"]);
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
  });
});

describe("greet", () => {
  it("greets by name with structured content", async () => {
    const { body } = await mcp("tools/call", { name: "greet", arguments: { name: "Ayesha" } });
    expect(body.result?.isError).toBeFalsy();
    expect(body.result?.structuredContent).toEqual({ greeting: "Hello, Ayesha! Welcome to Stockroom." });
  });

  it("rejects an empty name instead of greeting nobody", async () => {
    const { body } = await mcp("tools/call", { name: "greet", arguments: { name: "   " } });
    // Invalid input comes back as a tool error (or protocol error), never a greeting.
    const failed = body.error !== undefined || body.result?.isError === true;
    expect(failed).toBe(true);
  });
});

describe("get_time", () => {
  it("defaults to UTC", async () => {
    const { body } = await mcp("tools/call", { name: "get_time", arguments: {} });
    expect(body.result?.structuredContent?.timezone).toBe("UTC");
    expect(Date.parse(body.result?.structuredContent?.iso)).not.toBeNaN();
  });

  it("formats a real IANA timezone", async () => {
    const { body } = await mcp("tools/call", { name: "get_time", arguments: { timezone: "Asia/Karachi" } });
    expect(body.result?.isError).toBeFalsy();
    expect(body.result?.structuredContent?.timezone).toBe("Asia/Karachi");
  });

  it("returns a recoverable error for an unknown timezone", async () => {
    const { body } = await mcp("tools/call", { name: "get_time", arguments: { timezone: "Mars/Olympus" } });
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toMatch(/not a valid IANA timezone/);
  });
});

describe("statelessness", () => {
  it("20 concurrent greet calls each get their own name back", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User${i}`);
    const replies = await Promise.all(
      names.map((name, i) => mcp("tools/call", { name: "greet", arguments: { name } }, i + 1)),
    );
    replies.forEach((r, i) => {
      expect(r.status).toBe(200);
      expect(r.body.id).toBe(i + 1);
      expect(r.body.result?.structuredContent?.greeting).toBe(`Hello, ${names[i]}! Welcome to Stockroom.`);
    });
  });
});

describe("routing", () => {
  it("returns 404 for unknown paths", async () => {
    const res = await exports.default.fetch("https://example.com/nope");
    expect(res.status).toBe(404);
  });
});
