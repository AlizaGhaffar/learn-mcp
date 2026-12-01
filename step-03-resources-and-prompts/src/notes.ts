import { z } from "zod";

/**
 * Notes storage in Workers KV.
 *
 * Each note is one KV entry: the value is the full note (JSON), and the KV
 * *metadata* holds a small summary (title, account, tags, createdAt). That lets
 * list_notes show a page of notes with ONE kv.list() call instead of one get()
 * per note. KV metadata is capped at 1,024 bytes, which is why titles, account
 * names and tags have tight length limits.
 */

export const NOTE_PREFIX = "note:";

export const TagSchema = z
  .string()
  .regex(/^[a-z0-9-]{1,24}$/, "tags are lowercase words or hyphens, up to 24 characters")
  .describe('A short lowercase label such as "pricing" or "follow-up"');

export const NoteSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  account: z.string().nullable(),
  tags: z.array(z.string()),
  createdAt: z.string(),
});
export type Note = z.infer<typeof NoteSchema>;

export const NoteSummarySchema = NoteSchema.omit({ body: true });
export type NoteSummary = z.infer<typeof NoteSummarySchema>;

export interface NewNote {
  title: string;
  body: string;
  account?: string | undefined;
  tags?: string[] | undefined;
}

const keyFor = (id: string) => `${NOTE_PREFIX}${id}`;

export async function createNote(kv: KVNamespace, input: NewNote): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    title: input.title,
    body: input.body,
    account: input.account ?? null,
    tags: [...new Set(input.tags ?? [])],
    createdAt: new Date().toISOString(),
  };
  const { body: _body, ...summary } = note;
  await kv.put(keyFor(note.id), JSON.stringify(note), { metadata: summary });
  return note;
}

export async function getNote(kv: KVNamespace, id: string): Promise<Note | null> {
  const raw = await kv.get(keyFor(id), "json");
  // Parse what we read back: never trust stored data blindly.
  const parsed = NoteSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function deleteNote(kv: KVNamespace, id: string): Promise<boolean> {
  const existing = await kv.get(keyFor(id));
  if (existing === null) return false;
  await kv.delete(keyFor(id));
  return true;
}

export interface ListOptions {
  account?: string | undefined;
  tag?: string | undefined;
  limit: number;
}

/** Newest first, optionally filtered by account (case-insensitive) or tag. */
export async function listNotes(
  kv: KVNamespace,
  { account, tag, limit }: ListOptions,
): Promise<{ notes: NoteSummary[]; total: number }> {
  const summaries: NoteSummary[] = [];
  let cursor: string | undefined;
  // KV returns at most 1,000 keys per call, so follow the cursor to read them all.
  // Fine for a notes demo; business data moves to Postgres in step 5.
  do {
    const page: KVNamespaceListResult<unknown, string> = await kv.list({ prefix: NOTE_PREFIX, cursor });
    for (const k of page.keys) {
      const parsed = NoteSummarySchema.safeParse(k.metadata);
      if (parsed.success) summaries.push(parsed.data);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  const wantedAccount = account?.toLowerCase();
  const matches = summaries
    .filter((n) => !wantedAccount || n.account?.toLowerCase() === wantedAccount)
    .filter((n) => !tag || n.tags.includes(tag))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return { notes: matches.slice(0, limit), total: matches.length };
}
