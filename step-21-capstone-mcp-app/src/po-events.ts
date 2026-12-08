/**
 * What the tools tell a waiting purchase-order Workflow, and how its instance is named.
 * No Cloudflare imports, so Node tests can use it.
 */

/** The one event type a PO Workflow waits for. */
export const PO_UPDATE_EVENT = "po-update";

export interface PoUpdate {
  kind: "approve" | "cancel" | "delivered";
  /** Who did it, from the verified token. The Workflow re-checks an approver's role itself. */
  userId: string;
  requestId: string;
}

/**
 * The instance id names the company: <orgId>--po-<id>. Workflow ids allow letters, digits, - and _,
 * and a company id never contains "--", so the company part can't be faked by a PO number.
 */
export function poWorkflowId(orgId: string, poId: string): string {
  if (!/^[A-Za-z0-9_]{1,64}$/.test(orgId) || !/^\d{1,12}$/.test(poId)) throw new Error("bad workflow id parts");
  return `${orgId}--po-${poId}`;
}

export const workflowBelongsTo = (instanceId: string, orgId: string): boolean => instanceId.startsWith(`${orgId}--po-`);

/** Managers are the company's owners and admins (Better Auth organization roles). */
export const isManagerRole = (role: string | null | undefined): boolean => role === "owner" || role === "admin";
