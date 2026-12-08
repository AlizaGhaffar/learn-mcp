import { env } from "cloudflare:workers";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { McpServer, acceptedContent, inputRequired, inputResponse } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PLANS, canManageBilling, companyRef, effectivePlan, nextReset, recordCheckout, usageMonth } from "./billing";
import { CONFIRM_TTL_MS, type ConfirmRefusal, REFUSAL_TEXT, UNTRUSTED_NOTE, confirmKey, sealConfirmation, untrusted, verifyConfirmation } from "./confirm";
import { DEFAULT_PANELS, PANELS, buildDashboard, dashboardText } from "./dashboard";
import { type Sql, ToolInputError, forTenant } from "./db";
import { CURRENCIES, MOVEMENT_KINDS, getProduct, listStock, listSuppliers, productForOrder, readSettings, recordMovement, reorderSuggestions, updateSettings } from "./inventory";
import { checkRemovable, inviteMember, listMyCompanies, removeMember } from "./members";
import { currentPlan, defaultPlan, planStateFor, pricingUrl, withBillingDb } from "./plan-gate";
import type { MyPlan } from "./plan-types";
import { type PoUpdate, PO_UPDATE_EVENT, poWorkflowId } from "./po-events";
import { PO_LIMITS, PO_STATUSES, activity, cancelPurchaseOrder, confirmDelivery, createPurchaseOrder, getPurchaseOrder, listPurchaseOrders, parsePoRef, poRef } from "./purchasing";
import { createCheckoutSession } from "./stripe";
import type { TenantContext } from "./tenant";
import { tenantEnvelope } from "./tenant-keys";
import { span } from "./trace";
import { RATE_LIMIT, type RateResult, type Draft, companyStateFor, userStateFor } from "./user-state";
import type { DraftView, PoCard } from "./view-types";
import { WIDGET_URIS, registerWidgets } from "./widgets";

/** The one field of every confirmation form (step 16). */
const CONFIRM_FIELD = "confirm";
const ConfirmAnswer = z.object({ confirm: z.boolean().describe("Yes, go ahead") });
/** The extra argument confirmed tools accept for the two-call fallback. */
const ConfirmationToken = z.string().max(2000).optional().describe("Only on the SECOND call, after the user said yes: the confirmation_token the first call returned");
/** The key of the URL elicitation in upgrade_plan's input_required answer. */
const CHECKOUT_FIELD = "checkout";

/** What the confirmation gate reads from the SDK's request context. */
interface ToolRequestView {
  envelope?: Record<string, unknown>;
  inputResponses?: Record<string, unknown>;
  requestState?: () => unknown;
}

const Sku = z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{1,31}$/, "a SKU like PPR-A4-80").describe('The product\'s SKU, e.g. "PPR-A4-80" (list_stock shows them)');
const PoRefArg = z.string().trim().min(1).max(20).describe('The purchase order, e.g. "PO-12"');

/**
 * Turns a failure into something the model can act on, never with rows or SQL in it
 * (book lesson 19.10). Only the error's kind is logged.
 */
function failure(err: unknown) {
  const text = err instanceof ToolInputError ? err.message : "The inventory database couldn't complete this request right now. Try again in a moment; if it keeps failing, tell the user.";
  // The Postgres SQLSTATE (e.g. 42P01 missing table, 42501 permission denied) says what broke without logging data.
  if (!(err instanceof ToolInputError)) console.error(JSON.stringify({ event: "tool_failed", error: (err as Error)?.name ?? "error", sqlstate: (err as { code?: string })?.code ?? null }));
  return { isError: true, content: [{ type: "text" as const, text }] };
}

const NL = "\n";
const money = (n: number, currency: string) => `${currency} ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/**
 * Builds a brand-new MCP server for ONE request, for ONE signed-in caller. Every tool runs its
 * queries inside forTenant(): one transaction with the company set for row-level security, as
 * the least-privilege connector role. The company comes from `tenant`, never from tool input.
 */
export function createServer(tenant: TenantContext, db: () => Promise<Sql>): McpServer {
  const server = new McpServer({ name: "stockroom-inventory", version: "1.0.0" });
  registerWidgets(server);
  const inTx = async <T>(fn: (tx: Sql) => Promise<T>) => forTenant(await db(), tenant.orgId, fn);
  const isManager = tenant.role === "admin"; // Better Auth owner or admin
  const notManager = (what: string) => failure(new ToolInputError(`Forbidden (403): only a manager (company owner or admin) can ${what}. Ask a manager of your company.`));

  // The signed-in user's own Durable Object (PO draft + rate limit), named from the verified token.
  const userState = () => userStateFor(env.USER_STATE, tenant);
  /** Every WRITE tool calls this first: at most 20 write calls per user per minute. */
  const rateGuard = async () => {
    const r: RateResult = await userState().checkRate(Date.now());
    if (r.allowed) return null;
    const text = `Rate limit: at most ${RATE_LIMIT.max} write calls per minute. Wait ${r.retryAfterSeconds} seconds, then try again. Tell the user you are pausing.`;
    return { isError: true, content: [{ type: "text" as const, text }], structuredContent: { rate_limited: true, retry_after_seconds: r.retryAfterSeconds } };
  };

  /**
   * The confirmation gate for consequential tools (step 16). Returns null once the user has
   * confirmed THIS exact action (same company, user, tool and arguments, within 5 minutes);
   * otherwise the answer to send back: a form, a token for the two-call fallback, or a refusal.
   */
  const confirmGate = async (tool: string, rawArgs: Record<string, unknown>, message: string, ctx: unknown) => {
    const { confirmation_token, ...args } = rawArgs;
    const binding = { orgId: tenant.orgId, userId: tenant.userId, tool, args };
    const key = await confirmKey(env.BETTER_AUTH_SECRET);
    const now = Date.now();
    const req = (ctx as { mcpReq?: ToolRequestView } | undefined)?.mcpReq ?? {};
    const refuse = (reason: ConfirmRefusal) => {
      console.log(JSON.stringify({ audit: "confirmation_refused", org: tenant.orgId, user: tenant.userId, tool, reason, request: tenant.requestId }));
      return { isError: true, content: [{ type: "text" as const, text: `Refused: ${REFUSAL_TEXT[reason]} Nothing was changed. Call ${tool} again without confirmation_token to ask the user again.` }], structuredContent: { refused: reason } };
    };
    if (confirmation_token !== undefined) {
      const v = await verifyConfirmation(key, confirmation_token, binding, now);
      return v.ok ? null : refuse(v.reason);
    }
    const answer = inputResponse(req.inputResponses, CONFIRM_FIELD);
    if (answer.kind === "elicit") {
      const v = await verifyConfirmation(key, req.requestState?.(), binding, now);
      if (!v.ok) return refuse(v.reason);
      if (answer.action === "accept" && acceptedContent(req.inputResponses, CONFIRM_FIELD, ConfirmAnswer)?.confirm === true) return null;
      return { content: [{ type: "text" as const, text: "The user did not confirm. Nothing was changed." }], structuredContent: { cancelled: true } };
    }
    const sealed = await sealConfirmation(key, binding, now);
    const caps = req.envelope?.["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: unknown } | undefined;
    if (caps?.elicitation) {
      return inputRequired({ inputRequests: { [CONFIRM_FIELD]: inputRequired.elicit({ message, requestedSchema: ConfirmAnswer }) }, requestState: sealed });
    }
    const text =
      `${message}\n\nNothing has changed yet. Ask the user to confirm in their own words. Only if they say yes, call ${tool} again ` +
      `with the SAME arguments plus confirmation_token (valid ${CONFIRM_TTL_MS / 60_000} minutes). Never confirm on the user's behalf.`;
    return { content: [{ type: "text" as const, text }], structuredContent: { confirmation_required: true, confirmation_token: sealed, expires_in_seconds: CONFIRM_TTL_MS / 1000 } };
  };

  /** Tells the order's Workflow what happened. A lost event isn't fatal: the Workflow also checks the database daily. */
  const notifyWorkflow = async (poId: string, kind: PoUpdate["kind"]) => {
    const payload: PoUpdate = { kind, userId: tenant.userId, requestId: tenant.requestId };
    try {
      await span("workflow.event", async () => (await env.PO_WORKFLOW.get(poWorkflowId(tenant.orgId, poId))).sendEvent({ type: PO_UPDATE_EVENT, payload }));
      return true;
    } catch (err) {
      console.error(JSON.stringify({ org: tenant.orgId, po: poRef(poId), event: "workflow_event_failed", kind, error: (err as Error)?.name }));
      return false;
    }
  };

  /** The draft, with each line's product looked up now (names, costs, suppliers). */
  const draftView = async (tx: Sql, draft: Draft | null): Promise<DraftView> => {
    const settings = await readSettings(tx, tenant.orgId);
    const lines: DraftView["lines"] = [];
    const missing: string[] = [];
    for (const l of draft?.lines ?? []) {
      try {
        const p = await productForOrder(tx, tenant.orgId, l.sku);
        lines.push({ sku: p.sku, name: p.name, unit: p.unit, quantity: l.quantity, unit_cost: p.unit_cost, supplier: p.supplier });
      } catch (err) {
        if (err instanceof ToolInputError) missing.push(l.sku);
        else throw err;
      }
    }
    const suppliers = [...new Set(lines.map((l) => l.supplier ?? "No supplier"))];
    return { currency: settings.currency, lines, notes: draft?.notes ?? null, total: lines.reduce((s, l) => s + l.quantity * l.unit_cost, 0), suppliers, missing };
  };
  const draftText = (d: DraftView) =>
    d.lines.length === 0
      ? "The purchase-order draft is empty."
      : `Draft (${d.suppliers.join(", ")}): ` +
        d.lines.map((l) => `${l.sku} ${l.name} × ${l.quantity} ${l.unit} = ${money(l.quantity * l.unit_cost, d.currency)}`).join("; ") +
        `. Total ${money(d.total, d.currency)}.` +
        (d.suppliers.length > 1 ? " It mixes suppliers: one purchase order goes to one supplier, so remove the other supplier's lines (quantity 0) before submitting." : " Submit it with submit_po_draft when the user is happy.") +
        (d.missing.length ? ` No longer in the catalog: ${d.missing.join(", ")} (remove them).` : "");

  // ------------------------------------------------------------------ company

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists the companies the signed-in user belongs to, with their role, and marks the one this connection works in. " +
        "It can't switch company: to work in another company, the user reconnects Stockroom Inventory and picks it.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const companies = await listMyCompanies(tenant);
      const text =
        companies.map((c) => `- ${c.company} (${c.role === "member" ? "staff" : "manager"})${c.current ? " ← this connection" : ""}`).join(NL) +
        (companies.length > 1 ? `${NL}To work in another company, reconnect the connector and pick it.` : "");
      return { content: [{ type: "text", text }], structuredContent: { companies } };
    },
  );

  // ------------------------------------------------------------------ people (managers)
  server.registerTool(
    "list_company_members",
    {
      title: "List the company's people (manager only)",
      description: "Lists the people in the company with their role: manager (owner or admin) or staff (member). Managers only.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      if (!isManager) return notManager("list the company's people");
      // Auth data stays in D1; business data is in Neon.
      const { results } = await env.DB.prepare(
        `SELECT u.name AS name, u.email AS email, m.role AS role FROM member m JOIN user u ON u.id = m.userId
          WHERE m.organizationId = ? ORDER BY m.createdAt`,
      )
        .bind(tenant.orgId)
        .all<{ name: string; email: string; role: string }>();
      const members = results.map((r) => ({ name: r.name, email: r.email, role: r.role === "member" ? "staff" : "manager" }));
      return { content: [{ type: "text", text: members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join(NL) }], structuredContent: { members } };
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to the company (manager only)",
      description:
        "Creates a one-time invitation link for a person's email to join the company as staff (default) or manager. " +
        "The manager sends the link to that person; it works once, for that email only, within 2 days. Managers only.",
      inputSchema: z.object({
        email: z.email().max(254).describe("The person's email address"),
        role: z.enum(["member", "admin"]).default("member").describe("member = staff (default), admin = manager"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ email, role }) => {
      if (!isManager) return notManager("invite people");
      const limited = await rateGuard();
      if (limited) return limited;
      try {
        const invite = await inviteMember(tenant, email, role);
        const text = `Invitation for ${invite.email} (${role === "admin" ? "manager" : "staff"}) created. Send them this link (valid ${invite.expires_in_days} days, one use): ${invite.link}`;
        return { content: [{ type: "text", text }], structuredContent: invite };
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from the company (manager only)",
      description:
        "Removes a person from the company by email. They lose access on their very next call, and an order they created that isn't sent " +
        "yet is stopped before it is sent. You can't remove yourself or the last manager. The FIRST call only asks: " +
        "the user must confirm (a form, or a confirmation_token to send back on a second call after the user says yes).",
      inputSchema: z.object({ email: z.email().max(254).describe("The person's email address"), confirmation_token: ConfirmationToken }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      if (!isManager) return notManager("remove people");
      const limited = await rateGuard();
      if (limited) return limited;
      try {
        // Check first, so the user is never asked to confirm something that can't happen; removeMember checks again.
        await checkRemovable(tenant, args.email);
        const ask = await confirmGate("remove_member", args, `Remove ${args.email} from your company? They lose access on their next call.`, ctx);
        if (ask) return ask;
        const removed = await removeMember(tenant, args.email);
        return { content: [{ type: "text", text: `${removed.email} was removed from your company.` }], structuredContent: removed };
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get inventory settings",
      description: "Shows the company's inventory settings: currency, the default reorder level for new products, and the purchase-order approval limit (orders above it need a manager).",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const s = await inTx((tx) => readSettings(tx, tenant.orgId));
        const text = `Currency ${s.currency}. Default reorder level ${s.default_reorder_level}. Purchase orders above ${money(s.approval_limit, s.currency)} need a manager's approval; at or below it they are approved automatically.`;
        return { content: [{ type: "text", text }], structuredContent: { ...s } };
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Change inventory settings (manager only)",
      description: "Changes the company's currency, default reorder level or purchase-order approval limit. Managers only. Give only the settings to change.",
      inputSchema: z.object({
        currency: z.enum(CURRENCIES).optional().describe("Currency for costs and totals"),
        default_reorder_level: z.number().int().min(0).max(100_000).optional().describe("Reorder level for new products"),
        approval_limit: z.number().min(0).max(1_000_000_000).optional().describe("Orders with a total ABOVE this need a manager's approval"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (change) => {
      if (!isManager) return notManager("change settings");
      const limited = await rateGuard();
      if (limited) return limited;
      try {
        const s = await inTx((tx) => updateSettings(tx, tenant.orgId, change));
        return { content: [{ type: "text", text: `Saved. Currency ${s.currency}, default reorder level ${s.default_reorder_level}, approval limit ${money(s.approval_limit, s.currency)}.` }], structuredContent: { ...s } };
      } catch (err) {
        return failure(err);
      }
    },
  );

  // ------------------------------------------------------------------ stock

  registerAppTool(
    server,
    "list_stock",
    {
      title: "Show stock levels",
      description:
        "Lists the company's products with stock ON HAND, ON ORDER (open purchase orders), reorder level and status (ok, low, out), " +
        "sorted by SKU, paged. Use it for 'what's in stock', 'what's running low' (low_only=true), 'how many X do we have' (search) " +
        "or one supplier's products. In clients with screens it shows a STOCK TABLE with a low-stock filter and paging; the text has the same rows. " +
        "For a picture of the whole stockroom use show_inventory_dashboard; to reorder use open_reorder_form.",
      inputSchema: z.object({
        search: z.string().trim().min(1).max(60).optional().describe("Part of a SKU or product name"),
        low_only: z.boolean().optional().describe("Only products at or below their reorder level"),
        supplier: z.string().trim().min(1).max(120).optional().describe("Only this supplier's products (exact name)"),
        cursor: z.string().max(100).optional().describe("next_cursor from the previous page"),
        limit: z.number().int().min(1).max(30).default(15).describe("Products per page (1 to 30)"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.stockTable } },
    },
    async (input) => {
      try {
        const list = await inTx((tx) => listStock(tx, tenant.orgId, input));
        const text =
          (list.rows.length === 0
            ? input.low_only
              ? "Nothing is at or below its reorder level."
              : "No products match."
            : `${list.totals.products} products (${list.totals.low} low, ${list.totals.out} out):${NL}` +
              list.rows.map((r) => `- ${r.sku} ${r.name}: ${r.on_hand} ${r.unit} on hand${r.on_order ? `, ${r.on_order} on order` : ""}, reorder at ${r.reorder_level} [${r.status}]`).join(NL)) +
          (list.next_cursor ? `${NL}More: call list_stock again with cursor "${list.next_cursor}".` : "");
        return { content: [{ type: "text", text }], structuredContent: { ...list } };
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "get_product",
    {
      title: "Get one product",
      description: "Shows one product by SKU: stock on hand and on order, reorder level and quantity, cost, supplier, and its last 10 stock movements.",
      inputSchema: z.object({ sku: Sku }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ sku }) => {
      try {
        const p = await inTx((tx) => getProduct(tx, tenant.orgId, sku));
        const r = p.product;
        const text =
          `${r.sku} ${r.name}: ${r.on_hand} ${r.unit} on hand, ${r.on_order} on order, reorder at ${r.reorder_level} (usual order ${r.reorder_qty}), ` +
          `cost ${r.unit_cost} each, supplier ${r.supplier ?? "none"} [${r.status}].${NL}Recent movements:${NL}` +
          (p.recent_movements.length ? untrusted("movements", p.recent_movements.map((m) => `- ${m.at} ${m.kind} ${m.quantity > 0 ? "+" : ""}${m.quantity}${m.reason ? ` (${m.reason})` : ""}${m.po ? ` ${m.po}` : ""}`).join(NL)) : "none");
        return { content: [{ type: "text", text }], structuredContent: { ...p } };
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "list_suppliers",
    {
      title: "List suppliers",
      description: "Lists the company's suppliers with email, phone, lead time in days, payment terms, how many products each supplies, and their notes. " + UNTRUSTED_NOTE,
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const rows = await inTx((tx) => listSuppliers(tx, tenant.orgId));
        const text = rows.length
          ? rows.map((s) => `- ${s.name}: lead time ${s.lead_time_days} days, ${s.payment_terms}, ${s.products} products${s.email ? `, ${s.email}` : ""}`).join(NL) +
            (rows.some((s) => s.notes) ? `${NL}${untrusted("supplier notes", rows.filter((s) => s.notes).map((s) => `${s.name}: ${s.notes}`).join(NL))}` : "")
          : "No suppliers yet.";
        return { content: [{ type: "text", text }], structuredContent: { suppliers: rows } };
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock change",
      description:
        "Records one change to a product's stock: kind 'receive' (goods in, outside a purchase order), 'sale' (goods out), 'adjust' " +
        "(+/- correction with a reason, e.g. damaged), or 'count' (the number counted on the shelf; the difference is recorded). " +
        "For a delivery against a purchase order use confirm_delivery instead. Returns the new stock level.",
      inputSchema: z.object({
        sku: Sku,
        kind: z.enum(MOVEMENT_KINDS).describe("receive, sale, adjust or count"),
        quantity: z.number().int().min(-100_000).max(100_000).describe("receive/sale: how many (positive). adjust: + or - change. count: the number on the shelf"),
        reason: z.string().trim().min(1).max(200).optional().describe("Why (required for adjust), e.g. 'damaged in storage'"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      const limited = await rateGuard();
      if (limited) return limited;
      try {
        const r = await inTx((tx) => recordMovement(tx, tenant.orgId, tenant.userId, input));
        const text = r.recorded
          ? `Recorded ${r.kind} for ${r.sku} ${r.name}: ${r.change > 0 ? "+" : ""}${r.change}. On hand ${r.on_hand_before} → ${r.on_hand} [${r.status}].` +
            (r.status !== "ok" ? " It is at or below its reorder level: offer open_reorder_form." : "")
          : `No change: ${r.sku} already has ${r.on_hand} on hand.`;
        return { content: [{ type: "text", text }], structuredContent: r };
      } catch (err) {
        return failure(err);
      }
    },
  );

  // ------------------------------------------------------- reorder and PO draft

  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open the reorder form",
      description:
        "Shows what needs reordering: products at or below their reorder level after counting what is already on order, grouped by " +
        "supplier, each with a suggested quantity. Use it when the user wants to reorder, restock, or asks 'what should we order?'. " +
        "In clients with screens it shows a REORDER FORM where the user edits quantities and adds them to their purchase-order draft; " +
        "otherwise use the text and add_to_po_draft.",
      inputSchema: z.object({ supplier: z.string().trim().min(1).max(120).optional().describe("Only this supplier (exact name)") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.reorderForm } },
    },
    async ({ supplier }) => {
      try {
        const draft = await userState().getDraft();
        const form = await inTx(async (tx) => ({
          currency: (await readSettings(tx, tenant.orgId)).currency,
          supplier: supplier ?? null,
          suggestions: await reorderSuggestions(tx, tenant.orgId, supplier),
          draft: draft && draft.lines.length ? await draftView(tx, draft) : null,
        }));
        const text = form.suggestions.length
          ? `${form.suggestions.length} products need reordering:${NL}` +
            form.suggestions.map((s) => `- ${s.sku} ${s.name} (${s.supplier ?? "no supplier"}): ${s.on_hand} on hand${s.on_order ? ` + ${s.on_order} on order` : ""}, reorder at ${s.reorder_level}; suggest ${s.suggested_qty}`).join(NL) +
            `${NL}Add the lines the user wants with add_to_po_draft (one supplier per order).`
          : "Nothing needs reordering: every product is above its reorder level, counting what's on order.";
        return { content: [{ type: "text", text }], structuredContent: form };
      } catch (err) {
        return failure(err);
      }
    },
  );

  registerAppTool(
    server,
    "add_to_po_draft",
    {
      title: "Add to the purchase-order draft",
      description:
        "Sets a product's quantity in the user's purchase-order DRAFT, which is kept between messages: adds it, changes it ('make it 50') " +
        "or removes it (quantity 0). Optional notes for the supplier. Nothing is ordered until submit_po_draft. Shows the draft.",
      inputSchema: z.object({
        sku: Sku,
        quantity: z.number().int().min(0).max(PO_LIMITS.maxQuantity).describe("How many to order; 0 removes the product"),
        notes: z.string().max(PO_LIMITS.notes).optional().describe("Notes for the supplier, e.g. 'deliver to the back door'"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.poCard } },
    },
    async ({ sku, quantity, notes }) => {
      const limited = await rateGuard();
      if (limited) return limited;
      try {
        // The product must exist in THIS company before it goes into the draft.
        if (quantity > 0) await inTx((tx) => productForOrder(tx, tenant.orgId, sku));
        const r = await userState().setLine(sku, quantity, notes);
        if (!r.ok) return failure(new ToolInputError(r.reason));
        const view = await inTx((tx) => draftView(tx, r.draft));
        const card: PoCard = { kind: "draft", draft: view };
        return { content: [{ type: "text", text: draftText(view) }], structuredContent: card };
      } catch (err) {
        return failure(err);
      }
    },
  );

  registerAppTool(
    server,
    "view_po_draft",
    {
      title: "Show the purchase-order draft",
      description: "Shows the user's purchase-order draft: products, quantities, costs, supplier and total. In clients with screens it shows a PURCHASE-ORDER CARD with Submit and Clear buttons.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.poCard } },
    },
    async () => {
      try {
        const draft = await userState().getDraft();
        const view = await inTx((tx) => draftView(tx, draft));
        const card: PoCard = { kind: "draft", draft: view };
        return { content: [{ type: "text", text: draftText(view) }], structuredContent: card };
      } catch (err) {
        return failure(err);
      }
    },
  );

  registerAppTool(
    server,
    "clear_po_draft",
    {
      title: "Clear the purchase-order draft",
      description: "Empties the user's purchase-order draft. Nothing that was already submitted is affected.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.poCard } },
    },
    async () => {
      const limited = await rateGuard();
      if (limited) return limited;
      await userState().clearDraft();
      const card: PoCard = { kind: "draft", draft: { currency: "", lines: [], notes: null, total: 0, suppliers: [], missing: [] } };
      return { content: [{ type: "text", text: "The purchase-order draft is now empty." }], structuredContent: card };
    },
  );

  registerAppTool(
    server,
    "submit_po_draft",
    {
      title: "Submit the purchase order",
      description:
        "Turns the user's draft into a purchase order for its supplier and starts its approval: at or under the company's approval limit " +
        "it is approved and sent to the supplier automatically; above it, it waits for a manager (approve_purchase_order) with daily reminders. " +
        "Then it waits for the delivery (confirm_delivery). Needs the Team or Business plan. Only submit after the user said to.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.poCard } },
    },
    async () => {
      const limited = await rateGuard();
      if (limited) return limited;
      const state = userState();
      const begin = await state.beginSubmit();
      if (!begin.ok) return failure(new ToolInputError(begin.reason));
      let created: Awaited<ReturnType<typeof createPurchaseOrder>>;
      try {
        created = await inTx((tx) => createPurchaseOrder(tx, tenant.orgId, tenant.userId, begin.draft.lines, begin.draft.notes));
      } catch (err) {
        await state.abortSubmit(begin.submitId); // the draft is still there
        return failure(err);
      }
      await state.finishSubmit(begin.submitId);
      // The order is saved; now its Workflow. The id names the company, the params carry the envelope.
      const id = poWorkflowId(tenant.orgId, created.po_id);
      try {
        await span("workflow.create", () => env.PO_WORKFLOW.create({ id, params: { envelope: tenantEnvelope(tenant), poId: created.po_id } }));
        await inTx((tx) => tx.query("UPDATE purchase_orders SET workflow_id = $3 WHERE org_id = $1 AND po_id = $2", [tenant.orgId, created.po_id, id]));
      } catch (err) {
        console.error(JSON.stringify({ org: tenant.orgId, po: created.po, event: "workflow_start_failed", error: (err as Error)?.name }));
        // Without its Workflow the order would never be sent: cancel it, say so, keep nothing half-done.
        await inTx(async (tx) => {
          await tx.query("UPDATE purchase_orders SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND po_id = $2", [tenant.orgId, created.po_id]);
          await activity(tx, tenant.orgId, created.po_id, "stopped", "server", "Could not start its approval process");
        }).catch(() => {});
        return failure(new ToolInputError(`${created.po} was saved but its approval process couldn't start, so it was cancelled. Add the products again and resubmit in a minute.`));
      }
      try {
        const order = await inTx((tx) => getPurchaseOrder(tx, tenant.orgId, created.po));
        const next = created.needs_manager
          ? `It is above the ${money(created.approval_limit, created.currency)} approval limit, so it waits for a manager${isManager ? " (you can approve it: approve_purchase_order)" : ""}.`
          : "It is within the approval limit, so it is approved and sent to the supplier automatically in a moment.";
        const card: PoCard = { kind: "order", order, can_manage: isManager };
        return { content: [{ type: "text", text: `${created.po} for ${created.supplier}, ${money(created.total, created.currency)}, submitted. ${next}` }], structuredContent: card };
      } catch (err) {
        return failure(err);
      }
    },
  );

  // ------------------------------------------------------------------ purchase orders

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description: "Lists the company's purchase orders, newest first: number, status, supplier, total and line count. Filter by status, or 'open' for everything not yet received or cancelled.",
      inputSchema: z.object({
        status: z.enum(["open", ...PO_STATUSES]).optional().describe("open, pending_approval, approved, sent, received or cancelled"),
        limit: z.number().int().min(1).max(25).default(10).describe("How many (1 to 25)"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => {
      try {
        const r = await inTx((tx) => listPurchaseOrders(tx, tenant.orgId, input));
        const text = r.orders.length ? r.orders.map((o) => `- ${o.po} ${o.status} ${o.supplier}, ${o.lines} lines, ${money(o.total, r.currency)}, ${o.created_at}`).join(NL) : "No purchase orders match.";
        return { content: [{ type: "text", text }], structuredContent: r };
      } catch (err) {
        return failure(err);
      }
    },
  );

  registerAppTool(
    server,
    "get_purchase_order",
    {
      title: "Show a purchase order",
      description:
        "Shows one purchase order: status (waiting for approval, approved, sent, received, cancelled), supplier, lines with what was received, " +
        "and its history (approvals, sending, reminders, delivery). In clients with screens it shows a PURCHASE-ORDER CARD. " + UNTRUSTED_NOTE,
      inputSchema: z.object({ po: PoRefArg }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.poCard } },
    },
    async ({ po }) => {
      try {
        const order = await inTx((tx) => getPurchaseOrder(tx, tenant.orgId, po));
        const text =
          `${order.po} to ${order.supplier}: ${order.status.replace("_", " ")}, ${money(order.total, order.currency)}.` +
          (order.needs_manager ? " Above the approval limit: waiting for a manager." : "") +
          `${NL}Lines: ${order.lines.map((l) => `${l.sku} × ${l.quantity}${l.received_qty !== null ? ` (received ${l.received_qty})` : ""}`).join(", ")}.` +
          `${NL}History: ${order.activity.map((a) => `${a.at} ${a.kind}${a.detail ? ` (${a.detail})` : ""}`).join("; ")}` +
          (order.notes ? `${NL}${untrusted("order notes", order.notes)}` : "");
        const card: PoCard = { kind: "order", order, can_manage: isManager };
        return { content: [{ type: "text", text }], structuredContent: card };
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "approve_purchase_order",
    {
      title: "Approve a purchase order (manager only)",
      description:
        "Approves a purchase order that is waiting for a manager, so it is sent to the supplier. Managers only. The FIRST call asks the " +
        "user to confirm (a form, or a confirmation_token for a second call after the user says yes). The approval process re-checks the " +
        "approver is still a manager before it sends the order.",
      inputSchema: z.object({ po: PoRefArg, confirmation_token: ConfirmationToken }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      if (!isManager) return notManager("approve purchase orders");
      const limited = await rateGuard();
      if (limited) return limited;
      try {
        const order = await inTx((tx) => getPurchaseOrder(tx, tenant.orgId, args.po));
        if (order.status !== "pending_approval") return failure(new ToolInputError(`${order.po} is ${order.status.replace("_", " ")}, so there is nothing to approve.`));
        const ask = await confirmGate("approve_purchase_order", { ...args, po: order.po }, `Approve ${order.po} to ${order.supplier} for ${money(order.total, order.currency)}? It will be sent to the supplier.`, ctx);
        if (ask) return ask;
        const id = parsePoRef(order.po);
        if (!(await notifyWorkflow(id, "approve"))) return failure(new ToolInputError(`${order.po}'s approval process isn't reachable right now. Nothing was changed; try again in a minute.`));
        console.log(JSON.stringify({ audit: "po_approval_sent", org: tenant.orgId, user: tenant.userId, po: order.po, request: tenant.requestId }));
        return { content: [{ type: "text", text: `Approval sent for ${order.po}. It re-checks your manager role, then sends the order to ${order.supplier}; get_purchase_order shows it in a few seconds.` }], structuredContent: { po: order.po, approval: "sent" } };
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel a purchase order (manager only)",
      description:
        "Cancels a purchase order that hasn't been received yet (waiting, approved or sent); stock is not changed. Managers only. " +
        "The FIRST call asks the user to confirm (a form, or a confirmation_token for a second call after the user says yes).",
      inputSchema: z.object({ po: PoRefArg, reason: z.string().trim().min(3).max(200).describe("Why it is cancelled"), confirmation_token: ConfirmationToken }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      if (!isManager) return notManager("cancel purchase orders");
      const limited = await rateGuard();
      if (limited) return limited;
      try {
        const order = await inTx((tx) => getPurchaseOrder(tx, tenant.orgId, args.po));
        if (order.status === "received" || order.status === "cancelled") return failure(new ToolInputError(`${order.po} is already ${order.status}, so it can't be cancelled.`));
        const ask = await confirmGate("cancel_purchase_order", { ...args, po: order.po }, `Cancel ${order.po} to ${order.supplier} (${money(order.total, order.currency)})? Reason: ${args.reason}.${order.status === "sent" ? " It was already sent: tell the supplier too." : ""}`, ctx);
        if (ask) return ask;
        const r = await inTx((tx) => cancelPurchaseOrder(tx, tenant.orgId, tenant.userId, order.po, args.reason));
        await notifyWorkflow(r.po_id, "cancel");
        return { content: [{ type: "text", text: `${r.po} was cancelled.${order.status === "sent" ? ` It had been sent, so let ${order.supplier} know.` : ""}` }], structuredContent: { po: r.po, status: r.status } };
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "confirm_delivery",
    {
      title: "Confirm a delivery",
      description:
        "Records that a purchase order's delivery arrived: adds the received quantities to stock and closes the order. By default everything " +
        "ordered was received; for a short delivery give the received quantity of each short product. Only for an order that was sent. A second call adds nothing.",
      inputSchema: z.object({
        po: PoRefArg,
        received: z
          .array(z.object({ sku: Sku, quantity: z.number().int().min(0).max(PO_LIMITS.maxQuantity).describe("How many arrived") }))
          .max(PO_LIMITS.lines)
          .optional()
          .describe("Only for products that arrived short or over; the rest count as fully received"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ po, received }) => {
      const limited = await rateGuard();
      if (limited) return limited;
      try {
        const r = await inTx((tx) => confirmDelivery(tx, tenant.orgId, tenant.userId, po, received));
        await notifyWorkflow(r.po_id, "delivered");
        const short = r.lines.filter((l) => l.short > 0);
        const text = `${r.po} received: ${r.lines.map((l) => `${l.sku} +${l.received}`).join(", ")} added to stock.` + (short.length ? ` Short: ${short.map((s) => `${s.sku} ${s.short}`).join(", ")}; reorder them if needed.` : "");
        return { content: [{ type: "text", text }], structuredContent: { po: r.po, status: r.status, lines: r.lines } };
      } catch (err) {
        return failure(err);
      }
    },
  );

  // ------------------------------------------------------------------ dashboard

  registerAppTool(
    server,
    "show_inventory_dashboard",
    {
      title: "Show the inventory dashboard",
      description:
        "Shows a KPI DASHBOARD of the stockroom with only the panels the user's question needs: kpis (stock value, low/out counts, open " +
        "orders, awaiting approval, late deliveries), low_stock, open_orders, top_movers (best sellers in the last N days), by_supplier " +
        "(stock value per supplier). E.g. 'how is the stockroom doing?' → kpis, low_stock, open_orders; 'what sells fastest?' → top_movers. " +
        "For a list of products use list_stock instead.",
      inputSchema: z.object({
        panels: z.array(z.enum(PANELS)).min(1).max(5).optional().describe(`Which panels, in any order (default ${DEFAULT_PANELS.join(", ")})`),
        title: z.string().trim().min(1).max(80).optional().describe("A short title that matches the user's question"),
        days: z.number().int().min(7).max(90).default(30).describe("Period for top_movers, in days"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.dashboard } },
    },
    async ({ panels, title, days }) => {
      try {
        const d = await inTx((tx) => buildDashboard(tx, tenant.orgId, panels ?? DEFAULT_PANELS, title, days));
        return { content: [{ type: "text", text: dashboardText(d) }], structuredContent: { ...d } };
      } catch (err) {
        return failure(err);
      }
    },
  );

  // ------------------------------------------------------------------ plan and billing

  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "My plan and usage",
      description:
        "Shows the company's Stockroom Inventory plan (Free, Team or Business), this month's usage against its limit, when usage resets, and " +
        "whether purchase orders are included. Use it when the user asks what plan they are on or how much they have used, or after an upgrade. " +
        "Costs nothing. Shows a small screen with no checkout (use upgrade_plan to pay).",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.myPlan } },
    },
    async () => {
      const now = Date.now();
      const state = await planStateFor(tenant.orgId);
      const plan = effectivePlan(state, defaultPlan());
      const month = usageMonth(now);
      const used = await companyStateFor(env.USER_STATE, tenant.orgId).getUsage(month);
      const mine: MyPlan = {
        plan: plan.id,
        name: plan.name,
        price_usd: plan.priceUsd,
        status: state?.status ?? "active",
        month,
        used,
        limit: plan.monthlyUnits,
        resets_on: nextReset(now),
        background_jobs: plan.backgroundJobs,
        can_upgrade: canManageBilling(tenant.role),
        pricing_url: pricingUrl(),
      };
      const text =
        `Plan: ${plan.name}${plan.priceUsd ? ` ($${plan.priceUsd}/month)` : ""}, ${mine.status}. Used ${used.toLocaleString("en-US")} of ` +
        `${plan.monthlyUnits.toLocaleString("en-US")} units in ${month}; resets on ${mine.resets_on}. Purchase orders: ` +
        `${plan.backgroundJobs ? "included" : "not included (Team or Business)"}. Plans: ${mine.pricing_url}`;
      return { content: [{ type: "text", text }], structuredContent: mine };
    },
  );

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Starts an upgrade of the company's Stockroom Inventory plan to Team or Business by opening Stripe Checkout (test mode) in the user's " +
        "browser. Managers (company owners and admins) only. Never ask for card details in the chat: payment happens only on Stripe's page. The plan " +
        "changes when Stripe confirms the payment, not when this tool returns; afterwards call get_my_plan to check.",
      inputSchema: z.object({ plan: z.enum(["team", "business"]).describe("The plan to move to") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args, ctx) => {
      const req = (ctx as { mcpReq?: ToolRequestView } | undefined)?.mcpReq ?? {};
      const key = await confirmKey(env.BETTER_AUTH_SECRET);
      const binding = { orgId: tenant.orgId, userId: tenant.userId, tool: "upgrade_plan", args };

      // The retry after the browser step: NOTHING changes here; only Stripe's signed webhook does.
      const back = inputResponse(req.inputResponses, CHECKOUT_FIELD);
      if (back.kind === "elicit") {
        const v = await verifyConfirmation(key, req.requestState?.(), binding, Date.now());
        if (!v.ok) return failure(new ToolInputError(`${REFUSAL_TEXT[v.reason]} Call upgrade_plan again to get a new checkout link.`));
        const plan = await currentPlan(tenant.orgId);
        const text =
          back.action === "accept"
            ? `Checkout opened. The plan changes once Stripe confirms the payment (usually within a minute). The company is on ${plan.name} right now; call get_my_plan to check again.`
            : `The user didn't open the checkout. Nothing changed; the company is still on ${plan.name}.`;
        return { content: [{ type: "text", text }], structuredContent: { plan: plan.id, checkout: back.action } };
      }

      if (!canManageBilling(tenant.role)) {
        console.log(JSON.stringify({ audit: "upgrade_refused", org: tenant.orgId, user: tenant.userId, reason: "not_manager", request: tenant.requestId }));
        return failure(new ToolInputError("Only a manager (company owner or admin) can change the plan. Ask one of them to upgrade. Nothing was changed."));
      }
      const limited = await rateGuard();
      if (limited) return limited;
      const current = await currentPlan(tenant.orgId);
      const wanted = PLANS[args.plan];
      if (current.monthlyUnits >= wanted.monthlyUnits) {
        return { content: [{ type: "text", text: `The company is already on ${current.name}, which includes everything in ${wanted.name}. Nothing to do.` }], structuredContent: { plan: current.id, unchanged: true } };
      }
      const vars = env as unknown as { STRIPE_SECRET_KEY?: string; STRIPE_PRICE_TEAM?: string; STRIPE_PRICE_BUSINESS?: string };
      const priceId = args.plan === "team" ? vars.STRIPE_PRICE_TEAM : vars.STRIPE_PRICE_BUSINESS;
      if (!vars.STRIPE_SECRET_KEY || !priceId) return failure(new ToolInputError("Billing isn't set up on this server yet, so the plan can't be changed. Tell the user."));

      let url: string;
      try {
        const session = await createCheckoutSession(vars.STRIPE_SECRET_KEY, {
          priceId,
          ref: await companyRef(env.BETTER_AUTH_SECRET, tenant.orgId),
          plan: args.plan,
          successUrl: `${env.BASE_URL}/billing/success`,
          cancelUrl: `${env.BASE_URL}/billing/cancel`,
          idempotencyKey: `${tenant.orgId}:${args.plan}:${tenant.requestId}`,
        });
        // Recorded against THIS company before anyone can pay: the webhook confirms the company from this row.
        await withBillingDb((billingDb) => forTenant(billingDb, tenant.orgId, (tx) => recordCheckout(tx, tenant.orgId, session.id, args.plan, tenant.userId)));
        url = session.url;
      } catch (err) {
        console.error(JSON.stringify({ org: tenant.orgId, event: "checkout_failed", error: (err as Error)?.message?.slice(0, 80) }));
        return failure(new ToolInputError("Stripe couldn't start a checkout right now. Nothing was charged or changed; try again in a minute."));
      }
      console.log(JSON.stringify({ audit: "checkout_created", org: tenant.orgId, user: tenant.userId, plan: args.plan, request: tenant.requestId }));

      const message = `Upgrade Stockroom Inventory to ${wanted.name} ($${wanted.priceUsd}/month, ${wanted.monthlyUnits.toLocaleString("en-US")} units). Pay on Stripe's secure page (test mode: card 4242 4242 4242 4242).`;
      const caps = req.envelope?.["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: { url?: unknown } } | undefined;
      if (caps?.elicitation?.url) {
        const sealed = await sealConfirmation(key, binding, Date.now());
        return inputRequired({ inputRequests: { [CHECKOUT_FIELD]: inputRequired.elicitUrl({ message, url }) }, requestState: sealed });
      }
      const text = `${message}\n\nGive the user this link to open in their browser (it expires in 24 hours): ${url}\nThe plan changes only when Stripe confirms the payment; then call get_my_plan.`;
      return { content: [{ type: "text", text }], structuredContent: { checkout_url: url, plan: args.plan } };
    },
  );

  return server;
}
