import { EVENT_DESCRIPTORS, isEventName } from "./events";
import type { RpcRequest } from "./tasks";
import type { EventPage } from "./user-state";

/**
 * Step 15: events/list and events/poll, answered in the Worker after the auth gate (the MCP SDK
 * has no Events support yet). The log read is ALWAYS the caller's own company's, chosen from the
 * verified token; the cursor is only a position in that log, so it can't point anywhere else.
 *
 * Push (events/stream) needs a held-open stream and webhooks need stored callback URLs and
 * secrets; this stateless JSON server offers poll only, and says so in events/list.
 */
export interface EventRpcDeps {
  readEvents: (after: number | null, names: readonly string[], max: number) => Promise<EventPage>;
}

type Json = Record<string, unknown>;
const reply = (id: RpcRequest["id"], result: Json) => ({ jsonrpc: "2.0", id: id ?? null, result });
const fail = (id: RpcRequest["id"], code: number, message: string, data?: Json) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: data ? { code, message, data } : { code, message },
});

/** How long a client should wait before polling again when nothing is waiting. */
export const NEXT_POLL_MS = 15_000;

export async function handleEventRpc(msg: RpcRequest, deps: EventRpcDeps): Promise<Json | null> {
  if (!msg.method.startsWith("events/")) return null;
  if (msg.method === "events/list") return reply(msg.id, { resultType: "complete", events: EVENT_DESCRIPTORS });
  if (msg.method !== "events/poll") {
    // events/stream (push) and events/subscribe / events/unsubscribe (webhook)
    return fail(msg.id, -32026, "Unsupported: this server delivers events by poll only (events/poll).", { feature: "delivery", supported: ["poll"] });
  }
  const p = msg.params ?? {};
  if (!isEventName(p.name)) return fail(msg.id, -32023, "Event not found", { kind: "event" });
  const cursor = p.cursor ?? null;
  if (cursor !== null && (typeof cursor !== "string" || !/^c\d{1,12}$/.test(cursor))) return fail(msg.id, -32602, "Invalid cursor");
  const max = p.maxEvents === undefined ? 50 : Number(p.maxEvents);
  if (!Number.isInteger(max) || max < 1 || max > 100) return fail(msg.id, -32602, "maxEvents must be 1 to 100");
  const page = await deps.readEvents(cursor === null ? null : Number(cursor.slice(1)), [p.name], max);
  return reply(msg.id, {
    resultType: "complete",
    events: page.events,
    cursor: `c${page.cursor}`,
    truncated: page.truncated,
    hasMore: page.hasMore,
    nextPollMs: NEXT_POLL_MS,
  });
}
