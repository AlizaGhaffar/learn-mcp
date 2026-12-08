/**
 * Step 15 — Events in the real Workers runtime: the extension advertised, events/list and
 * events/poll through /mcp with real sign-in, the company's log in a REAL Durable Object, a
 * duplicate delivery ignored, and one company never seeing another's events.
 * (Worker tests never reach Neon, so the consumer's month total comes from a stand-in.)
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { EVENTS_EXTENSION, type EventDeps, type StoredEvent, orderEventId, orderMessage, processEventMessage } from "../../src/events";
import { companyStateFor } from "../../src/user-state";
import { mcp } from "../../test/helpers";
import { type SignedInUser, connectNewUser, registerClient } from "../../test/oauth";

const org = (u: SignedInUser) => u.claims.org_id as string;
const sub = (u: SignedInUser) => u.claims.sub as string;
const log = (orgId: string) => companyStateFor(env.USER_STATE, orgId);
const poll = (u: SignedInUser, name: string, cursor: string | null) => mcp("events/poll", { name, cursor }, 1, u.accessToken);
const call = (u: SignedInUser, name: string, args: Record<string, unknown> = {}) => mcp("tools/call", { name, arguments: args }, 1, u.accessToken);

let client: string;
let alice: SignedInUser; // company A
let bob: SignedInUser; // company B
beforeAll(async () => {
  client = await registerClient();
  alice = await connectNewUser(client, "AliceEvents");
  bob = await connectNewUser(client, "BobEvents");
}, 60_000);

const event = (orgId: string, ref: string): StoredEvent => ({
  eventId: orderEventId(orgId, ref),
  name: "order.created",
  timestamp: "2026-12-08T10:00:00.000Z",
  data: { order_ref: ref, total: "2400.00", currency: "PKR", customer: "Quetta Mart" },
});

describe("the Events extension at the front door", () => {
  it("is advertised in server/discover, and events/list describes both events (poll delivery)", async () => {
    const d = await mcp("server/discover", {}, 1, alice.accessToken);
    expect(d.body.result?.capabilities?.extensions).toHaveProperty([EVENTS_EXTENSION]);
    const l = await mcp("events/list", {}, 1, alice.accessToken);
    expect((l.body.result?.events as { name: string; delivery: string[] }[]).map((e) => [e.name, e.delivery])).toEqual([
      ["order.created", ["poll"]],
      ["sales.threshold_reached", ["poll"]],
    ]);
  });

  it("an unknown event is 'not found'; push and webhook say 'unsupported'", async () => {
    expect((await poll(alice, "customer.deleted", null)).body.error?.code).toBe(-32023);
    expect((await mcp("events/stream", { name: "order.created" }, 1, alice.accessToken)).body.error?.code).toBe(-32026);
    expect((await mcp("events/subscribe", { name: "order.created" }, 1, alice.accessToken)).body.error?.code).toBe(-32026);
  });

  it("needs sign-in like every other call", async () => {
    expect((await mcp("events/poll", { name: "order.created", cursor: null }, 1, undefined)).status).toBe(401);
  });
});

describe("DEDUPLICATION: a second delivery of the same event is ignored", () => {
  it("the log keeps one copy, and a poll returns it once", async () => {
    const start = (await poll(alice, "order.created", null)).body.result?.cursor as string; // "from now"
    expect(await log(org(alice)).appendEvent(event(org(alice), "SO-DUP-1"))).toBe("added");
    expect(await log(org(alice)).appendEvent(event(org(alice), "SO-DUP-1"))).toBe("duplicate");
    const page = (await poll(alice, "order.created", start)).body.result!;
    expect((page.events as StoredEvent[]).map((e) => e.data.order_ref)).toEqual(["SO-DUP-1"]);
    // Polling again from the new cursor gives nothing new.
    expect((await poll(alice, "order.created", page.cursor as string)).body.result?.events).toEqual([]);
  });

  it("a queue message processed twice (at-least-once) records each event once; the threshold is sent once a month", async () => {
    const orgId = org(alice);
    const deps: EventDeps = {
      roleIn: async () => "admin",
      companyLog: (o) => log(o),
      withCompanyDb: async () => ({ total: "900000.00", threshold: "500000.00" }) as never, // above the threshold
    };
    const msg = orderMessage({ orgId, userId: sub(alice), requestId: "r" }, { order_ref: "SO-Q-1", total: "100.00", currency: "PKR", customer: "Shop", date: "2026-12-08" });
    const first = await processEventMessage(deps, msg);
    expect(first.added).toHaveLength(2); // order.created + sales.threshold_reached
    expect((await processEventMessage(deps, msg)).added).toEqual([]); // the retry: copies only
    const next = orderMessage({ orgId, userId: sub(alice), requestId: "r" }, { order_ref: "SO-Q-2", total: "100.00", currency: "PKR", customer: "Shop", date: "2026-12-09" });
    expect((await processEventMessage(deps, next)).added).toEqual([orderEventId(orgId, "SO-Q-2")]); // no second threshold event
    expect(await log(orgId).lastThreshold()).toEqual({ month: "2026-12", threshold: "500000.00" });
  });

  it("AUTHORITY: a message for a user who was removed since the order is refused, nothing is written", async () => {
    const deps: EventDeps = { roleIn: async () => null, companyLog: (o) => log(o), withCompanyDb: async () => ({}) as never };
    const msg = orderMessage({ orgId: org(alice), userId: "gone", requestId: "r" }, { order_ref: "SO-GONE", total: "1.00", currency: "PKR", customer: "X", date: "2026-12-08" });
    expect(await processEventMessage(deps, msg)).toEqual({ outcome: "refused", added: [] });
  });
});

describe("TENANT ISOLATION: one company never receives another company's events", () => {
  it("B's poll and B's list_recent_events never show A's event; A sees it", async () => {
    const bStart = (await poll(bob, "order.created", "c0")).body.result?.cursor;
    await log(org(alice)).appendEvent(event(org(alice), "SO-ONLY-A"));
    const fromB = (await poll(bob, "order.created", "c0")).body.result!;
    expect(JSON.stringify(fromB.events)).not.toContain("SO-ONLY-A");
    expect(fromB.cursor).toBe(bStart); // B's own log didn't move
    const bList = await call(bob, "list_recent_events", { limit: 20 });
    expect(JSON.stringify(bList.body.result)).not.toContain("SO-ONLY-A");
    const aList = await call(alice, "list_recent_events", { limit: 20 });
    expect(aList.body.result?.content?.[0]?.text).toContain("SO-ONLY-A");
  });

  it("subscriptions are per user: turning events off for A changes nothing for B", async () => {
    await log(org(bob)).appendEvent(event(org(bob), "SO-B-1"));
    await call(alice, "subscribe_events", { events: [] });
    expect((await call(alice, "list_recent_events", {})).body.result?.content?.[0]?.text).toMatch(/turned events off/);
    expect((await call(bob, "list_recent_events", {})).body.result?.content?.[0]?.text).toContain("SO-B-1");
    await call(alice, "subscribe_events", { events: ["order.created", "sales.threshold_reached"] });
  });
});
