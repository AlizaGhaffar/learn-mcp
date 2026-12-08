import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Step 17: SPANS around the slow or risky parts of a request (database transactions, queue
 * sends, Workflow starts), tied together by the request id.
 *
 * Cloudflare's automatic tracing (observability.traces in wrangler.jsonc) already records each
 * binding call (D1, KV, Durable Objects, Queues, Workflows, outbound fetch) as a span of the
 * request's trace. These spans add what it can't know: WHICH company, which tool, and what the
 * step was for ("db.tx", "queue.send events"). Each one is a JSON log line with the request id,
 * so in Workers Logs one search (`trace = <request id>`) shows the whole request in order.
 *
 * The request's context is carried by AsyncLocalStorage (Node.js compatibility is on by default
 * for this compatibility date), so no function needs an extra parameter. Outside a request (the
 * Node tests, a queue consumer before it sets one) spans still run, just without a log line.
 */
export interface TraceContext {
  trace: string; // the request id
  org: string;
  user: string;
  tool?: string;
}

const store = new AsyncLocalStorage<TraceContext>();

/** Runs `fn` with this request's context available to every span inside it. */
export const withTrace = <T>(ctx: TraceContext, fn: () => Promise<T>): Promise<T> => store.run(ctx, fn);

export const currentTrace = (): TraceContext | undefined => store.getStore();

export interface SpanLine {
  span: string;
  trace: string;
  org: string;
  tool: string | null;
  ms: number;
  ok: boolean;
  error_type: string | null;
  attrs?: Record<string, string | number>;
}

/** What gets logged; exported so a test can check it never carries values or secrets. */
export function spanLine(name: string, ctx: TraceContext, ms: number, err: unknown, attrs?: Record<string, string | number>): SpanLine {
  return {
    span: name,
    trace: ctx.trace,
    org: ctx.org,
    tool: ctx.tool ?? null,
    ms,
    ok: err === undefined,
    // The error's KIND only: its message could hold SQL, a row or a connection detail.
    error_type: err === undefined ? null : ((err as Error)?.name ?? "error"),
    ...(attrs ? { attrs } : {}),
  };
}

/** Times `fn` as a span named `name` and logs one line when it ends, success or failure. */
export async function span<T>(name: string, fn: () => Promise<T>, attrs?: Record<string, string | number>): Promise<T> {
  const ctx = store.getStore();
  const started = Date.now();
  try {
    const out = await fn();
    if (ctx) console.log(JSON.stringify(spanLine(name, ctx, Date.now() - started, undefined, attrs)));
    return out;
  } catch (err) {
    if (ctx) console.log(JSON.stringify(spanLine(name, ctx, Date.now() - started, err ?? new Error("error"), attrs)));
    throw err;
  }
}
