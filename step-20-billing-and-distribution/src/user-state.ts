import { DurableObject } from "cloudflare:workers";
import type { PlanState } from "./billing";
import type { StoredEvent } from "./events";
import { type TenantContext, companyObjectName, tenantObjectName } from "./tenant";

/** Step 15: how many events the company's log keeps. */
export const EVENT_LOG_MAX = 200;
type LoggedEvent = StoredEvent & { seq: number };
export interface EventPage {
  events: StoredEvent[];
  cursor: number;
  hasMore: boolean;
  truncated: boolean;
}

/**
 * UserState (step 11): ONE Durable Object per signed-in user, named
 * org:<orgId>:user:<userId> from the VERIFIED token, never from tool input.
 * It holds two small things that must be exactly right and can't wait a minute
 * like Workers KV: the user's draft order, and their write-call rate limit.
 *
 * Why a Durable Object: every request for one name reaches the same object, and
 * the object handles one thing at a time while its storage reads and writes are in
 * flight, so two parallel calls can't both read a stale count. It is NOT the
 * business database (orders live in Neon) and NOT an MCP session: the /mcp handler
 * stays stateless and only looks the user's object up by name on each call.
 */

/** 20 write-tool calls per user per minute. */
export const RATE_LIMIT = { max: 20, windowMs: 60_000 } as const;
/** A draft nobody touched for a day is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** A submit that never finished (the Worker died) stops blocking a new one after this long. */
export const SUBMIT_LOCK_MS = 60_000;
export const DRAFT_LIMITS = { lines: 20, minQuantity: 1, maxQuantity: 10_000, textLength: 120 } as const;

export interface DraftLine {
  product: string;
  quantity: number;
}
export interface Draft {
  customer: string | null;
  lines: DraftLine[];
  updatedAt: number;
}
export type UsageResult = { allowed: boolean; used: number; limit: number };
export type RateResult = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number };
export type BeginSubmit = { ok: true; draft: Draft; submitId: string } | { ok: false; reason: string };

/** Bad input comes back as a result, not a thrown error: an error crossing the object's boundary is logged as a crash. */
export type AddLine = { ok: true; draft: Draft } | { ok: false; reason: string };

const clean = (text: string, what: string): string | null => {
  const t = text.trim();
  return t.length < 1 || t.length > DRAFT_LIMITS.textLength ? null : t;
};
const badText = (what: string) => `${what} must be 1 to ${DRAFT_LIMITS.textLength} characters.`;

export class UserState extends DurableObject<Env> {
  // ------------------------------------------------------------------ rate limit

  /**
   * Sliding window: remembers the time of each allowed call in the last minute.
   * `now` is a parameter so tests can move the clock; callers pass Date.now().
   */
  async checkRate(now: number = Date.now()): Promise<RateResult> {
    const recent = ((await this.ctx.storage.get<number[]>("rate")) ?? []).filter((t) => now - t < RATE_LIMIT.windowMs);
    if (recent.length >= RATE_LIMIT.max) {
      await this.ctx.storage.put("rate", recent);
      // The oldest call leaves the window first: that is when one more call fits.
      const wait = Math.ceil((recent[0]! + RATE_LIMIT.windowMs - now) / 1000);
      return { allowed: false, retryAfterSeconds: Math.max(1, wait) };
    }
    recent.push(now);
    await this.ctx.storage.put("rate", recent);
    return { allowed: true, remaining: RATE_LIMIT.max - recent.length };
  }

  // ----------------------------------------------------------------------- draft

  async getDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>("draft")) ?? null;
  }

  /** Adds a product, or sets its quantity if it is already in the draft (so a retry changes nothing). */
  async addLine(product: string, quantity: number, customer?: string, now: number = Date.now()): Promise<AddLine> {
    const name = clean(product, "The product");
    if (name === null) return { ok: false, reason: badText("The product") };
    if (!Number.isInteger(quantity) || quantity < DRAFT_LIMITS.minQuantity || quantity > DRAFT_LIMITS.maxQuantity) {
      return { ok: false, reason: `The quantity must be a whole number from ${DRAFT_LIMITS.minQuantity} to ${DRAFT_LIMITS.maxQuantity.toLocaleString("en-US")}.` };
    }
    const who = customer === undefined ? undefined : clean(customer, "The customer");
    if (who === null) return { ok: false, reason: badText("The customer") };
    const draft = (await this.getDraft()) ?? { customer: null, lines: [], updatedAt: now };
    const existing = draft.lines.find((l) => l.product.toLowerCase() === name.toLowerCase());
    if (existing) existing.quantity = quantity;
    else if (draft.lines.length >= DRAFT_LIMITS.lines) {
      return { ok: false, reason: `A draft holds at most ${DRAFT_LIMITS.lines} products. Submit it or clear it first.` };
    } else draft.lines.push({ product: name, quantity });
    if (who !== undefined) draft.customer = who;
    draft.updatedAt = now;
    await this.ctx.storage.put("draft", draft);
    // The alarm is how an untouched draft disappears (see alarm() below).
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  async clearDraft(): Promise<void> {
    await this.ctx.storage.delete(["draft", "submit"]);
    await this.ctx.storage.deleteAlarm();
  }

  // ---------------------------------------------------------------------- submit
  // Three steps so a draft is never lost and never submitted twice at the same time:
  // beginSubmit (take the lock, hand out the draft) → the order is saved in Neon →
  // finishSubmit (clear the draft). If saving fails, abortSubmit releases the lock
  // and the draft is still there.

  async beginSubmit(now: number = Date.now()): Promise<BeginSubmit> {
    const draft = await this.getDraft();
    if (!draft || draft.lines.length === 0) return { ok: false, reason: "The draft is empty. Add products with add_to_draft first." };
    if (!draft.customer) return { ok: false, reason: "The draft has no customer yet. Call add_to_draft again with the customer." };
    const lock = await this.ctx.storage.get<{ id: string; at: number }>("submit");
    if (lock && now - lock.at < SUBMIT_LOCK_MS) {
      return { ok: false, reason: "This draft is already being submitted. Wait a moment and view the draft." };
    }
    const submitId = crypto.randomUUID();
    await this.ctx.storage.put("submit", { id: submitId, at: now });
    return { ok: true, draft, submitId };
  }

  async finishSubmit(submitId: string): Promise<void> {
    const lock = await this.ctx.storage.get<{ id: string }>("submit");
    if (lock?.id === submitId) await this.clearDraft();
  }

  async abortSubmit(submitId: string): Promise<void> {
    const lock = await this.ctx.storage.get<{ id: string }>("submit");
    if (lock?.id === submitId) await this.ctx.storage.delete("submit");
  }

  // ---------------------------------------------------------------- events (step 15)
  // The COMPANY's object (named org:<orgId>:company) keeps the company's event log; each
  // USER's object keeps which events that user wants. One class, two kinds of object, both
  // named from the verified token by the tenant helpers.

  /** Adds an event unless its id is already in the log: a second delivery changes nothing. */
  async appendEvent(e: StoredEvent): Promise<"added" | "duplicate"> {
    if (await this.ctx.storage.get(`evt:${e.eventId}`)) return "duplicate";
    const seq = ((await this.ctx.storage.get<number>("event-seq")) ?? 0) + 1;
    const log = (await this.ctx.storage.get<LoggedEvent[]>("events")) ?? [];
    log.push({ ...e, seq });
    // Keep the last EVENT_LOG_MAX; an older cursor is told it missed some (truncated).
    await this.ctx.storage.put({ events: log.slice(-EVENT_LOG_MAX), "event-seq": seq, [`evt:${e.eventId}`]: true });
    return "added";
  }

  async markThreshold(month: string, threshold: string): Promise<void> {
    await this.ctx.storage.put("threshold-sent", { month, threshold });
  }

  async lastThreshold(): Promise<{ month: string; threshold: string } | null> {
    return (await this.ctx.storage.get<{ month: string; threshold: string }>("threshold-sent")) ?? null;
  }

  /**
   * Events after a cursor (the sequence number of the last one seen). A null cursor means
   * "from now": nothing old, just the current position, as events/poll defines it.
   */
  async readEvents(after: number | null, names: readonly string[], max: number): Promise<EventPage> {
    const head = (await this.ctx.storage.get<number>("event-seq")) ?? 0;
    if (after === null) return { events: [], cursor: head, hasMore: false, truncated: false };
    const log = (await this.ctx.storage.get<LoggedEvent[]>("events")) ?? [];
    const newer = log.filter((e) => e.seq > after);
    const truncated = after < head && (log[0]?.seq ?? head + 1) > after + 1;
    const wanted = newer.filter((e) => names.includes(e.name));
    const page = wanted.slice(0, max);
    // The cursor moves past everything looked at, wanted or not.
    const last = page.length < wanted.length ? page[page.length - 1]!.seq : head;
    return { events: page.map(({ seq: _seq, ...e }) => e), cursor: last, hasMore: page.length < wanted.length, truncated };
  }

  /** The last few events, newest first (for list_recent_events). */
  async recentEvents(names: readonly string[], max: number): Promise<{ events: StoredEvent[]; cursor: number }> {
    const log = (await this.ctx.storage.get<LoggedEvent[]>("events")) ?? [];
    const head = (await this.ctx.storage.get<number>("event-seq")) ?? 0;
    return { events: log.filter((e) => names.includes(e.name)).slice(-max).reverse().map(({ seq: _seq, ...e }) => e), cursor: head };
  }

  async getSubscriptions(): Promise<string[] | null> {
    return (await this.ctx.storage.get<string[]>("subscriptions")) ?? null;
  }

  async setSubscriptions(names: string[]): Promise<void> {
    await this.ctx.storage.put("subscriptions", names);
  }

  // ------------------------------------------------- step 20: plan and monthly usage
  // Used on the COMPANY object (org:<orgId>:company) only: plans and usage are per company,
  // so one company's calls never count against another's.

  async getPlan(): Promise<PlanState | null> {
    return (await this.ctx.storage.get<PlanState>("plan")) ?? null;
  }

  /**
   * Keeps the plan the webhook applied (Neon has the record). A copy that is OLDER than the
   * one already here is ignored, so two webhook deliveries racing can't undo a newer change.
   */
  async setPlan(next: PlanState): Promise<PlanState> {
    const current = await this.getPlan();
    if (current && next.eventAt < current.eventAt) return current;
    await this.ctx.storage.put("plan", next);
    return next;
  }

  async getUsage(month: string): Promise<number> {
    return (await this.ctx.storage.get<number>(`usage:${month}`)) ?? 0;
  }

  /**
   * Check AND count in one step. The object handles one call at a time while its storage
   * read and write are in flight, so twenty parallel calls are counted one after another and
   * can't all see the same "room left". `count: false` only checks (a first call that will
   * ask the user to confirm before it spends anything).
   */
  async useUnits(month: string, cost: number, limit: number, count = true): Promise<UsageResult> {
    const key = `usage:${month}`;
    const used = (await this.ctx.storage.get<number>(key)) ?? 0;
    if (used + cost > limit) return { allowed: false, used, limit };
    if (count && cost > 0) await this.ctx.storage.put(key, used + cost);
    return { allowed: true, used: count ? used + cost : used, limit };
  }

  // ----------------------------------------------------------------------- alarm

  /**
   * Cloudflare runs this when the alarm time comes, waking the object if it was asleep.
   * An object with no requests costs nothing: it is evicted from memory, its storage stays.
   */
  async alarm(): Promise<void> {
    const draft = await this.getDraft();
    if (!draft) return;
    const due = draft.updatedAt + DRAFT_TTL_MS;
    if (Date.now() >= due) await this.clearDraft();
    else await this.ctx.storage.setAlarm(due); // touched since: check again later
  }
}

/** The company's own object (its event log): org:<orgId>:company, from the verified company only. */
export function companyStateFor(ns: DurableObjectNamespace<UserState>, orgId: string) {
  return ns.get(ns.idFromName(companyObjectName(orgId)));
}

/** The signed-in user's object. The name comes from the verified company and user, never from tool input. */
export function userStateFor(ns: DurableObjectNamespace<UserState>, tenant: Pick<TenantContext, "orgId" | "userId">) {
  return ns.get(ns.idFromName(tenantObjectName(tenant)));
}
