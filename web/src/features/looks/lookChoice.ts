// Which look this device shows, kept in this browser only (localStorage), so the board stays the default and taking
// looks out of ckanban leaves nothing behind that matters. Two keys: the look in use, and the last other look (the
// switch shows Board and that one).
import { useSyncExternalStore } from "react";

/** A look's key: "board", "builtin:<id>" or "user:<id>". */
export type LookKey = string;
export const BOARD: LookKey = "board";
const USE = "ckanban.look";
const OTHER = "ckanban.lookOther";
const KEY = /^(board|(builtin|user):[a-z0-9][a-z0-9_-]{0,47})$/;

export const builtinKey = (id: string): LookKey => `builtin:${id}`;
export const userKey = (id: string): LookKey => `user:${id}`;
export function parseKey(k: LookKey): { source: "board" } | { source: "builtin" | "user"; id: string } {
  if (!KEY.test(k) || k === BOARD) return { source: "board" };
  const [source, id] = k.split(":") as ["builtin" | "user", string];
  return { source, id };
}

const read = (k: string): LookKey | null => {
  try {
    const v = localStorage.getItem(k);
    return v && KEY.test(v) ? v : null;
  } catch {
    return null;
  }
};

const listeners = new Set<() => void>();
let cache: { use: LookKey; other: LookKey | null } | null = null;
function snapshot() {
  if (!cache) {
    const other = read(OTHER);
    cache = { use: read(USE) ?? BOARD, other: other === BOARD ? null : other };
  }
  return cache;
}
function changed() {
  cache = null;
  for (const f of listeners) f();
}
function subscribe(f: () => void) {
  listeners.add(f);
  const onStorage = (e: StorageEvent) => { if (e.key === USE || e.key === OTHER) changed(); };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(f);
    window.removeEventListener("storage", onStorage);
  };
}

/** Shows `k` on this device (a look other than Board also becomes the switch's other side). */
export function pickLook(k: LookKey) {
  try {
    localStorage.setItem(USE, k);
    if (k !== BOARD) localStorage.setItem(OTHER, k);
  } catch {}
  changed();
}

/** Forgets a look that is gone: Board shows again, and the switch drops it. */
export function forgetLook(k: LookKey) {
  try {
    if (read(USE) === k) localStorage.setItem(USE, BOARD);
    if (read(OTHER) === k) localStorage.removeItem(OTHER);
  } catch {}
  changed();
}

/** The look in use on this device and the switch's other look (null: none picked yet). */
export function useLookChoice(): { use: LookKey; other: LookKey | null } {
  return useSyncExternalStore(subscribe, snapshot);
}
