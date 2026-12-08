import { ToolInputError } from "./orders";
import type { Draft, UserState } from "./user-state";

/** What submit_draft needs from the object: a narrow view, so tests can pass a real stub. */
export type DraftStore = Pick<DurableObjectStub<UserState>, "beginSubmit" | "finishSubmit" | "abortSubmit">;

/**
 * Submits the user's draft: take the lock → save the order (the caller's `save`,
 * which is the existing create_order logic in Neon) → clear the draft ONLY after the
 * order is saved. If saving fails the lock is released and the draft stays, so the
 * user can fix it and try again. A second submit while one is running is refused.
 */
export async function submitDraft<T>(store: DraftStore, save: (draft: Draft) => Promise<T>): Promise<T> {
  const begun = await store.beginSubmit(Date.now());
  if (!begun.ok) throw new ToolInputError(begun.reason);
  let saved: T;
  try {
    saved = await save(begun.draft);
  } catch (err) {
    await store.abortSubmit(begun.submitId);
    throw err;
  }
  await store.finishSubmit(begun.submitId);
  return saved;
}
