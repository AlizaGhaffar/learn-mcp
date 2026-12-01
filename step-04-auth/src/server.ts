import { env } from "cloudflare:workers";
import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NoteSchema, NoteSummarySchema, TagSchema, createNote, deleteNote, getNote, listNotes, notePrefix } from "./notes";
import type { TenantContext } from "./tenant";

/**
 * Builds a brand-new MCP server for ONE request (see step 01's NOTES for why),
 * for ONE signed-in caller. `tenant` comes from the verified access token and
 * D1 (see tenant.ts); every note key is limited to that caller's prefix.
 *
 * The same notes are reachable three ways, each controlled by someone else:
 * - tools (the MODEL decides to call them),
 * - resources note://{id} (the USER or app decides to attach them),
 * - the summarize_notes prompt (the USER picks it from a menu).
 */
export function createServer(tenant: TenantContext): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-04", version: "1.0.0" });
  const kv = env.NOTES;
  const prefix = notePrefix(tenant.orgId, tenant.userId);

  const NoteId = z.uuid().describe("The note's id, exactly as returned by list_notes or create_note");
  const Account = z
    .string()
    .trim()
    .min(1)
    .max(80)
    .describe('The customer company, e.g. "Karachi Foods"');

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "Lists the signed-in sales rep's own account notes, newest first, with title, account, tags and date (not the full text). " +
        "Use it to browse notes, to find a note's id before get_note or delete_note, or to see what is recorded for one customer account. " +
        "Filter by account (customer company name) or by tag.",
      inputSchema: z.object({
        account: Account.optional().describe('Only notes for this customer account, e.g. "Karachi Foods" (case-insensitive)'),
        tag: TagSchema.optional().describe('Only notes with this tag, e.g. "pricing"'),
        limit: z.number().int().min(1).max(50).default(20).describe("How many notes to return (1 to 50, default 20)"),
      }),
      outputSchema: z.object({ notes: z.array(NoteSummarySchema), total: z.number(), returned: z.number() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ account, tag, limit }) => {
      const { notes, total } = await listNotes(kv, prefix, { account, tag, limit });
      const text =
        notes.length === 0
          ? "No notes match. Use create_note to record one."
          : `Showing ${notes.length} of ${total} note(s):\n` +
            notes
              .map((n) => `- ${n.title}${n.account ? ` [${n.account}]` : ""} (${n.createdAt.slice(0, 10)}) id=${n.id}`)
              .join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { notes, total, returned: notes.length },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Read one note",
      description:
        "Returns the full text of one account note by its id. Use after list_notes when the user wants the details of a specific note.",
      inputSchema: z.object({ id: NoteId }),
      outputSchema: NoteSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const note = await getNote(kv, prefix, id);
      if (!note) return notFound(id);
      return {
        content: [{ type: "text", text: `${note.title}${note.account ? ` [${note.account}]` : ""}\n\n${note.body}` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        "Saves a new note about a customer account, such as a call summary, a promise made or a follow-up to remember. " +
        "Use when the user asks to note, record, log or remember something. Returns the new note with its id.",
      inputSchema: z.object({
        title: z.string().trim().min(1).max(100).describe('A short headline, e.g. "Wants price list by Friday"'),
        body: z.string().trim().min(1).max(2000).describe("The full note text (up to 2,000 characters)"),
        account: Account.optional(),
        tags: z.array(TagSchema).max(5).optional().describe("Up to 5 short lowercase tags"),
      }),
      outputSchema: NoteSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      const note = await createNote(kv, prefix, input);
      return {
        content: [{ type: "text", text: `Saved note "${note.title}" (id=${note.id}).` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently deletes one account note by its id. This cannot be undone. " +
        "Only use when the user clearly asks to delete or remove a specific note; find its id with list_notes first.",
      inputSchema: z.object({ id: NoteId }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      // destructiveHint tells the host to ask the user before running this.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const deleted = await deleteNote(kv, prefix, id);
      if (!deleted) return notFound(id);
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admin only)",
      description:
        "Lists the people in the signed-in user's company with their role (admin or member). " +
        "Only company admins may use it; for anyone else it returns a permission error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string(), joinedAt: z.string() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      // Role check on the CURRENT role (read from D1 for this request).
      if (tenant.role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Forbidden (403): only company admins can list members. Ask an admin of your company if you need this list.",
            },
          ],
        };
      }
      // Scoped to the caller's company from the token, never from input.
      const { results } = await env.DB.prepare(
        `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
           FROM member m JOIN user u ON u.id = m.userId
          WHERE m.organizationId = ?
          ORDER BY m.createdAt`,
      )
        .bind(tenant.orgId)
        .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
      const members = results.map((r) => ({ ...r, joinedAt: String(r.joinedAt) }));
      return {
        content: [{ type: "text", text: members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n") }],
        structuredContent: { members },
      };
    },
  );

  registerNoteResources(server, kv, prefix);
  registerSummarizePrompt(server);

  return server;
}

/**
 * Each note is also a RESOURCE at note://{id}. A user (or the app) can attach
 * one to the conversation on purpose, instead of hoping the model calls a tool.
 */
function registerNoteResources(server: McpServer, kv: KVNamespace, prefix: string) {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list: the newest 50 notes. Small enough for a picker.
      list: async () => {
        const { notes } = await listNotes(kv, prefix, { limit: 50 });
        return {
          resources: notes.map((n) => ({
            uri: `note://${n.id}`,
            // Some clients show `name` in their attach menu, so make it readable
            // (the URI still identifies the note exactly).
            name: n.account ? `${n.title} [${n.account}]` : n.title,
            title: n.account ? `${n.title} [${n.account}]` : n.title,
            description: `Account note from ${n.createdAt.slice(0, 10)}${n.tags.length ? `, tags: ${n.tags.join(", ")}` : ""}`,
            mimeType: "text/markdown",
          })),
        };
      },
    }),
    {
      title: "Account note",
      description: "One sales account note, as markdown. Attach it to give the conversation that note's full text.",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const id = String(variables.id ?? "");
      // Validate the id from the URI the same way the tools do: only real
      // note ids reach KV, never a crafted key.
      const note = z.uuid().safeParse(id).success ? await getNote(kv, prefix, id) : null;
      if (!note) throw new ResourceNotFoundError(uri.href, `No note at ${uri.href}. Use list_notes or resources/list to find note URIs.`);
      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: noteMarkdown(note) }],
      };
    },
  );
}

function noteMarkdown(n: { title: string; body: string; account: string | null; tags: string[]; createdAt: string }) {
  return [
    `# ${n.title}`,
    "",
    `- **Account:** ${n.account ?? "(none)"}`,
    `- **Date:** ${n.createdAt.slice(0, 10)}`,
    `- **Tags:** ${n.tags.length ? n.tags.join(", ") : "(none)"}`,
    "",
    n.body,
  ].join("\n");
}

/**
 * A PROMPT is a ready-made message template the USER picks (often from a "/"
 * menu). We keep exactly one: prompts are still in the spec but rarely used;
 * reusable procedures move to skills over MCP in step 10.
 */
function registerSummarizePrompt(server: McpServer) {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my account notes",
      description: "Summarizes your sales account notes, grouped by customer account, optionally only those with one tag.",
      // A PERSON fills this in a form, and clients send a blank field as "".
      // So accept any short text here and normalise it below, instead of
      // rejecting "" or "Follow up" (which made Claude say "Failed to attach prompt").
      argsSchema: z.object({
        tag: z
          .string()
          .max(40)
          .optional()
          .describe('Optional: only summarize notes with this tag, e.g. "pricing". Leave empty for all notes'),
      }),
    },
    ({ tag: rawTag }) => {
      const tag = normalizeTag(rawTag);
      return {
      description: tag ? `Summary of notes tagged "${tag}"` : "Summary of all notes",
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Summarize my sales account notes${tag ? ` tagged "${tag}"` : ""}.`,
              "",
              `1. Call the list_notes tool${tag ? ` with tag "${tag}"` : ""} and limit 50 to see which notes exist.`,
              "2. For the notes that matter, read the full text with get_note (or the attached note:// resources).",
              "3. Group the summary by customer account. For each account give: what was discussed, any promise or deadline, and the next follow-up.",
              "4. End with a short list of follow-ups that are due soonest.",
              "Only use what the notes say. If there are no notes, say so and suggest create_note.",
            ].join("\n"),
          },
        },
      ],
      };
    },
  );
}

/**
 * Turns what a person typed into a valid tag, or undefined for "all notes":
 * "" → undefined, " Follow up " → "follow-up", "Pricing!" → "pricing".
 * Only [a-z0-9-] survives, so nothing typed here can inject text into the
 * prompt beyond a plain tag word.
 */
export function normalizeTag(raw: string | undefined): string | undefined {
  const tag = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
  return TagSchema.safeParse(tag).success ? tag : undefined;
}

/** A recoverable error: says what went wrong and what the model should do next. */
function notFound(id: string) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `No note has id ${id}. Call list_notes to see the existing notes and their ids, then try again.`,
      },
    ],
  };
}
