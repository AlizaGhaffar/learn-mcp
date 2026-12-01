# Bad tool vs good tools: why design decides whether the model calls correctly

The model never reads our code. It sees only each tool's **name**, **description**, **input schema** and **annotations**, and picks a tool and its arguments from those alone. So those four things *are* the interface.

The bad version is in [`src/bad-tool.ts`](src/bad-tool.ts). It is never registered on the live server. The good version is the four tools in [`src/server.ts`](src/server.ts).

## What the model sees

**Bad:** one tool.

```json
{ "name": "notes",
  "inputSchema": { "type": "object",
    "properties": { "action": { "type": "string" }, "data": {} },
    "required": ["action", "data"] } }
```

**Good:** four tools. For example:

```json
{ "name": "delete_note",
  "title": "Delete a note",
  "description": "Permanently deletes one account note by its id. This cannot be undone. Only use when the user clearly asks to delete or remove a specific note; find its id with list_notes first.",
  "inputSchema": { "properties": { "id": { "type": "string", "format": "uuid",
      "description": "The note's id, exactly as returned by list_notes or create_note" } },
    "required": ["id"] },
  "annotations": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true } }
```

## Side by side

| Design choice | Bad `notes` | Good notes toolset | Effect on the model |
| --- | --- | --- | --- |
| **Name** | `notes`: a noun that says nothing about the action | `list_notes`, `get_note`, `create_note`, `delete_note`: verb + object | The model matches "remember that…" to `create_note` from the name alone |
| **Description** | None | What the tool does, **when** to use it, and what to call first | Fewer wrong picks; the model knows to call `list_notes` before `delete_note` |
| **Action** | Free-text `action` the model must guess (`"get"`? `"read"`? `"fetch"`?) | One action per tool | No guessing about magic strings. With the bad tool, `"delete"` throws because only `"del"` works |
| **Arguments** | `data: any`: no fields, no limits | Required fields, length limits, uuid ids, tag pattern, `limit` 1–50 | Invalid calls fail early with a clear message, before touching storage. Path-like ids such as `../../secret` are rejected |
| **Output** | `"ok"` or raw JSON text | Short text summary + `structuredContent` matching an `outputSchema` | The model can chain calls (the id from `create_note` feeds `get_note`), and later widgets (step 9) can render the data |
| **Annotations** | Impossible to set honestly: one tool both reads and deletes | Reads are `readOnlyHint`, delete is `destructiveHint` | Hosts can skip confirmation for reads and **ask the user before deleting** |
| **Errors** | `throw new Error("bad action")`: an opaque protocol error | `isError: true` + "No note has id X. Call list_notes…" | The model recovers by itself instead of giving up or making up an answer |
| **Granularity** | Everything in one tool | One tool per user intent, but not one per field | Each tool is easy to describe; four tools are still few enough to choose between |

## How Claude and ChatGPT use the annotations

- `readOnlyHint: true` tells the host the call has no side effects. Clients can run it with less friction, while tools without it are treated as actions that may change data and can need the user's approval.
- `destructiveHint: true` (on `delete_note`) marks a call that can destroy data. Hosts use it to ask the user for approval before running the call (to be confirmed in each client during the deploy test).
- `idempotentHint: true` on delete means repeating the call is harmless, which helps a client decide whether a retry is safe.
- `openWorldHint: false` says the tools only touch our own store, not the open internet.

Annotations are **hints**, not security. A malicious client can ignore them. Real enforcement comes from auth and roles (step 4) and elicitation confirmations (step 16).

## Why the good version gets called correctly more often

1. **The name and description match how users talk.** "Note that Ali wants a price list" lines up with *create_note … note, record, log or remember*.
2. **The schema leaves no format to invent.** The model fills in named fields instead of encoding intent into a string.
3. **Ordering is taught in the description.** "Find its id with list_notes first" stops the model from making up ids.
4. **Errors explain the next step**, so one wrong call becomes a self-correction, not a failed conversation.
5. **Small, typed outputs** keep the context short and give the next call exact ids.
