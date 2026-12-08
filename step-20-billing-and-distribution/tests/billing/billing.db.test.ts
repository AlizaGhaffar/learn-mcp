/**
 * Step 20: the billing records on a real Postgres (PGlite) as the connector role, and the pure
 * parts (costs, Stripe signatures, the signed company reference, the Checkout request).
 *
 * The webhook's rules, proven here: the company is confirmed by its OWN rows under row-level
 * security (a reference or metadata naming another company changes nothing), each event counts
 * once, an older event can't undo a newer one, and a cancellation stops queued work.
 */
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import type { SqlRunner } from "../../db/migrate-core.ts";
import {
  PLANS,
  type StripeEvent,
  applyStripeEvent,
  companyFromRef,
  companyRef,
  readPlanState,
  recordCheckout,
  signStripePayload,
  toolCost,
  verifyStripeSignature,
} from "../../src/billing";
import { CSV_HEADER, type ConsumerDeps, importMessages, parseImportCsv, processImportBatch, recordImport } from "../../src/imports";
import { forTenant } from "../../src/orders";
import type { Sql } from "../../src/sales";
import { createCheckoutSession } from "../../src/stripe";
import { tenantEnvelope } from "../../src/tenant-keys";
import { asConnector } from "../../test-db/matrix.ts";
import { freshDatabase } from "../../test-db/setup.ts";

const SECRET = "test-only-ref-secret";
const A = "org_bill_a";
const B = "org_bill_b";
let db: SqlRunner;
let pglite: PGlite;
/** As the connector role (no BYPASSRLS), like the Worker. */
const asApp = <T>(fn: (conn: Sql) => Promise<T>) => asConnector(pglite, () => fn(db));
const as = <T>(org: string, fn: (tx: Sql) => Promise<T>) => asApp((conn) => forTenant(conn, org, fn));
const deps = { planForPrice: (p: string) => (p === "price_team" ? "team" : p === "price_business" ? "business" : null) as never, refSecret: SECRET };
const apply = (e: StripeEvent) => asApp((conn) => applyStripeEvent(conn, e, deps));
const planOf = (org: string) => as(org, (tx) => readPlanState(tx, org));

let n = 0;
const evtId = () => `evt_t${++n}${Date.now()}`;
const T0 = 1_780_000_000; // seconds
async function checkoutCompleted(sessionId: string, ref: string, created: number, extra: Record<string, unknown> = {}): Promise<StripeEvent> {
  return {
    id: evtId(),
    type: "checkout.session.completed",
    created,
    data: { object: { id: sessionId, client_reference_id: ref, payment_status: "paid", status: "complete", subscription: `sub_${sessionId.replace(/[^A-Za-z0-9]/g, "")}`, customer: "cus_test1", ...extra } },
  };
}
const subEvent = (type: string, subId: string, ref: string, created: number, status = "active", price = "price_business"): StripeEvent => ({
  id: evtId(),
  type,
  created,
  data: { object: { id: subId, status, metadata: { stockroom_ref: ref }, items: { data: [{ price: { id: price } }] } } },
});

beforeAll(async () => {
  ({ db, pglite } = await freshDatabase());
}, 120_000);

describe("plans", () => {
  it("the plans table and the code agree", async () => {
    const { rows } = await db.query<{ id: string; monthly_units: number; price_usd: number; background_jobs: boolean }>("SELECT id, monthly_units, price_usd, background_jobs FROM plans ORDER BY rank");
    expect(rows.map((r) => [r.id, r.monthly_units, r.price_usd, r.background_jobs])).toEqual(
      Object.values(PLANS).map((p) => [p.id, p.monthlyUnits, p.priceUsd, p.backgroundJobs]),
    );
  });

  it("costs: reads 1, dashboard 2, a year report 120, imports by rows; checking and upgrading are free", () => {
    expect(toolCost("list_orders")).toBe(1);
    expect(toolCost("show_dashboard")).toBe(2);
    expect(toolCost("start_sales_report", { year: 2025 })).toBe(120);
    expect(toolCost("generate_sales_report", { months: 18 })).toBe(180);
    expect(toolCost("generate_sales_report", { months: "lots" })).toBe(120); // bad input costs the default, never less
    expect(toolCost("bulk_import_orders", { csv: [CSV_HEADER.join(","), ...Array(250).fill("2026-11-01,Q,S,1")].join("\n") })).toBe(25);
    for (const t of ["get_my_plan", "upgrade_plan", "cancel_sales_report"]) expect(toolCost(t)).toBe(0);
  });
});

describe("Stripe signatures and the signed company reference", () => {
  it("a signature checks out only for the same body, secret and a recent time", async () => {
    const body = '{"id":"evt_1"}';
    const now = Date.now();
    const sig = await signStripePayload(body, "whsec_a", now);
    expect(await verifyStripeSignature(body, sig, "whsec_a", now)).toBe(true);
    expect(await verifyStripeSignature(body + " ", sig, "whsec_a", now)).toBe(false);
    expect(await verifyStripeSignature(body, sig, "whsec_b", now)).toBe(false);
    expect(await verifyStripeSignature(body, sig, "whsec_a", now + 6 * 60_000)).toBe(false);
    expect(await verifyStripeSignature(body, null, "whsec_a", now)).toBe(false);
  });

  it("a reference names its company only with our HMAC; an edited or invented one names nobody", async () => {
    const ref = await companyRef(SECRET, A);
    expect(await companyFromRef(SECRET, ref)).toBe(A);
    expect(await companyFromRef(SECRET, ref.replace(A, B))).toBeNull();
    expect(await companyFromRef(SECRET, `${B}_${"0".repeat(32)}`)).toBeNull();
    expect(await companyFromRef("another-secret", ref)).toBeNull();
    expect(await companyFromRef(SECRET, B)).toBeNull();
  });

  it("the Checkout request: test keys only, the signed reference on the session AND the subscription, a known response only", async () => {
    let sent = "";
    const fake = (async (_url: string, init: RequestInit) => {
      sent = String(init.body);
      return Response.json({ id: "cs_test_abc", url: "https://checkout.stripe.com/c/pay/cs_test_abc" });
    }) as unknown as typeof fetch;
    const req = { priceId: "price_team", ref: await companyRef(SECRET, A), plan: "team" as const, successUrl: "https://x/ok", cancelUrl: "https://x/no", idempotencyKey: "k1" };
    await expect(createCheckoutSession("sk_live_abc", req, fake)).rejects.toThrow(/test mode/);
    const s = await createCheckoutSession("sk_test_abc", req, fake);
    expect(s.id).toBe("cs_test_abc");
    const form = new URLSearchParams(sent);
    expect(form.get("mode")).toBe("subscription");
    expect(form.get("client_reference_id")).toBe(req.ref);
    expect(form.get("subscription_data[metadata][stockroom_ref]")).toBe(req.ref);
    const evil = (async () => Response.json({ id: "cs_test_x", url: "https://evil.example/pay" })) as unknown as typeof fetch;
    await expect(createCheckoutSession("sk_test_abc", req, evil)).rejects.toThrow(/unexpected/);
  });
});

describe("the webhook can't be tricked (Neon, row-level security on)", () => {
  it("a paid Checkout session recorded for A upgrades A, with the plan from OUR record", async () => {
    await as(A, (tx) => recordCheckout(tx, A, "cs_test_a1", "team", "ayesha"));
    // Metadata saying "business" (or naming B) is ignored: the plan comes from the session row.
    const r = await apply(await checkoutCompleted("cs_test_a1", await companyRef(SECRET, A), T0, { metadata: { plan: "business", org_id: B } }));
    expect(r).toMatchObject({ outcome: "applied", orgId: A, state: { plan: "team", status: "active" } });
    expect(await planOf(A)).toMatchObject({ plan: "team", status: "active" });
    expect(await planOf(B)).toBeNull();
  });

  it("A's session with a reference naming B (validly signed for B) changes NOTHING: B has no such session", async () => {
    await as(A, (tx) => recordCheckout(tx, A, "cs_test_a2", "business", "ayesha"));
    const r = await apply(await checkoutCompleted("cs_test_a2", await companyRef(SECRET, B), T0 + 10));
    expect(r.outcome).toBe("ignored");
    expect(await planOf(B)).toBeNull();
    expect(await planOf(A)).toMatchObject({ plan: "team" }); // A unchanged too
  });

  it("an unsigned company id, or no reference at all, is ignored", async () => {
    expect((await apply(await checkoutCompleted("cs_test_a1", A, T0 + 20))).outcome).toBe("ignored");
    expect((await apply(await checkoutCompleted("cs_test_a1", "", T0 + 20))).outcome).toBe("ignored");
  });

  it("a subscription event for A's subscription, carrying B's reference, can't touch B (B doesn't hold that subscription)", async () => {
    const r = await apply(subEvent("customer.subscription.deleted", "sub_cstesta1", await companyRef(SECRET, B), T0 + 30));
    expect(r.outcome).toBe("ignored");
    expect(await planOf(B)).toBeNull();
    expect(await planOf(A)).toMatchObject({ plan: "team", status: "active" });
  });

  it("the SAME event delivered twice changes the plan once", async () => {
    const e = subEvent("customer.subscription.updated", "sub_cstesta1", await companyRef(SECRET, A), T0 + 100, "active", "price_business");
    expect((await apply(e)).outcome).toBe("applied");
    expect((await apply(e)).outcome).toBe("duplicate");
    expect(await planOf(A)).toMatchObject({ plan: "business" });
    const { rows } = await as(A, (tx) => tx.query<{ n: number }>("SELECT count(*)::int AS n FROM stripe_events WHERE event_id = $1", [e.id]));
    expect(rows[0]!.n).toBe(1);
  });

  it("an OLDER event arriving after a newer one doesn't undo it", async () => {
    const ref = await companyRef(SECRET, A);
    const newer = subEvent("customer.subscription.updated", "sub_cstesta1", ref, T0 + 300, "active", "price_business");
    const older = subEvent("customer.subscription.updated", "sub_cstesta1", ref, T0 + 200, "active", "price_team");
    expect((await apply(newer)).outcome).toBe("applied");
    expect((await apply(older)).outcome).toBe("older");
    expect(await planOf(A)).toMatchObject({ plan: "business" });
  });

  it("cancellation puts the company on Free; past_due keeps the plan while Stripe retries", async () => {
    const ref = await companyRef(SECRET, A);
    expect((await apply(subEvent("customer.subscription.updated", "sub_cstesta1", ref, T0 + 400, "past_due"))).outcome).toBe("applied");
    expect(await planOf(A)).toMatchObject({ plan: "business", status: "past_due" });
    expect((await apply(subEvent("customer.subscription.deleted", "sub_cstesta1", ref, T0 + 500, "canceled"))).outcome).toBe("applied");
    expect(await planOf(A)).toMatchObject({ plan: "free", status: "canceled" });
  });

  it("row-level security: company B can't read A's billing rows, sessions or events", async () => {
    const seen = await as(B, async (tx) => ({
      billing: (await tx.query("SELECT * FROM company_billing")).rows.length,
      sessions: (await tx.query("SELECT * FROM checkout_sessions")).rows.length,
      events: (await tx.query("SELECT * FROM stripe_events")).rows.length,
    }));
    expect(seen).toEqual({ billing: 0, sessions: 0, events: 0 });
    // ...and can't write a plan for A either.
    await expect(as(B, (tx) => tx.query("INSERT INTO company_billing (org_id, plan) VALUES ($1, 'business')", [A]))).rejects.toThrow();
  });

  it("the app role can't change the plans themselves", async () => {
    await expect(asApp((conn) => conn.query("UPDATE plans SET monthly_units = 999999 WHERE id = 'free'"))).rejects.toThrow();
  });
});

describe("a cancellation while an import is queued stops it at the next batch", () => {
  it("batches after the plan stopped allowing imports write nothing and record why", async () => {
    await db.query("SELECT staging.copy_demo_company($1)", [A]);
    let paid = true;
    const consumer: ConsumerDeps = {
      roleIn: async () => "admin",
      openDb: async () => {
        await pglite.exec("SET ROLE stockroom_app");
        return { db, close: async () => void (await pglite.exec("RESET ROLE")) };
      },
      planAllowsBackground: async () => paid,
      today: "2026-12-06",
    };
    const parsed = parseImportCsv([CSV_HEADER.join(","), "2026-11-02,Quetta Mart,Sugar 5kg,1", "2026-11-03,Quetta Mart,Sugar 5kg,2"].join("\n"));
    if (!parsed.ok) throw new Error(parsed.reason);
    const importId = crypto.randomUUID();
    await as(A, (tx) => recordImport(tx, A, "ayesha", importId, parsed.rows.length));
    const [msg] = importMessages(tenantEnvelope({ orgId: A, userId: "ayesha", role: "admin", requestId: crypto.randomUUID() }), importId, parsed.rows);

    paid = false; // the webhook cancelled the subscription while the message waited in the queue
    const r = await processImportBatch(consumer, msg);
    expect(r).toMatchObject({ outcome: "refused" });
    expect((r as { reason: string }).reason).toMatch(/plan no longer includes bulk imports/);
    const imp = await as(A, (tx) => tx.query<{ status: string; n: number }>("SELECT status, (SELECT count(*)::int FROM import_rows WHERE import_id = $1) AS n FROM imports WHERE import_id = $1", [importId]));
    expect(imp.rows[0]).toEqual({ status: "refused", n: 0 });
  });
});
