/**
 * Step 17 — spans and the per-call log line, in Node: what they record, and what they never do.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { span, withTrace } from "../../src/trace";
import { auditEntry, errorTypeOf } from "../../src/audit";

const ctx = { trace: "req-1", org: "orgA", user: "userA", tool: "create_order" };
afterEach(() => vi.restoreAllMocks());

const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);

describe("spans", () => {
  it("inside a request: one line per span, tied to the request id, company and tool", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const out = await withTrace(ctx, () => span("queue.send", async () => 42, { queue: "events" }));
    expect(out).toBe(42);
    expect(lines(log)).toEqual([{ span: "queue.send", trace: "req-1", org: "orgA", tool: "create_order", ms: expect.any(Number), ok: true, error_type: null, attrs: { queue: "events" } }]);
  });

  it("a failure is logged with its KIND only (never the message, which could hold SQL or data), and still thrown", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    class DatabaseError extends Error {
      override name = "DatabaseError";
    }
    await expect(withTrace(ctx, () => span("db.tx", async () => Promise.reject(new DatabaseError("SELECT * FROM orders WHERE email='sana@x.pk'"))))).rejects.toThrow();
    const [line] = lines(log);
    expect(line).toMatchObject({ span: "db.tx", ok: false, error_type: "DatabaseError" });
    expect(JSON.stringify(line)).not.toContain("sana@x.pk");
    expect(JSON.stringify(line)).not.toContain("SELECT");
  });

  it("nested work keeps the same trace; outside a request nothing is logged", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await withTrace(ctx, () => span("db.tx", () => span("queue.send", async () => 1)));
    expect(lines(log).map((l) => [l.span, l.trace])).toEqual([["queue.send", "req-1"], ["db.tx", "req-1"]]);
    log.mockClear();
    await span("db.tx", async () => 1);
    expect(log).not.toHaveBeenCalled();
  });
});

describe("the per-call log line", () => {
  const tenant = { orgId: "orgA", userId: "userA", role: "member" as const, requestId: "req-1" };
  it("names the kind of failure for counting: forbidden, database, refused, rate limit, protocol", () => {
    const err = (text: string) => ({ result: { isError: true, content: [{ type: "text", text }] } });
    expect(errorTypeOf(err("Forbidden (403): only company admins can..."))).toBe("forbidden");
    expect(errorTypeOf(err("The sales database couldn't complete this request right now."))).toBe("database");
    expect(errorTypeOf(err("Quantity must be at least 1."))).toBe("tool_input");
    expect(errorTypeOf({ result: { isError: true, structuredContent: { refused: "expired" } } })).toBe("refused:expired");
    expect(errorTypeOf({ error: { code: -32602 } })).toBe("protocol:-32602");
    expect(errorTypeOf({ result: {} })).toBeNull();
    expect(auditEntry(tenant, { name: "list_orders", arguments: { customer: "Quetta Mart" } }, { result: {} }, 5)).toMatchObject({ tool: "list_orders", user: "userA", ms: 5, outcome: "ok", error_type: null, arg_names: ["customer"] });
  });
});
