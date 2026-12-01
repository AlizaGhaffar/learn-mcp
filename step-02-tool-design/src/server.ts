import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NoteSchema, NoteSummarySchema, TagSchema, createNote, deleteNote, getNote, listNotes } from "./notes";

/**
 * Builds a brand-new MCP server for ONE request (see step 01's NOTES for why).
 * Notes are read from and written to Workers KV (env.NOTES), so every copy of
 * the Worker, anywhere in the world, sees the same notes.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "1.0.0" });
  const kv = env.NOTES;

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
        "Lists the sales rep's account notes, newest first, with title, account, tags and date (not the full text). " +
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
      const { notes, total } = await listNotes(kv, { account, tag, limit });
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
      const note = await getNote(kv, id);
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
      const note = await createNote(kv, input);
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
      const deleted = await deleteNote(kv, id);
      if (!deleted) return notFound(id);
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  return server;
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
