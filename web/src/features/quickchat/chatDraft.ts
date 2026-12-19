import { DRAFT_PREFIX, draftKey, forget, loadSaved, save, type Store } from "../../lib/drafts";

// Use the exact face sent to newChat, including teammate:<handle>. Existing chats keep their keys.
export const chatDraftKey = (slug: string, id: string | null, ai: string) =>
  id === null ? DRAFT_PREFIX + JSON.stringify(["new-chat", slug, ai]) : draftKey(slug, `chat-${id}`);

export function unassignedDraft(store: Store | null, slug: string) {
  const value = loadSaved<unknown>(store, draftKey(slug, "chat-new"));
  return typeof value === "string" && value.trim() ? value : null;
}

// Only after an explicit choice. Recheck both slots and verify the write before retiring the old copy.
export function restoreDraft(store: Store | null, slug: string, ai: string, expected: string) {
  const key = chatDraftKey(slug, null, ai);
  if (unassignedDraft(store, slug) !== expected || loadSaved(store, key) !== null) return false;
  save(store, key, expected);
  if (loadSaved(store, key) !== expected) return false;
  if (unassignedDraft(store, slug) === expected) forget(store, draftKey(slug, "chat-new"));
  return true;
}
