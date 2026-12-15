// Which look this device shows, kept in this browser only (localStorage), so the board stays the default and taking
// looks out of ckanban leaves nothing behind that matters. Two keys: the look in use, and the last other look (the
// switch shows Board and that one).
import { useSyncExternalStore } from "react";
import { disallowLook } from "./lookTrust";

/** A look's key: "board", "builtin:<id>" or "user:<id>". */
export type LookKey = string;
export const BOARD: LookKey = "board";
const USE = "ckanban.look";
const OTHER = "ckanban.lookOther";
/** The other look's name, so the switch can show it without asking the server. */
const OTHER_NAME = "ckanban.lookOtherName";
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
type Choice = { use: LookKey; other: LookKey | null; otherName: string };
let cache: Choice | null = null;
function snapshot(): Choice {
  if (!cache) {
    const other = read(OTHER);
    let otherName = "";
    try { otherName = (localStorage.getItem(OTHER_NAME) ?? "").slice(0, 40); } catch {}
    cache = { use: read(USE) ?? BOARD, other: other === BOARD ? null : other, otherName };
  }
  return cache;
}
function changed() {
  cache = null;
  for (const f of listeners) f();
}
function subscribe(f: () => void) {
  listeners.add(f);
  const onStorage = (e: StorageEvent) => { if (e.key === USE || e.key === OTHER || e.key === OTHER_NAME) changed(); };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(f);
    window.removeEventListener("storage", onStorage);
  };
}

/** Shows `k` on this device (a look other than Board also becomes the switch's other side). */
export function pickLook(k: LookKey, name?: string) {
  switchedOff = null;
  try {
    localStorage.setItem(USE, k);
    if (k !== BOARD) {
      localStorage.setItem(OTHER, k);
      if (name) localStorage.setItem(OTHER_NAME, name.slice(0, 40));
    }
  } catch {}
  changed();
}

/** Forgets a look that is gone: Board shows again, and the switch drops it. */
export function forgetLook(k: LookKey) {
  try {
    if (read(USE) === k) localStorage.setItem(USE, BOARD);
    if (read(OTHER) === k) {
      localStorage.removeItem(OTHER);
      localStorage.removeItem(OTHER_NAME);
    }
  } catch {}
  changed();
}

// A look switched off because it tried to leave its page (kept in memory: the note shows until the user picks a look
// or reloads; the choice itself is forgotten in localStorage, so the look isn't started again on the next load).
export type SwitchedOff = { key: LookKey; name: string };
let switchedOff: SwitchedOff | null = null;
/** Switches look `k` off for good: forgets it (Board shows, the switch drops it) and keeps a note of why. In Chrome a
 *  look that tries to leave may already have sent something out (contracts/looks.md), so it must not start again on
 *  every board load; only the user picking it again starts it. */
export function switchOffLook(k: LookKey, name: string) {
  switchedOff = { key: k, name };
  // It loses its allowed mark too (lookTrust.ts), so picking it again asks first.
  disallowLook(k);
  forgetLook(k);
}
/** Hides the switched-off note. */
export function dismissSwitchedOff() {
  if (!switchedOff) return;
  switchedOff = null;
  changed();
}
const readSwitchedOff = () => switchedOff;
/** The look switched off on this page, if any, for its note. */
export function useSwitchedOff(): SwitchedOff | null {
  return useSyncExternalStore(subscribe, readSwitchedOff);
}

/** The look in use on this device and the switch's other look (null: none picked yet) with its name. */
export function useLookChoice(): Choice {
  return useSyncExternalStore(subscribe, snapshot);
}

// The look that fell back to the plain board on this page (kept in memory: a reload tries it again).
let fellBack: LookKey | null = null;
/** A look says it fell back to the plain board (on) or runs again (off). */
export function markFellBack(k: LookKey, on: boolean) {
  const was = fellBack;
  if (on) fellBack = k;
  else if (fellBack === k) fellBack = null;
  if (was !== fellBack) changed();
}

/** True when the board area shows the plain board on this device: Board is chosen, or the chosen look fell back. */
export function boardShowing(): boolean {
  const use = snapshot().use;
  return use === BOARD || use === fellBack;
}
/** `boardShowing` for a component, so it updates when the choice changes. */
export function useBoardShowing(): boolean {
  return useSyncExternalStore(subscribe, boardShowing);
}

// A look that hangs: while a look starts, a mark says which one; it goes when the look says ready, falls back, or the
// page closes normally. A look that loops forever can freeze the whole page (frames may share its thread), so none of
// that happens and the mark is still there when the board next loads: that look isn't started again on its own.
const STARTING = "ckanban.lookStarting";
let startingAtLoad: LookKey | null = read(STARTING);

/** Look `k` starts on this page. */
export function markStarting(k: LookKey) {
  try { localStorage.setItem(STARTING, k); } catch {}
}
/** Look `k` stopped starting while the page kept answering: it is ready, fell back, was switched off, or the page
 *  closed normally. */
export function markStarted(k: LookKey) {
  try { if (localStorage.getItem(STARTING) === k) localStorage.removeItem(STARTING); } catch {}
  if (startingAtLoad === k) startingAtLoad = null;
}

/** True if look `k` was still starting when the board last closed (it hung the page). The mark stays until the look
 *  starts properly, so every reload shows the plain board until the user taps Try again. */
export function hungLastTime(k: LookKey): boolean {
  return startingAtLoad === k;
}

/** Reads the stored choice again, as a fresh page load would (for tests, which clear localStorage between cases). */
export function rereadLookChoice() {
  fellBack = null;
  switchedOff = null;
  startingAtLoad = read(STARTING);
  changed();
}
