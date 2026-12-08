import { ToolInputError, createOrder, forTenant } from "./orders";
import type { Sql } from "./sales";
import type { TenantContext } from "./tenant";
import type { TenantEnvelope } from "./tenant-keys";

/**
 * Step 12: bulk order imports through Cloudflare Queues.
 *
 *   bulk_import_orders (producer)          queue consumer (same Worker)
 *   ─────────────────────────────          ─────────────────────────────────────────
 *   check the CSV header and size          for each message (one batch of ≤50 rows):
 *   INSERT imports row (status queued)  →    re-check the starter's membership + role
 *   send ≤20 messages of ≤50 rows            write each row ONCE: an order, or why it failed
 *   answer with the import id at once        (keyed by company + import + row number)
 *
 * Delivery is AT LEAST ONCE: a batch can arrive twice, or two copies at the same time.
 * So nothing here is "add 1 to a counter". Each row has exactly one result row
 * (primary key org_id + import_id + row_no), each created order has a fixed ref
 * (unique per company), and a whole batch is one transaction: it all lands or none of it.
 *
 * This file has no Cloudflare imports, so the Node tests run it against real Postgres.
 */

export const IMPORT_LIMITS = { maxChars: 100_000, maxRows: 1_000, batchSize: 50 } as const;
export const CSV_HEADER = ["date", "customer", "product", "quantity"] as const;
/** Who may start a bulk import, and keep it running: a big write, so admins only. */
export const IMPORT_ROLES = ["admin", "owner"] as const;
/** A short reason stored in the database (its CHECK allows 300 characters). */
const short = (text: string) => (text.length <= 300 ? text : `${text.slice(0, 297)}...`);

// ------------------------------------------------------------------- the CSV

export interface ImportRow {
  /** 1 = the first data row under the header (blank lines are skipped and not counted). */
  row: number;
  fields: string[];
}

/** A tiny CSV reader: commas, "quoted, values" with "" for a quote, and \n or \r\n line ends. */
export function readCsv(text: string): string[][] {
  const lines: string[][] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") {
      fields.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      fields.push(field);
      lines.push(fields);
      fields = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || fields.length > 0) {
    fields.push(field);
    lines.push(fields);
  }
  // A line with nothing on it is not a row.
  return lines.filter((l) => !(l.length === 1 && l[0]!.trim() === ""));
}

export type ParsedCsv = { ok: true; rows: ImportRow[] } | { ok: false; reason: string };

/** Checks what the tool can check at once: size, header and row count. Each row is checked later, by the consumer. */
export function parseImportCsv(text: string): ParsedCsv {
  if (text.length > IMPORT_LIMITS.maxChars) {
    return { ok: false, reason: `The CSV is too big (over ${IMPORT_LIMITS.maxChars.toLocaleString("en-US")} characters). Split it into smaller files and import each one.` };
  }
  const [header, ...data] = readCsv(text);
  const got = (header ?? []).map((h) => h.trim().toLowerCase());
  if (got.join(",") !== CSV_HEADER.join(",")) {
    return {
      ok: false,
      reason: `The first line must be exactly: ${CSV_HEADER.join(",")} (one order per line, e.g. 2026-11-02,Quetta Mart,Sugar 5kg,4). It was: ${got.join(",").slice(0, 120) || "(empty)"}.`,
    };
  }
  if (data.length === 0) return { ok: false, reason: "The CSV has a header but no orders under it." };
  if (data.length > IMPORT_LIMITS.maxRows) {
    return { ok: false, reason: `The CSV has ${data.length.toLocaleString("en-US")} rows; at most ${IMPORT_LIMITS.maxRows.toLocaleString("en-US")} per import. Split it and import each part.` };
  }
  return { ok: true, rows: data.map((fields, i) => ({ row: i + 1, fields })) };
}

export type ValidRow = { ok: true; date: string; customer: string; product: string; quantity: number } | { ok: false; error: string };

/** One row's own rules. Whether the customer and product exist is checked against the database. */
export function validateRow(fields: string[], today: string = new Date().toISOString().slice(0, 10)): ValidRow {
  if (fields.length !== CSV_HEADER.length) {
    return { ok: false, error: `Expected 4 values (date, customer, product, quantity), found ${fields.length}.` };
  }
  const [date, customer, product, quantity] = fields.map((f) => f.trim()) as [string, string, string, string];
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    return { ok: false, error: `"${date.slice(0, 20)}" is not a date; use YYYY-MM-DD.` };
  }
  if (date > today) return { ok: false, error: `The date ${date} is in the future.` };
  if (customer.length < 1 || customer.length > 120) return { ok: false, error: "The customer must be 1 to 120 characters." };
  if (product.length < 1 || product.length > 120) return { ok: false, error: "The product must be 1 to 120 characters." };
  if (!/^\d{1,5}$/.test(quantity) || Number(quantity) < 1 || Number(quantity) > 10_000) {
    return { ok: false, error: `The quantity "${quantity.slice(0, 20)}" must be a whole number from 1 to 10,000.` };
  }
  return { ok: true, date, customer, product, quantity: Number(quantity) };
}

/** The fixed order ref for one CSV row, e.g. IMP-3F2A91C0B4D7-0042. Same import + row → same ref, always. */
export const importOrderRef = (importId: string, row: number) =>
  `IMP-${importId.replaceAll("-", "").slice(0, 12).toUpperCase()}-${String(row).padStart(4, "0")}`;

// ------------------------------------------------------------- the message

/** What goes on the queue: one batch of rows, wrapped in the tenant envelope (step 7). */
export interface ImportMessage {
  v: 1;
  envelope: TenantEnvelope;
  importId: string;
  batch: number;
  rows: ImportRow[];
}

/** Splits the rows into messages of IMPORT_LIMITS.batchSize rows. */
export function importMessages(envelope: TenantEnvelope, importId: string, rows: ImportRow[]): ImportMessage[] {
  const out: ImportMessage[] = [];
  for (let i = 0; i < rows.length; i += IMPORT_LIMITS.batchSize) {
    out.push({ v: 1, envelope, importId, batch: out.length + 1, rows: rows.slice(i, i + IMPORT_LIMITS.batchSize) });
  }
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = /^[A-Za-z0-9_.-]{1,64}$/;

/** A message is data from outside this request: check its shape before trusting any of it. */
export function isImportMessage(body: unknown): body is ImportMessage {
  const m = body as Partial<ImportMessage> | null;
  return (
    !!m &&
    m.v === 1 &&
    typeof m.importId === "string" &&
    UUID.test(m.importId) &&
    Number.isInteger(m.batch) &&
    !!m.envelope &&
    typeof m.envelope.orgId === "string" &&
    ID.test(m.envelope.orgId) &&
    typeof m.envelope.userId === "string" &&
    ID.test(m.envelope.userId) &&
    typeof m.envelope.requestId === "string" &&
    Array.isArray(m.rows) &&
    m.rows.length >= 1 &&
    m.rows.length <= IMPORT_LIMITS.batchSize &&
    m.rows.every((r) => Number.isInteger(r?.row) && r.row >= 1 && Array.isArray(r.fields) && r.fields.every((f) => typeof f === "string"))
  );
}

// ------------------------------------------------------------- the producer

/** Records a new import for the signed-in user's company. Run inside forTenant. */
export async function recordImport(tx: Sql, orgId: string, userId: string, importId: string, totalRows: number): Promise<void> {
  await tx.query("INSERT INTO imports (org_id, import_id, started_by, total_rows) VALUES ($1, $2, $3, $4)", [orgId, importId, userId, totalRows]);
}

/** If the batches could not be put on the queue at all, say so on the import. */
export async function markImportFailed(tx: Sql, orgId: string, importId: string, reason: string): Promise<void> {
  await tx.query("UPDATE imports SET status = 'failed', stop_reason = $3 WHERE org_id = $1 AND import_id = $2", [orgId, importId, short(reason)]);
}

// ------------------------------------------------------------- the consumer

/** What the consumer needs from the outside world; injected so tests use PGlite and a fake membership table. */
export interface ConsumerDeps {
  /** The user's CURRENT role in the company (D1 in the Worker), or null if not a member. */
  roleIn(orgId: string, userId: string): Promise<string | null>;
  /** The company's database through the tenant router (shared or its own), as the connector role. */
  openDb(tenant: TenantContext): Promise<{ db: Sql; close(): Promise<void> }>;
  /** STEP 20: does the company's plan STILL include background imports? Asked per batch. */
  planAllowsBackground?(orgId: string): Promise<boolean>;
  today?: string;
}

export type BatchOutcome =
  | { outcome: "written"; ok: number; failed: number; skipped: number }
  | { outcome: "refused"; reason: string }
  | { outcome: "dropped"; reason: string };

/**
 * Processes ONE message. Returns normally when the message is finished with (ack it):
 * written, refused or dropped. THROWS only for errors worth retrying (the database is
 * down, a deadlock, two copies of this batch racing), so the queue tries again later.
 */
export async function processImportBatch(deps: ConsumerDeps, body: unknown): Promise<BatchOutcome> {
  if (!isImportMessage(body)) return { outcome: "dropped", reason: "not an import message" };
  const { envelope, importId } = body;

  // AUTHORITY AT RUN TIME: the role captured when the import started counts for nothing.
  // The user may have been removed or demoted since; ask the auth database NOW.
  const role = await deps.roleIn(envelope.orgId, envelope.userId);
  const allowed = role !== null && (IMPORT_ROLES as readonly string[]).includes(role);
  // STEP 20: a cancellation (or downgrade to Free) stops the rest of the import at its next batch.
  const planOk = deps.planAllowsBackground ? await deps.planAllowsBackground(envelope.orgId) : true;
  const tenant: TenantContext = {
    orgId: envelope.orgId,
    userId: envelope.userId,
    role: role === "admin" || role === "owner" ? "admin" : "member",
    requestId: envelope.requestId,
  };

  const { db, close } = await deps.openDb(tenant);
  try {
    return await forTenant(db, envelope.orgId, async (tx): Promise<BatchOutcome> => {
      // The import must exist IN THIS COMPANY (row-level security hides any other company's)
      // and must have been started by the user in the envelope.
      const imp = (
        await tx.query<{ status: string; started_by: string }>(
          "SELECT status, started_by FROM imports WHERE org_id = $1 AND import_id = $2",
          [envelope.orgId, importId],
        )
      ).rows[0];
      if (!imp || imp.started_by !== envelope.userId) return { outcome: "dropped", reason: "no such import for this company and user" };
      if (imp.status !== "queued") return { outcome: "refused", reason: `import already ${imp.status}` };

      if (!allowed) {
        const reason =
          role === null
            ? "Stopped: the person who started this import is no longer a member of the company. Rows not yet imported were not written."
            : "Stopped: the person who started this import is no longer a company admin. Rows not yet imported were not written.";
        await tx.query("UPDATE imports SET status = 'refused', stop_reason = $3 WHERE org_id = $1 AND import_id = $2", [envelope.orgId, importId, reason]);
        return { outcome: "refused", reason };
      }

      if (!planOk) {
        const reason = "Stopped: the company's plan no longer includes bulk imports (it was cancelled or downgraded). Rows not yet imported were not written.";
        await tx.query("UPDATE imports SET status = 'refused', stop_reason = $3 WHERE org_id = $1 AND import_id = $2", [envelope.orgId, importId, reason]);
        return { outcome: "refused", reason };
      }

      // Rows of this batch that already have a result (an earlier delivery) are skipped.
      const done = new Set(
        (
          await tx.query<{ row_no: number }>(
            "SELECT row_no FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_no = ANY($3::int[])",
            [envelope.orgId, importId, body.rows.map((r) => r.row)],
          )
        ).rows.map((r) => r.row_no),
      );
      let ok = 0;
      let failed = 0;
      for (const { row, fields } of body.rows) {
        if (done.has(row)) continue;
        const v = validateRow(fields, deps.today);
        let result: { ok: true; ref: string } | { ok: false; error: string };
        if (!v.ok) result = v;
        else {
          try {
            // The same code as create_order, under the company's row-level security.
            const order = await createOrder(tx, envelope.orgId, {
              customer: v.customer,
              items: [{ product: v.product, quantity: v.quantity }],
              order_date: v.date,
              order_ref: importOrderRef(importId, row),
            });
            result = { ok: true, ref: order.order_ref };
          } catch (err) {
            // "No such customer / product" is the row's fault: record it, don't retry.
            // Anything else (a lost connection, a duplicate key from a racing copy) aborts
            // the whole batch transaction and the queue retries it.
            if (!(err instanceof ToolInputError)) throw err;
            result = { ok: false, error: err.message };
          }
        }
        await tx.query("INSERT INTO import_rows (org_id, import_id, row_no, ok, order_ref, error) VALUES ($1, $2, $3, $4, $5, $6)", [
          envelope.orgId,
          importId,
          row,
          result.ok,
          result.ok ? result.ref : null,
          result.ok ? null : short(result.error),
        ]);
        if (result.ok) ok++;
        else failed++;
      }
      return { outcome: "written", ok, failed, skipped: done.size };
    });
  } finally {
    await close();
  }
}

/**
 * The dead-letter queue's consumer: a batch that failed every retry lands here. Its rows
 * are recorded as failed (writes nothing else), so the import can still finish and the
 * user sees which rows to try again.
 */
export async function recordDeadBatch(deps: ConsumerDeps, body: unknown): Promise<BatchOutcome> {
  if (!isImportMessage(body)) return { outcome: "dropped", reason: "not an import message" };
  const { envelope, importId } = body;
  const tenant: TenantContext = { orgId: envelope.orgId, userId: envelope.userId, role: "member", requestId: envelope.requestId };
  const { db, close } = await deps.openDb(tenant);
  try {
    return await forTenant(db, envelope.orgId, async (tx): Promise<BatchOutcome> => {
      const imp = (
        await tx.query<{ started_by: string }>("SELECT started_by FROM imports WHERE org_id = $1 AND import_id = $2", [envelope.orgId, importId])
      ).rows[0];
      if (!imp || imp.started_by !== envelope.userId) return { outcome: "dropped", reason: "no such import for this company and user" };
      let failed = 0;
      for (const { row } of body.rows) {
        const r = await tx.query(
          `INSERT INTO import_rows (org_id, import_id, row_no, ok, error) VALUES ($1, $2, $3, false, $4)
           ON CONFLICT (org_id, import_id, row_no) DO NOTHING RETURNING row_no`,
          [envelope.orgId, importId, row, "This row could not be processed after several tries. Import it again later."],
        );
        failed += r.rows.length;
      }
      return { outcome: "written", ok: 0, failed, skipped: body.rows.length - failed };
    });
  } finally {
    await close();
  }
}

// --------------------------------------------------------------- the status

export interface ImportStatus {
  import_id: string;
  state: "running" | "finished" | "stopped" | "failed";
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  rows_waiting: number;
  stop_reason: string | null;
  /** At most 10, in row order; failures_not_shown says how many more. */
  failures: { row: number; error: string }[];
  failures_not_shown: number;
  started_at: string;
}

const MAX_FAILURES_SHOWN = 10;

/** The signed-in user's own import (another user's or company's looks exactly like a missing one). */
export async function getImportStatus(tx: Sql, orgId: string, userId: string, importId: string): Promise<ImportStatus> {
  if (!UUID.test(importId)) throw new ToolInputError("That import id isn't valid. Call get_import_status without an id to list your recent imports.");
  const imp = (
    await tx.query<{ total_rows: number; status: string; stop_reason: string | null; started_at: string }>(
      `SELECT total_rows, status, stop_reason, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC' AS started_at
         FROM imports WHERE org_id = $1 AND import_id = $2 AND started_by = $3`,
      [orgId, importId, userId],
    )
  ).rows[0];
  if (!imp) throw new ToolInputError("No import with that id was found for you. Call get_import_status without an id to list your recent imports.");
  const counts = (
    await tx.query<{ done: number; failed: number }>(
      `SELECT count(*) FILTER (WHERE ok)::int AS done, count(*) FILTER (WHERE NOT ok)::int AS failed
         FROM import_rows WHERE org_id = $1 AND import_id = $2`,
      [orgId, importId],
    )
  ).rows[0]!;
  const failures = (
    await tx.query<{ row: number; error: string }>(
      `SELECT row_no AS row, error FROM import_rows WHERE org_id = $1 AND import_id = $2 AND NOT ok ORDER BY row_no LIMIT ${MAX_FAILURES_SHOWN}`,
      [orgId, importId],
    )
  ).rows;
  const waiting = imp.total_rows - counts.done - counts.failed;
  const state: ImportStatus["state"] =
    imp.status === "refused" ? "stopped" : imp.status === "failed" ? "failed" : waiting === 0 ? "finished" : "running";
  return {
    import_id: importId,
    state,
    total_rows: imp.total_rows,
    rows_done: counts.done,
    rows_failed: counts.failed,
    rows_waiting: state === "running" || state === "finished" ? waiting : 0,
    stop_reason: imp.stop_reason,
    failures,
    failures_not_shown: Math.max(0, counts.failed - failures.length),
    started_at: imp.started_at,
  };
}

/** The signed-in user's last 5 imports, newest first. */
export async function listMyImports(tx: Sql, orgId: string, userId: string): Promise<ImportStatus[]> {
  const ids = (
    await tx.query<{ import_id: string }>(
      "SELECT import_id::text FROM imports WHERE org_id = $1 AND started_by = $2 ORDER BY created_at DESC LIMIT 5",
      [orgId, userId],
    )
  ).rows;
  const out: ImportStatus[] = [];
  for (const { import_id } of ids) out.push(await getImportStatus(tx, orgId, userId, import_id));
  return out;
}

/** One status as a few lines of text for the model. */
export function statusText(s: ImportStatus): string {
  const nl = String.fromCharCode(10);
  const head =
    s.state === "finished"
      ? `Import ${s.import_id} finished: ${s.rows_done} of ${s.total_rows} rows imported, ${s.rows_failed} failed.`
      : s.state === "running"
        ? `Import ${s.import_id} is running: ${s.rows_done} imported, ${s.rows_failed} failed, ${s.rows_waiting} still waiting. Check again in a few seconds.`
        : s.state === "stopped"
          ? `Import ${s.import_id} was STOPPED: ${s.stop_reason ?? ""} ${s.rows_done} rows had been imported, ${s.rows_failed} failed.`
          : `Import ${s.import_id} FAILED to start: ${s.stop_reason ?? ""}`;
  const fails = s.failures.map((f) => `- row ${f.row}: ${f.error}`);
  if (s.failures_not_shown > 0) fails.push(`- and ${s.failures_not_shown} more failed rows`);
  return [head, ...(fails.length ? ["Failed rows (row 1 = first line under the header):", ...fails] : [])].join(nl);
}
