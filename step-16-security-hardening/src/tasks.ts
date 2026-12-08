import { z } from "zod";
import { ToolInputError, forTenant } from "./orders";
import { type Period, startReport } from "./report-start";
import type { ReportParams } from "./report-workflow";
import { type ReportRow, SIZE_EVENT, type SizeAnswer, endReport, parseConfirmStage, periodLabel, readReport, reportBelongsTo, setStage } from "./reports";
import type { Sql } from "./sales";
import type { TenantContext } from "./tenant";

/**
 * Step 14: the MCP Tasks extension (io.modelcontextprotocol/tasks), on top of step 13's Workflow.
 *
 * A task handle IS a report id (rpt-<orgId>-<uuid>), which IS the Workflow instance id. So any
 * copy of this stateless Worker can answer for any task: the state lives in the Workflow engine
 * and in the company's `reports` row, never in memory.
 *
 *   tools/call generate_sales_report  → { resultType: "task", taskId, status: "working", … }
 *   tasks/get                          → the task now: working (stage as statusMessage),
 *                                        input_required (a form: confirm a report longer than a year),
 *                                        completed (the report as the tool's result), failed, cancelled
 *   tasks/update                       → the starter's answer to the form, sent to the run as an event
 *   tasks/cancel                       → terminates the Workflow run and records why
 *
 * These calls are handled here, before the MCP SDK, because the SDK has no Tasks support yet.
 * Every one runs AFTER the auth gate: the caller's company and user come from the verified token,
 * and membership was re-checked against the database for this request.
 *
 * Clients that don't declare the extension never get a task: generate_sales_report then runs as
 * a plain tool, and step 13's start_sales_report / get_report_status stay as the fallback.
 */

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const TASK_TOOL = "generate_sales_report";
/** The key of the one input request a report task can ask. Never reused for anything else. */
export const CONFIRM_KEY = "confirm_size";
export const TASK_POLL_MS = 3_000;
/** How long a client may keep a handle. Reports stay in the database; 7 days is a promise, not a purge. */
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** generate_sales_report's input, shared by the task path and the plain tool. */
export const GenerateArgs = z.object({
  from: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "use YYYY-MM").describe("First month of the report, YYYY-MM, e.g. 2025-07"),
  months: z.number().int().min(1).max(24).describe("How many whole months, 1 to 24. More than 12 asks the user to confirm first."),
});

type Json = Record<string, unknown>;
export interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Json;
}

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

export interface TaskDeps {
  tenant: TenantContext;
  db: () => Promise<Sql>;
  workflow: Workflow<ReportParams>;
  /** The step 11 rate limit for write calls; returns a message when the caller must wait. */
  rateLimited: () => Promise<string | null>;
  now?: () => Date;
}

/** True only if THIS request says the client supports Tasks (it is declared per request). */
export function declaresTasks(params: Json | undefined): boolean {
  const meta = params?._meta as Json | undefined;
  const caps = meta?.["io.modelcontextprotocol/clientCapabilities"] as { extensions?: Json } | undefined;
  return !!caps?.extensions && typeof caps.extensions === "object" && TASKS_EXTENSION in caps.extensions;
}

const reply = (id: RpcRequest["id"], result: Json) => ({ jsonrpc: "2.0", id: id ?? null, result });
const fail = (id: RpcRequest["id"], code: number, message: string, data?: Json) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: data ? { code, message, data } : { code, message },
});
/** Unknown, expired, malformed and OTHER COMPANIES' ids all get this same answer: a guessed id reveals nothing. */
const notFound = (id: RpcRequest["id"]) => fail(id, -32602, "Failed to retrieve task: Task not found");

// ------------------------------------------------------------------ the task view

const money = (n: string) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });

/** The finished report as a tool result: the same for every poll, so a completed task never changes. */
export function reportResult(row: ReportRow) {
  const s = row.summary!;
  const label = s.period ? periodLabel(s.period.from, s.period.months) : String(s.year);
  const text = [
    `Sales report ${row.report_id} (${label}) is ready.`,
    `${s.orders} orders, ${s.units} units, revenue PKR ${money(s.revenue)}. Best month: ${s.best_month ?? "none"}.`,
    `Top products: ${s.top_products.map((p) => `${p.name} (PKR ${money(p.revenue)})`).join(", ") || "none"}.`,
    `Top customers: ${s.top_customers.map((c) => `${c.name} (PKR ${money(c.revenue)})`).join(", ") || "none"}.`,
    "Publishing it needs a company admin's approval (approve_report); get_report_status shows whether it is published.",
  ].join("\n");
  return { content: [{ type: "text", text }], structuredContent: { report_id: row.report_id, label, ...s }, isError: false };
}

/**
 * Maps the report row (and the engine's own status) to a task. The row is the source of truth;
 * the engine adds what the row can't know (a step that failed for good, a terminated run).
 */
export function taskFromReport(row: ReportRow, engine: string): Json {
  const base = {
    taskId: row.report_id,
    createdAt: row.created_iso,
    lastUpdatedAt: row.updated_iso,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_MS,
  };
  const at = (status: TaskStatus, extra: Json = {}) => ({ resultType: "complete", ...base, status, ...extra });

  if (row.summary) return at("completed", { result: reportResult(row) }); // ready, published, or later expired/refused
  if (row.status === "failed") {
    const message = row.stop_reason ?? "The report job failed.";
    return at("failed", { statusMessage: message, error: { code: -32603, message } });
  }
  if (row.status === "refused" || row.status === "expired") return at("cancelled", { statusMessage: row.stop_reason ?? "Stopped." });
  // Still running, as far as the row knows.
  if (engine === "errored") {
    const message = `The report job failed while ${row.stage}. Start a new report.`;
    return at("failed", { statusMessage: message, error: { code: -32603, message } });
  }
  if (engine === "terminated") return at("cancelled", { statusMessage: "Cancelled." });
  const ask = parseConfirmStage(row.stage);
  if (ask) {
    return at("input_required", {
      statusMessage: `Waiting for you to confirm a ${ask.months}-month report.`,
      inputRequests: {
        [CONFIRM_KEY]: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message:
              `This report covers ${ask.months} months of orders (${ask.label}), more than a year, so it is a bigger job. ` +
              "Build it?",
            requestedSchema: {
              type: "object",
              properties: {
                confirm: { type: "boolean", title: `Build the ${ask.months}-month report`, description: "Yes builds it; no cancels it." },
              },
              required: ["confirm"],
            },
          },
        },
      },
    });
  }
  return at("working", { statusMessage: row.stage });
}

// --------------------------------------------------------------- the dispatcher

/**
 * Handles one JSON-RPC message if it belongs to the Tasks extension, and returns the response.
 * Returns null for everything else, which then goes to the MCP SDK as usual.
 */
export async function handleTaskRpc(msg: RpcRequest, deps: TaskDeps): Promise<Json | null> {
  const isTaskMethod = msg.method.startsWith("tasks/");
  const isTaskCall = msg.method === "tools/call" && msg.params?.name === TASK_TOOL && declaresTasks(msg.params);
  if (!isTaskMethod && !isTaskCall) return null;
  if (isTaskMethod && !declaresTasks(msg.params)) {
    return fail(msg.id, -32021, "Missing required client capability", { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
  }
  try {
    if (isTaskCall) return await createTask(msg, deps);
    switch (msg.method) {
      case "tasks/get":
        return await getTask(msg, deps);
      case "tasks/update":
        return await updateTask(msg, deps);
      case "tasks/cancel":
        return await cancelTask(msg, deps);
      default:
        return fail(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  } catch (err) {
    console.error(JSON.stringify({ org: deps.tenant.orgId, method: msg.method, event: "task_rpc_failed", error: (err as Error)?.name }));
    return fail(msg.id, -32603, "The task couldn't be handled right now. Try again in a moment.");
  }
}

/** A plain tool result (not a task), for input the task can't start with. */
const toolError = (id: RpcRequest["id"], text: string) =>
  reply(id, { resultType: "complete", content: [{ type: "text", text }], isError: true });

async function createTask(msg: RpcRequest, deps: TaskDeps): Promise<Json> {
  const parsed = GenerateArgs.safeParse(msg.params?.arguments ?? {});
  if (!parsed.success) return toolError(msg.id, `Invalid input: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const limited = await deps.rateLimited();
  if (limited) return toolError(msg.id, limited);
  let started;
  try {
    started = await startReport(deps.tenant, deps.db, deps.workflow, parsed.data as Period, deps.now?.() ?? new Date());
  } catch (err) {
    if (err instanceof ToolInputError) return toolError(msg.id, err.message);
    throw err;
  }
  if (!started.ok) return toolError(msg.id, started.message);
  // The row exists and the run is created, so tasks/get already resolves for this id (a MUST).
  const row = await forTenant(await deps.db(), deps.tenant.orgId, (tx) => readReport(tx, deps.tenant.orgId, started.reportId));
  return reply(msg.id, {
    resultType: "task",
    taskId: started.reportId,
    status: "working",
    statusMessage: `Started the ${started.label} report (${started.months} months).`,
    createdAt: row.created_iso,
    lastUpdatedAt: row.updated_iso,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_MS,
  });
}

/** The company's report for this task id, or null. Checks the company in the id BEFORE any lookup. */
async function ownReport(msg: RpcRequest, deps: TaskDeps): Promise<ReportRow | null> {
  const taskId = msg.params?.taskId;
  if (typeof taskId !== "string" || taskId.length > 120 || !reportBelongsTo(taskId, deps.tenant.orgId)) return null;
  try {
    return await forTenant(await deps.db(), deps.tenant.orgId, (tx) => readReport(tx, deps.tenant.orgId, taskId));
  } catch (err) {
    if (err instanceof ToolInputError) return null; // not in this company (row-level security hides others)
    throw err;
  }
}

async function engineStatus(deps: TaskDeps, id: string): Promise<string> {
  try {
    return (await (await deps.workflow.get(id)).status()).status;
  } catch {
    return "unknown"; // the row is the source of truth; the engine view is extra
  }
}

async function getTask(msg: RpcRequest, deps: TaskDeps): Promise<Json> {
  const row = await ownReport(msg, deps);
  if (!row) return notFound(msg.id);
  const engine = row.status === "running" ? await engineStatus(deps, row.report_id) : "n/a";
  return reply(msg.id, taskFromReport(row, engine));
}

// ------------------------------------------- answering and cancelling (shared)
// Used by tasks/update and tasks/cancel AND by the fallback tools confirm_sales_report and
// cancel_sales_report, so a client without Tasks can do the same, under the same rules.

export type AnswerOutcome = "sent" | "not_asked" | "not_starter";

/** Sends the starter's yes or no to a run that is waiting for it. */
export async function answerSize(deps: Pick<TaskDeps, "tenant" | "db" | "workflow">, row: ReportRow, accept: boolean): Promise<AnswerOutcome> {
  // Only the person who started the report may answer its question (same company AND same user).
  if (row.started_by !== deps.tenant.userId) return "not_starter";
  if (row.status !== "running" || !parseConfirmStage(row.stage)) return "not_asked";
  const payload: SizeAnswer = { userId: deps.tenant.userId, accept };
  await (await deps.workflow.get(row.report_id)).sendEvent({ type: SIZE_EVENT, payload });
  // Move the stage on at once, so the next poll doesn't ask the same question again.
  await forTenant(await deps.db(), deps.tenant.orgId, (tx) =>
    setStage(tx, deps.tenant.orgId, row.report_id, accept ? "answer received; continuing" : "answer received; cancelling"),
  );
  return "sent";
}

export type CancelOutcome = "cancelled" | "nothing_to_cancel" | "forbidden";

/** Terminates the report's Workflow run and records why. Starter or a company admin only. */
export async function cancelRun(deps: Pick<TaskDeps, "tenant" | "db" | "workflow">, row: ReportRow): Promise<CancelOutcome> {
  const isStarter = row.started_by === deps.tenant.userId;
  if (!isStarter && deps.tenant.role !== "admin") return "forbidden";
  // A report that is already ready or stopped has nothing left to cancel.
  if (row.status !== "running") return "nothing_to_cancel";
  try {
    await (await deps.workflow.get(row.report_id)).terminate();
  } catch {
    /* already finished or never started: the row below still records the cancellation */
  }
  const reason = isStarter ? "Cancelled by the person who started it, before it finished." : "Cancelled by a company admin before it finished.";
  await forTenant(await deps.db(), deps.tenant.orgId, (tx) => endReport(tx, deps.tenant.orgId, row.report_id, { status: "refused", reason }));
  return "cancelled";
}

async function updateTask(msg: RpcRequest, deps: TaskDeps): Promise<Json> {
  const row = await ownReport(msg, deps);
  if (!row) return notFound(msg.id);
  if (row.started_by !== deps.tenant.userId) return fail(msg.id, -32602, "Only the person who started this task can answer it.");
  const responses = msg.params?.inputResponses as Record<string, { action?: string; content?: { confirm?: unknown } }> | undefined;
  const answer = responses?.[CONFIRM_KEY];
  // Answers to a question that isn't outstanding (already answered, or never asked) are ignored.
  if (answer) await answerSize(deps, row, answer.action === "accept" && answer.content?.confirm === true);
  return reply(msg.id, { resultType: "complete" });
}

async function cancelTask(msg: RpcRequest, deps: TaskDeps): Promise<Json> {
  const row = await ownReport(msg, deps);
  if (!row) return notFound(msg.id);
  if ((await cancelRun(deps, row)) === "forbidden") {
    return fail(msg.id, -32602, "Only the person who started this report, or a company admin, can cancel it.");
  }
  return reply(msg.id, { resultType: "complete" });
}
