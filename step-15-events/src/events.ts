import type { Sql } from "./sales";
import type { TenantEnvelope } from "./tenant-keys";

/**
 * Step 15: the MCP Events extension (io.modelcontextprotocol/events, SEP-3415), POLL delivery.
 *
 * Two events, small on purpose (ids and totals, never a customer's contact details):
 *   order.created            { order_ref, total, currency, customer }
 *   sales.threshold_reached  { month, total, threshold, currency }
 *
 *   create_order / submit_draft ──send──▶ Queue (events-step-15) ──▶ consumer
 *        (never waits for a client)                                    │ re-checks the user is still a member
 *                                                                      │ appends order.created to the COMPANY's log
 *                                                                      │ adds this month's total; above the threshold
 *                                                                      ▼ (once per month) appends sales.threshold_reached
 *   events/poll, list_recent_events ◀──────── the company's log (a Durable Object named org:<orgId>:company)
 *
 * Every event has an id built from what it is about (the order, or the month and threshold), so a
 * queue retry or a second delivery produces the SAME id and the log ignores the copy.
 * No Cloudflare imports here, so the Node tests run every piece against real Postgres.
 */

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const EVENT_NAMES = ["order.created", "sales.threshold_reached"] as const;
export type EventName = (typeof EVENT_NAMES)[number];
export const isEventName = (n: unknown): n is EventName => typeof n === "string" && (EVENT_NAMES as readonly string[]).includes(n);

/** One event, as stored and as sent (the SEP's EventOccurrence). */
export interface StoredEvent {
  eventId: string;
  name: EventName;
  timestamp: string; // ISO 8601
  data: Record<string, string>; // strings only: small, and safe to pass to and from a Durable Object
}

/** What events/list tells a client. Poll only: this server answers with JSON, never a held-open stream. */
export const EVENT_DESCRIPTORS = [
  {
    name: "order.created",
    description: "A new order was saved in your company (by create_order or submit_draft). Carries the order number, its total and the customer's name.",
    delivery: ["poll"],
    inputSchema: { type: "object", properties: {} },
    payloadSchema: {
      type: "object",
      properties: { order_ref: { type: "string" }, total: { type: "string" }, currency: { type: "string" }, customer: { type: "string" } },
      required: ["order_ref", "total", "currency", "customer"],
    },
  },
  {
    name: "sales.threshold_reached",
    description:
      "This month's sales in your company passed the company's sales threshold (update_company_settings). Sent once per month and threshold. " +
      "A good moment to start a report (generate_sales_report) or show the sales chart (get_sales_summary).",
    delivery: ["poll"],
    inputSchema: { type: "object", properties: {} },
    payloadSchema: {
      type: "object",
      properties: { month: { type: "string" }, total: { type: "string" }, threshold: { type: "string" }, currency: { type: "string" } },
      required: ["month", "total", "threshold", "currency"],
    },
  },
] as const;

// ------------------------------------------------------------- the queue message

/** Carried by every message: the tenant envelope (step 7), and the order the event is about. */
export interface EventMessage {
  v: 1;
  envelope: TenantEnvelope;
  order: { order_ref: string; total: string; currency: string; customer: string; date: string };
}

export function isEventMessage(b: unknown): b is EventMessage {
  const m = b as EventMessage | null;
  return (
    !!m &&
    m.v === 1 &&
    typeof m.envelope?.orgId === "string" &&
    typeof m.envelope?.userId === "string" &&
    typeof m.order?.order_ref === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(m.order?.date ?? "")
  );
}

export function orderMessage(envelope: TenantEnvelope, order: EventMessage["order"]): EventMessage {
  return { v: 1, envelope, order: { order_ref: order.order_ref, total: order.total, currency: order.currency, customer: order.customer, date: order.date } };
}

/** The same order always gives the same id: a retry is recognised as a copy. */
export const orderEventId = (orgId: string, orderRef: string) => `evt-order-${orgId}-${orderRef}`;
export const thresholdEventId = (orgId: string, month: string, threshold: string) => `evt-threshold-${orgId}-${month}-${threshold}`;

// --------------------------------------------------------------- the company's log

/** The company's event log (a Durable Object in the Worker; a Map in tests). */
export interface CompanyLog {
  /** Adds the event unless one with the same id is already there. */
  appendEvent(e: StoredEvent): Promise<"added" | "duplicate">;
  /** Remembers the last month and threshold an event was sent for (shown by list_recent_events). */
  markThreshold(month: string, threshold: string): Promise<void>;
}

export interface EventDeps {
  roleIn: (orgId: string, userId: string) => Promise<string | null>;
  companyLog: (orgId: string) => CompanyLog;
  /** One transaction in the company's own database (tenant router + row-level security). */
  withCompanyDb: <T>(envelope: TenantEnvelope, fn: (tx: Sql) => Promise<T>) => Promise<T>;
  now?: () => Date;
}

/** This month's sales and the company's threshold, read under the company's row-level security. */
export async function monthAndThreshold(tx: Sql, orgId: string, month: string): Promise<{ total: string; threshold: string }> {
  const from = `${month}-01`;
  const total = (
    await tx.query<{ total: string }>(
      `SELECT COALESCE(sum(i.quantity * i.unit_price), 0)::numeric(14,2)::text AS total
         FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < ($2::date + interval '1 month')`,
      [orgId, from],
    )
  ).rows[0]!.total;
  const threshold = (await tx.query<{ t: string }>("SELECT sales_threshold::text AS t FROM company_settings WHERE org_id = $1", [orgId])).rows[0]?.t ?? "0.00";
  return { total, threshold };
}

export type ProcessResult = { outcome: "dropped" | "refused" | "recorded"; added: string[] };

/**
 * The QUEUE CONSUMER for one message. Delivery is at least once, so running it twice must be
 * harmless: the ids are stable, the log ignores copies, and the threshold is marked once.
 */
export async function processEventMessage(deps: EventDeps, body: unknown): Promise<ProcessResult> {
  if (!isEventMessage(body)) return { outcome: "dropped", added: [] };
  const { envelope, order } = body;
  // Background work re-checks the user BEFORE acting: someone removed since the order was
  // saved doesn't get events written in their name.
  if ((await deps.roleIn(envelope.orgId, envelope.userId)) === null) return { outcome: "refused", added: [] };
  const log = deps.companyLog(envelope.orgId);
  const now = (deps.now?.() ?? new Date()).toISOString();
  const added: string[] = [];

  const created: StoredEvent = {
    eventId: orderEventId(envelope.orgId, order.order_ref),
    name: "order.created",
    timestamp: now,
    data: { order_ref: order.order_ref, total: order.total, currency: order.currency, customer: order.customer },
  };
  if ((await log.appendEvent(created)) === "added") added.push(created.eventId);

  const month = order.date.slice(0, 7);
  const { total, threshold } = await deps.withCompanyDb(envelope, (tx) => monthAndThreshold(tx, envelope.orgId, month));
  if (Number(threshold) > 0 && Number(total) >= Number(threshold)) {
    // The id is the month and the threshold, so this month sends it ONCE however many orders
    // follow (later ones are copies). Appended first, then remembered: a crash in between
    // just means the retry finds the copy.
    const reached: StoredEvent = {
      eventId: thresholdEventId(envelope.orgId, month, threshold),
      name: "sales.threshold_reached",
      timestamp: now,
      data: { month, total, threshold, currency: "PKR" },
    };
    if ((await log.appendEvent(reached)) === "added") added.push(reached.eventId);
    await log.markThreshold(month, threshold);
  }
  return { outcome: "recorded", added };
}
