import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { roleIn } from "./auth";
import { type Sql, forTenant } from "./db";
import { planAllowsBackground } from "./plan-gate";
import { connectionForRequest } from "./postgres";
import { activity, autoApprove, markSent, poRef } from "./purchasing";
import { type PoUpdate, PO_UPDATE_EVENT, isManagerRole, poWorkflowId, workflowBelongsTo } from "./po-events";
import type { TenantEnvelope } from "./tenant-keys";

export interface PoParams {
  envelope: TenantEnvelope;
  poId: string;
}

export type PoOutcome = { po: string; status: "received" | "cancelled" | "stopped" | "refused"; reason: string };

/** How long an order waits for a manager, and for its delivery, reminding once a day. */
export const APPROVAL_DAYS = 7;
export const DELIVERY_DAYS = 30;

const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

/**
 * One purchase order's life after it is submitted, as a Cloudflare Workflow:
 *
 *   check creator → [over the limit: wait for a manager, reminding daily] or auto-approve
 *   → check plan → send to supplier → wait for the delivery, reminding daily once it's late
 *
 * Cloudflare saves each step's result, so a redeploy or crash continues from the last finished
 * step, and a waiting run (days, for a manager or a delivery) uses no CPU.
 *
 * - The company comes from the envelope, and the instance id must name the same company.
 * - AUTHORITY AT RUN TIME: an approval is applied only if the approver is a manager NOW (asked
 *   in the step that applies it), and the creator's membership and the plan are re-checked
 *   right before the order is sent.
 * - Every step is idempotent (guarded status changes, activity lines written once), because a
 *   step may run more than once.
 */
export class PurchaseOrderWorkflow extends WorkflowEntrypoint<Env, PoParams> {
  async run(event: WorkflowEvent<PoParams>, step: WorkflowStep): Promise<PoOutcome> {
    const { envelope, poId } = event.payload;
    const po = poRef(poId);
    if (event.instanceId !== poWorkflowId(envelope.orgId, poId) || !workflowBelongsTo(event.instanceId, envelope.orgId)) {
      return { po, status: "refused", reason: "Not run: this workflow does not belong to the company in its envelope." };
    }
    const { orgId, userId } = envelope;
    const db = <T>(fn: (tx: Sql) => Promise<T>) => this.withCompanyDb(orgId, fn);
    const stop = async (name: string, reason: string, cancel: boolean): Promise<PoOutcome> => {
      await step.do(name, DB_STEP, () =>
        db(async (tx) => {
          if (cancel) {
            await tx.query("UPDATE purchase_orders SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND po_id = $2 AND status IN ('pending_approval', 'approved')", [orgId, poId]);
          }
          await activity(tx, orgId, poId, "stopped", "workflow", reason);
          return "saved";
        }),
      );
      return { po, status: "stopped", reason };
    };

    // 1. The creator may have been removed between submitting and this first step.
    if (!(await step.do("check creator", async () => (await roleIn(orgId, userId)) !== null))) {
      return stop("record creator removed", "Not sent: the person who created it is no longer in the company.", true);
    }

    // 2. Approval: automatic at or under the company's limit, otherwise wait for a manager.
    //    (If it is no longer pending, e.g. cancelled already, the first quiet day below stops the run.)
    const auto = await step.do("auto-approve if under the limit", DB_STEP, () => db((tx) => autoApprove(tx, orgId, poId)));
    if (!auto) {
      let approved = false;
      for (let day = 1; day <= APPROVAL_DAYS && !approved; day++) {
        let update: PoUpdate;
        try {
          update = (await step.waitForEvent<PoUpdate>(`wait for manager, day ${day}`, { type: PO_UPDATE_EVENT, timeout: "1 day" })).payload;
        } catch {
          // A quiet day. Still waiting? Remind. Cancelled meanwhile (its event lost)? Stop.
          const status = await step.do(`approval reminder ${day}`, DB_STEP, () =>
            db(async (tx) => {
              const s = (await tx.query<{ status: string }>("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [orgId, poId])).rows[0]?.status ?? "missing";
              if (s === "pending_approval") {
                await activity(tx, orgId, poId, "reminder", "workflow", `Waiting for a manager's approval (day ${day} of ${APPROVAL_DAYS})`);
                console.log(JSON.stringify({ org: orgId, po, event: "approval_reminder", day }));
              }
              return s;
            }),
          );
          if (status !== "pending_approval") return { po, status: "cancelled", reason: `The order is ${status}.` };
          continue;
        }
        if (update.kind === "cancel") return { po, status: "cancelled", reason: "Cancelled by a manager." };
        if (update.kind !== "approve") continue;
        const approver = update.userId;
        // AUTHORITY AT RUN TIME: is the approver a manager NOW? Then apply the approval in the same step.
        const result = await step.do(`apply approval ${day}`, DB_STEP, async () => {
          if (!isManagerRole(await roleIn(orgId, approver))) {
            await db((tx) => activity(tx, orgId, poId, "stopped", "workflow", "An approval was ignored: the approver is no longer a manager."));
            return "ignored";
          }
          return db(async (tx) => {
            const r = await tx.query<{ po_id: string }>(
              "UPDATE purchase_orders SET status = 'approved', approved_by = $3, approved_at = now() WHERE org_id = $1 AND po_id = $2 AND status = 'pending_approval' RETURNING po_id::text",
              [orgId, poId, approver],
            );
            if (r.rows.length) await activity(tx, orgId, poId, "approved", approver);
            const s = (await tx.query<{ status: string }>("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [orgId, poId])).rows[0]?.status;
            return s === "approved" ? "approved" : `status ${s}`;
          });
        });
        if (result === "approved") approved = true;
        else if (result !== "ignored") return { po, status: "stopped", reason: `Not sent: the order is ${result.replace("status ", "")}.` };
      }
      if (!approved) return stop("record no approval", `No manager approved it within ${APPROVAL_DAYS} days, so it was cancelled.`, true);
    }

    // 3. Right before the consequential action: the creator still a member, the plan still paid.
    if (!(await step.do("re-check creator before sending", async () => (await roleIn(orgId, userId)) !== null))) {
      return stop("record creator removed before sending", "Not sent: the person who created it was removed from the company.", true);
    }
    if (!(await step.do("check plan before sending", () => planAllowsBackground(orgId)))) {
      return stop("record plan stop", "Not sent: the company's plan no longer includes purchase orders (cancelled or downgraded).", true);
    }

    // 4. Send it. (This teaching build records the send; a production build emails the supplier here.)
    const sent = await step.do("send to supplier", DB_STEP, () => db((tx) => markSent(tx, orgId, poId)));
    if (sent === "not_approved") return { po, status: "cancelled", reason: "Not sent: the order was cancelled first." };

    // 5. Wait for the delivery. Each quiet day is checked in the database too (a delivery
    //    confirmed while the event was lost still ends the wait), and a late one gets a reminder.
    const lead = await step.do("read lead time", DB_STEP, () =>
      db(async (tx) => (await tx.query<{ lead: number }>("SELECT s.lead_time_days AS lead FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id WHERE o.org_id = $1 AND o.po_id = $2", [orgId, poId])).rows[0]?.lead ?? 7),
    );
    for (let day = 1; day <= DELIVERY_DAYS; day++) {
      try {
        const update = (await step.waitForEvent<PoUpdate>(`wait for delivery, day ${day}`, { type: PO_UPDATE_EVENT, timeout: "1 day" })).payload;
        if (update.kind === "delivered") return { po, status: "received", reason: "Delivery confirmed." };
        if (update.kind === "cancel") return { po, status: "cancelled", reason: "Cancelled by a manager." };
        continue;
      } catch {
        /* a quiet day: check below */
      }
      const status = await step.do(`check delivery ${day}`, DB_STEP, () =>
        db(async (tx) => {
          const s = (await tx.query<{ status: string }>("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [orgId, poId])).rows[0]?.status ?? "missing";
          if (s === "sent" && day > lead) {
            await activity(tx, orgId, poId, "reminder", "workflow", `Delivery is ${day - lead} day(s) late (lead time ${lead} days)`);
            console.log(JSON.stringify({ org: orgId, po, event: "delivery_reminder", late_days: day - lead }));
          }
          return s;
        }),
      );
      if (status === "received") return { po, status: "received", reason: "Delivery confirmed." };
      if (status !== "sent") return { po, status: "cancelled", reason: `The order is ${status}.` };
    }
    return stop("record delivery timeout", `No delivery confirmed within ${DELIVERY_DAYS} days. Reminders stopped; confirm_delivery still works.`, false);
  }

  /** One transaction for the company, through Hyperdrive, then closed. */
  private async withCompanyDb<T>(orgId: string, fn: (tx: Sql) => Promise<T>): Promise<T> {
    const conn = connectionForRequest(this.env.HYPERDRIVE.connectionString);
    try {
      return await forTenant(await conn.get(), orgId, fn);
    } finally {
      await conn.close();
    }
  }
}
