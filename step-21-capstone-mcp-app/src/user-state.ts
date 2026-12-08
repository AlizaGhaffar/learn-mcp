import { DurableObject } from "cloudflare:workers";
import type { PlanState } from "./billing";
import { type TenantContext, companyObjectName, tenantObjectName } from "./tenant";

/**
 * UserState (step 11): ONE Durable Object per signed-in user, named
 * org:<orgId>:user:<userId> from the VERIFIED token, never from tool input.
 * It holds two small things that must be exactly right and can't wait a minute
 * like Workers KV: the user's purchase-order DRAFT (built over several messages),
 * and their write-call rate limit. The same class, named org:<orgId>:company, keeps
 * the company's plan and monthly usage (step 20).
 *
 * Why a Durable Object: every request for one name reaches the same object, and
 * the object handles one thing at a time while its storage reads and writes are in
 * flight, so two parallel calls can't both read a stale draft or count. It is NOT the
 * business database (purchase orders live in Neon) and NOT an MCP session: the /mcp
 * handler stays stateless and only looks the user's object up by name on each call.
 */

/** 20 write-tool calls per user per minute. */
export const RATE_LIMIT = { max: 20, windowMs: 60_000 } as const;
/** A draft nobody touched for a day is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** A submit that never finished (the Worker died) stops blocking a new one after this long. */
export const SUBMIT_LOCK_MS = 60_000;
export const DRAFT_LIMITS = { lines: 20, maxQuantity: 100_000, notes: 500 } as const;
const SKU = /^[A-Z0-9][A-Z0-9-]{1,31}$/;

export interface DraftLine {
  sku: string;
  quantity: number;
}
export interface Draft {
  lines: DraftLine[];
  notes: string | null;
  updatedAt: number;
}
export type UsageResult = { allowed: boolean; used: number; limit: number };
export type RateResult = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number };
export type BeginSubmit = { ok: true; draft: Draft; submitId: string } | { ok: false; reason: string };

/** Bad input comes back as a result, not a thrown error: an error crossing the object's boundary is logged as a crash. */
export type SetLine = { ok: true; draft: Draft } | { ok: false; reason: string };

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

  /**
   * Sets a product's quantity in the draft: adds it, changes it ("make it 50"), or removes it
   * (quantity 0). Setting, not adding, so a retried call changes nothing.
   */
  async setLine(sku: string, quantity: number, notes?: string, now: number = Date.now()): Promise<SetLine> {
    const code = sku.trim().toUpperCase();
    if (!SKU.test(code)) return { ok: false, reason: "That isn't a valid SKU. Call list_stock to find the product's SKU." };
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > DRAFT_LIMITS.maxQuantity) {
      return { ok: false, reason: `The quantity must be a whole number from 0 (remove) to ${DRAFT_LIMITS.maxQuantity.toLocaleString("en-US")}.` };
    }
    if (notes !== undefined && notes.length > DRAFT_LIMITS.notes) return { ok: false, reason: `Notes can be at most ${DRAFT_LIMITS.notes} characters.` };
    const draft = (await this.getDraft()) ?? { lines: [], notes: null, updatedAt: now };
    const existing = draft.lines.find((l) => l.sku === code);
    if (quantity === 0) draft.lines = draft.lines.filter((l) => l.sku !== code);
    else if (existing) existing.quantity = quantity;
    else if (draft.lines.length >= DRAFT_LIMITS.lines) {
      return { ok: false, reason: `A draft holds at most ${DRAFT_LIMITS.lines} products. Submit it or clear it first.` };
    } else draft.lines.push({ sku: code, quantity });
    if (notes !== undefined) draft.notes = notes.trim() || null;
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
  // beginSubmit (take the lock, hand out the draft) → the purchase order is saved in Neon →
  // finishSubmit (clear the draft). If saving fails, abortSubmit releases the lock
  // and the draft is still there.

  async beginSubmit(now: number = Date.now()): Promise<BeginSubmit> {
    const draft = await this.getDraft();
    if (!draft || draft.lines.length === 0) return { ok: false, reason: "The draft is empty. Add products with add_to_po_draft first." };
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

/** The company's own object (plan and monthly usage): org:<orgId>:company, from the verified company only. */
export function companyStateFor(ns: DurableObjectNamespace<UserState>, orgId: string) {
  return ns.get(ns.idFromName(companyObjectName(orgId)));
}

/** The signed-in user's object. The name comes from the verified company and user, never from tool input. */
export function userStateFor(ns: DurableObjectNamespace<UserState>, tenant: Pick<TenantContext, "orgId" | "userId">) {
  return ns.get(ns.idFromName(tenantObjectName(tenant)));
}
