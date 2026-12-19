import { expect, test } from "bun:test";
import { draftKey, forget, loadSaved, MAX_AGE, prune, save } from "../../lib/drafts";
import { chatDraftKey, restoreDraft, unassignedDraft } from "./chatDraft";

const photo = "private ![image](/api/attachments/one.png)";
function memory() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
    key: (i: number) => [...data.keys()][i] ?? null,
    get length() { return data.size; },
  };
}

test("new chat drafts follow the board and exact send recipient", () => {
  const s = memory();
  const key = chatDraftKey("a", null, "claude");
  save(s, key, photo);
  expect(loadSaved<string>(s, chatDraftKey("a", null, "codex"))).toBeNull();
  const keys = ["a", "b"].flatMap(board =>
    ["claude", "codex", "teammate:qa", "teammate:dev"].map(ai => chatDraftKey(board, null, ai)));
  expect(new Set(keys).size).toBe(keys.length);
  expect(chatDraftKey("a.b", null, "c")).not.toBe(chatDraftKey("a", null, "b.c"));
  expect(chatDraftKey("a", "old", "claude")).toBe(draftKey("a", "chat-old"));
  save(s, keys[1], "second", 1);
  forget(s, key);
  expect(loadSaved<string>(s, keys[1])).toBe("second");
  prune(s, MAX_AGE + 2);
  expect(s.length).toBe(0);
});

test("unassigned drafts never populate a new composer", () => {
  const s = memory();
  save(s, draftKey("a", "chat-new"), photo);
  expect(loadSaved<string>(s, chatDraftKey("a", null, "teammate:qa"))).toBeNull();
});

test("explicit recovery preserves newer work, blocked storage and other boards", () => {
  const s = memory();
  const old = draftKey("a", "chat-new");
  const key = chatDraftKey("a", null, "teammate:qa");
  save(s, old, photo);
  save(s, draftKey("b", "chat-new"), "other");
  expect(restoreDraft(null, "a", "teammate:qa", photo)).toBe(false);
  expect(restoreDraft({ ...s, setItem() { throw Error("full"); } }, "a", "teammate:qa", photo)).toBe(false);
  expect(restoreDraft(s, "a", "teammate:qa", "stale")).toBe(false);
  save(s, key, "newer");
  expect(restoreDraft(s, "a", "teammate:qa", photo)).toBe(false);
  expect(loadSaved<string>(s, key)).toBe("newer");
  forget(s, key);
  expect(restoreDraft(s, "a", "teammate:qa", photo)).toBe(true);
  expect(loadSaved<string>(s, key)).toBe(photo);
  expect(unassignedDraft(s, "a")).toBeNull();
  expect(unassignedDraft(s, "b")).toBe("other");
});
