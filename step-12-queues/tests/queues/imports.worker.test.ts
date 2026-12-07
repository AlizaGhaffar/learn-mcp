/**
 * Step 12 — the bulk import's Worker side, in the real Workers runtime.
 *
 * Worker tests never reach a real database (vitest.config.ts points Hyperdrive at a port
 * nothing listens on), so these cover what happens BEFORE the database: the tools' schemas
 * and annotations, who may start an import, the checks that answer at once, and how the
 * queue() handler acks or retries messages. The writes themselves are tested against real
 * Postgres in imports.db.test.ts.
 */
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../../src/index";
import { IMPORT_LIMITS, importMessages } from "../../src/imports";
import { mcp } from "../../test/helpers";
import { type SignedInUser, connectNewUser, registerClient } from "../../test/oauth";

type Tool = { name: string; inputSchema: { properties: Record<string, { maxLength?: number; format?: string }> }; annotations?: Record<string, boolean> };
type Reply = Awaited<ReturnType<typeof mcp>>;
const call = (user: SignedInUser, name: string, args: Record<string, unknown> = {}): Promise<Reply> =>
  mcp("tools/call", { name, arguments: args }, 1, user.accessToken);
const text = (r: Reply) => String(r.body.result?.content?.[0]?.text ?? r.body.error?.message ?? "");

let admin: SignedInUser;
let demoted: SignedInUser;
beforeAll(async () => {
  const client = await registerClient();
  admin = await connectNewUser(client, "Importer");
  demoted = await connectNewUser(client, "Demoted");
  // Every new user owns their own company. Demote this one in the AUTH database:
  // the server reads the role from D1 on every request, so the next call sees "member".
  await env.DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?")
    .bind(demoted.claims.org_id as string, demoted.claims.sub as string)
    .run();
}, 60_000);

describe("the two import tools", () => {
  it("are listed with tight schemas and honest annotations", async () => {
    const tools = (await mcp("tools/list", {}, 1, admin.accessToken)).body.result?.tools as Tool[];
    const bulk = tools.find((t) => t.name === "bulk_import_orders")!;
    const status = tools.find((t) => t.name === "get_import_status")!;
    expect(bulk.inputSchema.properties.csv!.maxLength).toBe(IMPORT_LIMITS.maxChars);
    expect(bulk.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(status.annotations).toMatchObject({ readOnlyHint: true });
    expect(status.inputSchema.properties.import_id!.format).toBe("uuid");
    // No tool takes a company or a user.
    for (const t of [bulk, status]) expect(Object.keys(t.inputSchema.properties).join(",")).not.toMatch(/org|user|company|tenant/i);
  });

  it("a MEMBER can't start a bulk import (403), before anything reaches the database or the queue", async () => {
    const r = await call(demoted, "bulk_import_orders", { csv: "date,customer,product,quantity\n2026-11-02,Quetta Mart,Sugar 5kg,4" });
    expect(r.body.result?.isError).toBe(true);
    expect(text(r)).toMatch(/Forbidden \(403\): only company admins can import orders in bulk/);
  });

  it("a wrong header or an empty CSV is answered at once with how to fix it", async () => {
    const r = await call(admin, "bulk_import_orders", { csv: "name,qty\nSugar,4" });
    expect(r.body.result?.isError).toBe(true);
    expect(text(r)).toMatch(/first line must be exactly: date,customer,product,quantity/);
    expect(text(await call(admin, "bulk_import_orders", { csv: "date,customer,product,quantity\n" }))).toMatch(/no orders under it/);
  });

  it("too many rows is refused with the limit, and an over-long CSV is refused by the schema", async () => {
    const rows = Array.from({ length: IMPORT_LIMITS.maxRows + 1 }, () => "2026-11-02,Q,S,1");
    expect(text(await call(admin, "bulk_import_orders", { csv: ["date,customer,product,quantity", ...rows].join("\n") }))).toMatch(/at most 1,000 per import/);
    const long = await call(admin, "bulk_import_orders", { csv: "x".repeat(IMPORT_LIMITS.maxChars + 1) });
    expect(long.body.result?.isError ?? !!long.body.error).toBe(true);
  });

  it("get_import_status refuses an id that isn't a uuid", async () => {
    const r = await call(admin, "get_import_status", { import_id: "1; DROP TABLE imports" });
    expect(r.body.result?.isError ?? !!r.body.error).toBe(true);
  });

  it("bulk_import_orders is behind the write rate limit like every other write tool", async () => {
    const user = await connectNewUser(await registerClient(), "Burst");
    for (let i = 0; i < 20; i++) await call(user, "clear_draft");
    expect(text(await call(user, "bulk_import_orders", { csv: "date,customer,product,quantity\n2026-11-02,Q,S,1" }))).toMatch(/Rate limit/);
  }, 60_000);
});

describe("the queue() consumer: ack or retry", () => {
  const run = async (queue: string, bodies: unknown[]) => {
    const batch = createMessageBatch(
      queue,
      bodies.map((body, i) => ({ id: `m${i}`, timestamp: Date.now(), attempts: 1, body })),
    );
    const ctx = createExecutionContext();
    await (worker.queue as ExportedHandlerQueueHandler<Env>)(batch, env, ctx);
    return getQueueResult(batch, ctx);
  };

  it("a message that isn't an import message is acked and dropped (retrying would never help)", async () => {
    const r = await run("order-imports-step-12", [{ hello: "world" }, "text", null]);
    expect(r.explicitAcks.sort()).toEqual(["m0", "m1", "m2"]);
    expect(r.retryMessages).toEqual([]);
  });

  it("a real batch whose database can't be reached is RETRIED with a delay, not acked (so no row is lost)", async () => {
    const [msg] = importMessages(
      { orgId: admin.claims.org_id as string, userId: admin.claims.sub as string, requestId: crypto.randomUUID() },
      crypto.randomUUID(),
      [{ row: 1, fields: ["2026-11-02", "Quetta Mart", "Sugar 5kg", "4"] }],
    );
    const r = await run("order-imports-step-12", [msg]);
    expect(r.explicitAcks).toEqual([]);
    // (The test harness records the retry but not its delay, so only the retry is checked.)
    expect(r.retryMessages.map((m) => m.msgId)).toEqual(["m0"]);
  });

  it("the dead-letter queue's consumer acks bad messages too", async () => {
    const r = await run("order-imports-dlq-step-12", [{ nope: 1 }]);
    expect(r.explicitAcks).toEqual(["m0"]);
  });
});
