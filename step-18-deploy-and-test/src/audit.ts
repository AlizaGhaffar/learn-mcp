import type { TenantContext } from "./tenant";

/**
 * Step 16: the AUDIT LOG. One JSON line per tool call, written by the front door after the
 * call finishes, into Workers Logs (observability is on in wrangler.jsonc).
 *
 * Who (company, user, role), what (tool name and the NAMES of the arguments), when, how long,
 * and how it ended. Never argument values, results, tokens or customer data: an audit log that
 * leaks is a second breach. Fields start with the company, like every other log line.
 */
export type AuditOutcome = "ok" | "error" | "refused" | "rate_limited" | "confirmation_requested" | "input_required" | "cancelled" | "protocol_error";

export interface AuditEntry {
  audit: "tool_call";
  org: string;
  user: string;
  role: string;
  request: string;
  tool: string;
  arg_names: string[];
  outcome: AuditOutcome;
  /** Step 17: what KIND of failure, for counting in the dashboard (null when it went fine). */
  error_type: string | null;
  ms: number;
  at: string;
}

type Body = {
  error?: unknown;
  result?: { resultType?: string; isError?: boolean; structuredContent?: Record<string, unknown>; content?: { type?: string; text?: string }[] };
};

/** Pure, so it is tested without a Worker: how did this call end? */
export function outcomeOf(body: Body | null): AuditOutcome {
  if (!body || body.error) return "protocol_error";
  const r = body.result ?? {};
  const sc = r.structuredContent ?? {};
  if (r.resultType === "input_required") return "input_required";
  if (sc.refused) return "refused";
  if (sc.rate_limited) return "rate_limited";
  if (sc.confirmation_required) return "confirmation_requested";
  if (sc.cancelled) return "cancelled";
  return r.isError ? "error" : "ok";
}

/** The kind of failure, from the outcome and the result (never the message itself). */
export function errorTypeOf(body: Body | null): string | null {
  const outcome = outcomeOf(body);
  if (outcome === "protocol_error") {
    const code = (body?.error as { code?: unknown } | undefined)?.code;
    return typeof code === "number" ? `protocol:${code}` : "protocol";
  }
  if (outcome === "refused") return `refused:${String(body?.result?.structuredContent?.refused)}`;
  if (outcome === "rate_limited") return "rate_limited";
  if (outcome !== "error") return null;
  const text = body?.result?.content?.[0]?.text ?? "";
  if (text.startsWith("Forbidden (403)")) return "forbidden";
  if (text.startsWith("The sales database couldn")) return "database";
  return "tool_input";
}

export function auditEntry(tenant: TenantContext, params: Record<string, unknown> | undefined, body: Body | null, ms: number, now = new Date()): AuditEntry {
  const args = params?.arguments;
  return {
    audit: "tool_call",
    org: tenant.orgId,
    user: tenant.userId,
    role: tenant.role,
    request: tenant.requestId,
    tool: typeof params?.name === "string" ? params.name.slice(0, 64) : "(none)",
    // Names only, never values (an email, a note, a token).
    arg_names: args && typeof args === "object" && !Array.isArray(args) ? Object.keys(args).slice(0, 20).sort() : [],
    outcome: outcomeOf(body),
    error_type: errorTypeOf(body),
    ms,
    at: now.toISOString(),
  };
}

/** Reads a COPY of the finished JSON response, so the client still gets the original. */
export async function auditToolCall(tenant: TenantContext, rpc: { params?: Record<string, unknown> }, response: Response, ms: number): Promise<void> {
  let body: Body | null = null;
  try {
    body = (await response.clone().json()) as Body;
  } catch {
    /* not JSON: logged as a protocol error */
  }
  console.log(JSON.stringify(auditEntry(tenant, rpc.params, body, ms)));
}
