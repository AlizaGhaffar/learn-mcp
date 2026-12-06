import { DurableObject } from "cloudflare:workers";
import { type TenantContext, tenantObjectName } from "./tenant";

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

/** The signed-in user's object. The name comes from the verified company and user, never from tool input. */
export function userStateFor(ns: DurableObjectNamespace<UserState>, tenant: Pick<TenantContext, "orgId" | "userId">) {
  return ns.get(ns.idFromName(tenantObjectName(tenant)));
}
