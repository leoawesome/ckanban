import { useSyncExternalStore } from "react";
import { browserStore, forget, loadSaved, save } from "../../lib/drafts";
import { MAX_COMMENTS, savedComments, type MockComment } from "./mockParts";

/**
 * Unsent comments on mockups and web pages, kept in the browser. One store for the page, not a state per view: the same file can be
 * open in Outputs and in the file reader, and a send clears its comments also after its view closed.
 */
const NONE: MockComment[] = [];
const cache = new Map<string, MockComment[]>();
const subs = new Set<() => void>();

const emit = () => subs.forEach((f) => f());

export function readComments(key: string): MockComment[] {
  let list = cache.get(key);
  if (!list) {
    const saved = savedComments(loadSaved<unknown>(browserStore(), key));
    cache.set(key, (list = saved.length ? saved : NONE));
  }
  return list;
}

/** Lists the browser wouldn't save (storage full or blocked): only this page has them. */
const unsaved = new Set<string>();

export function changeComments(key: string, change: (list: MockComment[]) => MockComment[]) {
  // Read again: another tab may have added some since, and its event can be late or never come (a page put to sleep).
  if (!unsaved.has(key)) cache.delete(key);
  const next = change(readComments(key));
  cache.set(key, next.length ? next : NONE);
  const store = browserStore();
  if (next.length) save(store, key, next);
  else forget(store, key);
  if (next.length && JSON.stringify(loadSaved(store, key)) !== JSON.stringify(next)) unsaved.add(key);
  else unsaved.delete(key);
  emit();
}

/** Per list the ids in their order, deleted ones too, so an Undo finds the old place whatever else was deleted. Until a reload or a send. */
const places = new Map<string, string[]>();

/** Deletes one comment. What it gives back puts it in its old place again, and says false when the list is full. */
export function deleteComment(key: string, id: string): (() => boolean) | null {
  let gone: MockComment | undefined;
  changeComments(key, (all) => {
    gone = all.find((c) => c.id === id);
    const known = places.get(key) ?? [];
    places.set(key, [...known, ...all.map((c) => c.id).filter((x) => !known.includes(x))]);
    return all.filter((c) => c !== gone);
  });
  const c = gone;
  if (!c) return null;
  return () => {
    let full = false;
    changeComments(key, (all) => {
      if (all.some((x) => x.id === id)) return all;
      if ((full = all.length >= MAX_COMMENTS)) return all;
      const known = places.get(key) ?? [];
      const place = (x: MockComment) => (known.includes(x.id) ? known.indexOf(x.id) : known.length);
      return [...all, c].sort((a, b) => place(a) - place(b));
    });
    return !full;
  };
}

/** Another tab of the browser changed them. Listens as long as the page is open: views come and go, the cache stays. */
if (typeof window !== "undefined") window.addEventListener("storage", (e) => {
  if (e.key === null) cache.clear();
  else if (!cache.delete(e.key)) return;
  emit();
});

function subscribe(fn: () => void) {
  subs.add(fn);
  return () => { subs.delete(fn); };
}

/** `key` null: no file is open. */
export const useComments = (key: string | null): MockComment[] =>
  useSyncExternalStore(subscribe, () => (key === null ? NONE : readComments(key)));

/** Files whose comments are on their way to the board now, whatever view sent them. */
const sending = new Set<string>();
export const useSending = (key: string | null): boolean => useSyncExternalStore(subscribe, () => key !== null && sending.has(key));

/** The words the user typed in a message the page puts together from their comments. */
export const ownWords = (notes: string[]) => notes.map((n) => n.trim()).join("\n");

/**
 * Send all comments of a file as one message (`post`). They leave only once the board took it, each only if its words
 * are still those that were sent. The message's id is saved before it goes: the board takes a message tried again
 * once, also from another view, another tab or after a reload (`write` must give the same words again for that). Null when there is nothing to send or it is on its way.
 */
export async function sendComments(key: string, write: (list: MockComment[]) => string | Promise<string>, post: (text: string, id: string, own: string) => Promise<unknown>): Promise<number | null> {
  const going = readComments(key);
  if (!going.length || sending.has(key)) return null;
  sending.add(key);
  emit();
  const at = `${key}|send`;
  try {
    const text = await write(going);
    let last = loadSaved<{ text: string; id: string }>(browserStore(), at);
    if (last?.text !== text) save(browserStore(), at, (last = { text, id: crypto.randomUUID() }));
    await post(text, last.id, ownWords(going.map((c) => c.note)));
    forget(browserStore(), at);
    const sent = new Map(going.map((c) => [c.id, c.note]));
    // What was deleted before belongs to a message that is gone: its Undo adds it as a new one, at the end.
    places.delete(key);
    changeComments(key, (all) => all.filter((c) => sent.get(c.id) !== c.note));
    return going.length;
  } finally {
    sending.delete(key);
    emit();
  }
}
