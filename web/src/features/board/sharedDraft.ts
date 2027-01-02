import { useCallback, useSyncExternalStore } from "react";
import { fileHolder, isImageFile } from "../../lib/attachText";
import { browserStore, draftKey } from "../../lib/drafts";
import { sharedMessage } from "./newTicketText";
import type { Shared } from "./shareIn";

import { editBox, prefix, type Mark, type Box } from "../../lib/shareMarks";
export { editBox, pending, type Mark, type Part } from "../../lib/shareMarks";
export const boxKey = (home: string, bot: string) => draftKey(home, "chatpage-" + bot);
export const append = (before: string, text: string) => before && text ? before + "\n\n" + text : before + text;
export function holders(files: File[]) {
  return files.map((f, index) => {
    const n = crypto.getRandomValues(new Uint32Array(1))[0] + 1e9;
    return { index, name: f.name, token: isImageFile(f) ? `![uploading image ${n}…]()` : fileHolder(f.name, n) };
  });
}

const memory = new Map<string, string>();
const read = (key: string) => memory.get(key) ?? browserStore()?.getItem(key) ?? "";
function parse(raw: string): Box {
  try {
    const box = JSON.parse(raw);
    if (typeof box.v === "string") return box;
  } catch { /* empty or from a different format */ }
  return { v: "" };
}
export const boxAt = (key: string) => parse(read(key));
const change = "chat-box-change";
function subscribe(refresh: (event: Event) => void) {
  window.addEventListener(change, refresh);
  window.addEventListener("storage", refresh);
  return () => {
    window.removeEventListener(change, refresh);
    window.removeEventListener("storage", refresh);
  };
}

// One write for the text, its boundary and the receipt. A replay can never see only the link.
export function writeBox(key: string, box: Box) {
  const raw = box.v.trim() ? JSON.stringify({ ...box, at: Date.now() }) : "";
  try {
    if (raw) localStorage.setItem(key, raw);
    else localStorage.removeItem(key);
    memory.delete(key);
  } catch (e) {
    if (box.marks?.length) throw e;
    memory.set(key, raw);
  }
  window.dispatchEvent(new CustomEvent(change, { detail: key }));
}

export function useBox(key: string) {
  const watch = useCallback((notify: () => void) => subscribe((event: Event) => {
    const changed = event.type === "storage" ? (event as StorageEvent).key : (event as CustomEvent).detail;
    if (!changed || changed === key) notify();
  }), [key]);
  const raw = useSyncExternalStore(watch, () => read(key));
  const box = parse(raw);
  const set = (next: string | ((s: string) => string)) => {
    const current = boxAt(key);
    // An input event from an older window must not erase a just-delivered share.
    if (typeof next === "string" && current.v !== box.v) return;
    writeBox(key, editBox(current, typeof next === "string" ? next : next(current.v)));
  };
  return { ...box, set, current: () => read(key) === raw };
}

export function placeShare(key: string, id: string, s: Shared) {
  const box = boxAt(key);
  if (box.marks?.some(m => m.id === id)) return;
  const mark = { id, before: box.v, quote: sharedMessage(s), parts: holders(s.pictures) };
  const text = [mark.quote, ...mark.parts.map(p => p.token)].filter(Boolean).join("\n");
  if (text) writeBox(key, { v: append(box.v, text), marks: [...box.marks ?? [], mark] });
}

export function splitBox(box: Box) {
  const mark = box.marks!.at(-1)!;
  const left = prefix(mark);
  // An inseparable group stays together on subsequent moves too.
  const cut = !mark.crossed && box.v.startsWith(left) ? left.length : 0;
  const first = cut ? box.marks!.findIndex(m => prefix(m) === left) : 0;
  return {
    stay: { v: cut ? mark.before : "", marks: box.marks!.slice(0, first) },
    text: box.v.slice(cut),
    marks: box.marks!.slice(first),
  };
}

export function moveBox(from: string, to: string) {
  if (from === to) return;
  const source = boxAt(from);
  const { stay, text, marks } = splitBox(source);
  const target = boxAt(to);
  const moved = marks.map(m => {
    // Rebase every boundary by the exact prefix removed from the source.
    const relative = prefix(m).slice(source.v.length - text.length);
    if (!relative || !text.startsWith(relative)) return { ...m, before: target.v, gap: undefined, crossed: false };
    const gap = relative.endsWith("\n\n") ? "\n\n" : "";
    return { ...m, before: append(target.v, relative.slice(0, relative.length - gap.length)), gap, crossed: false };
  });
  writeBox(to, { v: append(target.v, text), marks: [...target.marks ?? [], ...moved] });
  writeBox(from, stay);
}

export const sharedLabel = (m: Mark) => m.parts.map(p => p.name).join(", ") || m.quote.split("\n")[1]?.slice(2) || "Text";
export const MOVE_SHARE = "move-share";
export const RETRY_SHARE = "retry-share";
