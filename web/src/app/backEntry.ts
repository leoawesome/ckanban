// The phone's Back gesture (and browser Back) closes the window on top instead of leaving the app.
// Each open layer (a dialog, the file viewer, the Outputs reader, a phone detail screen) adds one history entry with
// the same URL; its token goes into the entry's state (ckLayers, copied up so the entry knows every layer under it).
// Back pops the top entry: every layer whose token is no longer in the current entry closes, others stay.
// Closing a layer any other way (its ×, Esc, swipe down, Save) goes back over its entry, so none is left behind;
// several layers closing at once (a confirm and the dialog under it) go back over all of theirs in one step. A layer
// that opens as another closes (a Menu item opening its dialog) reuses the closing layer's entry.
// Chrome on Android skips an entry added without a touch, so the next Back would leave the app. A layer still open after
// Back (it asked "Discard draft?") or opened by itself is therefore watched there: Chrome's CloseWatcher hears the next
// Back, and the next touch gives the layer a real entry again. Other browsers always get the entry.
// Kept free of DOM types (history and window come from globalThis) so the root typecheck and bun tests can load it.
import { useEffect, useRef, useState } from "react";

type HistoryLike = { readonly state: unknown; pushState(state: unknown, unused: string): void; replaceState(state: unknown, unused: string): void; go(delta: number): void };
type WindowLike = { addEventListener(type: string, fn: (e: unknown) => void, capture?: boolean): void };
type Watcher = { onclose: (() => void) | null; destroy(): void };
const nav = () => (globalThis as unknown as { history: HistoryLike }).history;
const win = () => (globalThis as unknown as { window: WindowLike }).window;

/** `watched`: it has no entry, a CloseWatcher hears Back for it while it is on top. */
type Layer = { token: string; onBack: () => void; keep?: boolean; ignorePop?: () => boolean; again?: boolean; watchUntouched?: boolean; watched?: boolean };

/** Open layers, bottom first. */
const live: Layer[] = [];
/** Layers closed by the page (not by Back) since the last flush. */
const closing = new Set<string>();
/** Back steps this module took itself: their popstate is not the user's. */
let ignore = 0;
let queued = false;
let listening = false;
let seq = 0;
/** The user touched the page or typed since the last Back: Chrome keeps an entry added now. */
let touched = false;
/** The one CloseWatcher alive, for the top layer. Chrome lets those made without a touch share one Back, so two would
 *  both close: the old one always ends before the next is made. */
let watcher: { layer: Layer; w: Watcher } | null = null;
/** Questions without an entry of their own ("Discard draft?"), newest last: Back answers the top one. */
const asks: (() => void)[] = [];

/** Chrome on Android only: on a computer a CloseWatcher hears Esc, which lib/layers.ts handles, and never Back. */
function watcherClass(): (new () => Watcher) | null {
  const w = globalThis as unknown as { CloseWatcher?: new () => Watcher; navigator?: { userAgent?: string } };
  return w.CloseWatcher && /Android/.test(w.navigator?.userAgent ?? "") ? w.CloseWatcher : null;
}

/** Keeps the one watcher on the top layer, when that layer is watched. */
function watchTop() {
  const last = live[live.length - 1];
  const layer = last?.watched || last?.watchUntouched ? last : null;
  if ((watcher?.layer ?? null) === layer) return;
  const old = watcher;
  watcher = null;
  old?.w.destroy();
  const Class = watcherClass();
  if (!layer || !Class) return;
  const w = new Class();
  watcher = { layer, w };
  w.onclose = () => {
    if (watcher?.w !== w) return; // ended by this module
    watcher = null;
    touched = false;
    // Chat needs a real entry for its address, even before the first tap. Chrome may skip
    // its parent on a gesture. An explicit one-step traversal still reaches that parent.
    if (!layer.watched && layersOf(nav().state).at(-1) === layer.token) {
      nav().go(-1);
      return;
    }
    drop(layer);
    layer.onBack();
  };
}

/** A touch: the watched layers on top get real entries, so whatever opens over them (a ticket) has its own Back. */
function onTouch() {
  touched = true;
  if (ignore > 0 || queued) return;
  let i = live.length;
  while (i > 0 && live[i - 1].watched) i--;
  const top = live.slice(i);
  if (!top.length) return;
  for (const l of top) {
    l.watched = false;
    addEntry(l);
  }
  watchTop();
}

export function layersOf(state: unknown): string[] {
  const l = (state as { ckLayers?: unknown } | null)?.ckLayers;
  return Array.isArray(l) ? l.filter((x): x is string => typeof x === "string") : [];
}

function drop(l: Layer) {
  const i = live.indexOf(l);
  if (i >= 0) live.splice(i, 1);
  watchTop();
}

/** Work waiting for this module's own back steps to land (afterBackSteps). */
const waiting: (() => void)[] = [];

function settle() {
  if (queued || ignore > 0) return;
  for (const fn of waiting.splice(0)) fn();
}

function onPop() {
  if (ignore > 0) {
    ignore--;
    settle();
    return;
  }
  // Changing the hash can send popstate before hashchange. Check here because Chrome can run
  // this window listener before a later capture listener on the same window.
  if (live.some(l => l.ignorePop?.())) return;
  touched = false;
  const now = new Set(layersOf(nav().state));
  const gone = (l: Layer) => !l.watched && !now.has(l.token);
  // A watched layer has no entry to miss: it closes only with a layer under it.
  const lowest = live.findIndex(gone);
  if (lowest < 0) return;
  const out = live.filter((l, i) => gone(l) || (l.watched && i > lowest));
  for (const l of out.reverse()) {
    drop(l);
    l.onBack();
  }
}

/** Goes back over the entries of the layers the page closed, when they are the top of the current entry's stack. */
function flush() {
  queued = false;
  const chain = layersOf(nav().state);
  let i = chain.length;
  while (i > 0 && closing.has(chain[i - 1])) i--;
  closing.clear();
  const n = chain.length - i;
  if (n > 0) {
    ignore++;
    nav().go(-n);
  }
  settle();
}

/** How long afterBackSteps waits at most for a back step's popstate (a browser that never sends one). */
const SETTLE_MAX_MS = 1000;

/**
 * Runs `fn` once the layers closing now (a sheet whose pick also changes the URL) have gone back over their history
 * entries. A pick that replaces the current entry's URL (stepping to the next ticket) must wait for that: done at
 * once, it lands on the closing layer's entry, and the back step then returns to the old URL and reopens the old
 * ticket. With no layer open (desktop) it runs at once. Otherwise it looks after this task, when React has unmounted
 * the closing layer and queued its back step, and waits for that step's popstate (at most SETTLE_MAX_MS).
 */
export function afterBackSteps(fn: () => void) {
  if (!live.length && !queued && ignore === 0) return fn();
  setTimeout(() => waitForSettlement(fn), 0);
}

function waitForSettlement(fn: () => void) {
  let done = false;
  const once = () => {
    if (done) return;
    done = true;
    const i = waiting.indexOf(once);
    if (i >= 0) waiting.splice(i, 1);
    fn();
  };
  waiting.push(once);
  settle();
  setTimeout(once, SETTLE_MAX_MS);
}

/** A push during history.go can be discarded when the earlier traversal lands.
 * Reuse the existing popstate wait only while a traversal is actually in flight.
 * In the same task we still want push() to take over the closing sheet's entry. */
export function afterPendingBack(fn: () => void) {
  if (ignore > 0) waitForSettlement(fn);
  else fn();
}

function listen() {
  if (listening) return;
  win().addEventListener("popstate", onPop);
  win().addEventListener("pointerup", onTouch, true);
  // Esc is no touch for Chrome. Typing is, but the layers get their entries only from a touch.
  win().addEventListener("keydown", (e) => { if ((e as { key?: string }).key !== "Escape") touched = true; }, true);
  listening = true;
}

function push(l: Layer) {
  listen();
  const s = (nav().state ?? {}) as Record<string, unknown>;
  live.push(l);
  enter(l, s);
  watchTop();
}

function enter(l: Layer, s: Record<string, unknown>) {
  // A layer closing in this same moment (a menu item closes its sheet and opens a dialog): the new layer takes over
  // the closing one's entry instead of stacking on it, which would leave a dead entry under the dialog that the
  // going-back flush can no longer reach (it only goes back over closed layers at the top).
  const chain = layersOf(s);
  if (chain.length && closing.has(chain[chain.length - 1])) {
    l.watchUntouched = false;
    closing.delete(chain[chain.length - 1]);
    nav().replaceState({ ...s, ckLayers: [...chain.slice(0, -1), l.token] }, "");
    return;
  }
  // A page (`keep`) opened by itself keeps its entry: a ticket can open over it from an alert, without a touch.
  l.watchUntouched = l.watchUntouched && !touched && !!watcherClass();
  if (!l.watchUntouched && !touched && (!l.keep || l.again) && watcherClass()) {
    l.watched = true;
    return;
  }
  addEntry(l);
}

function addEntry(l: Layer) {
  const s = (nav().state ?? {}) as Record<string, unknown>;
  // One more entry for ticketHistory.ts to go back over when the open ticket closes.
  const depth = typeof s.ckDepth === "number" ? { ckDepth: s.ckDepth + 1 } : {};
  nav().pushState({ ...s, ...depth, ckLayers: [...layersOf(s), l.token] }, "");
}

/**
 * Adds a history entry for a layer: Back (popping it) calls `onBack`. Returns what to call when the layer closes any
 * other way; that goes back over its entry (batched with other layers closing in the same moment). `again`: the layer
 * was open already and stayed open after a Back.
 */
export function openBackEntry(onBack: () => void, keep = false, again = false, ignorePop?: () => boolean, watchUntouched = false): () => void {
  const layer: Layer = { token: `l${++seq}`, onBack, keep, again, ignorePop, watchUntouched };
  let closed = false;
  afterPendingBack(() => {
    if (!closed) push(layer);
  });
  return () => {
    closed = true;
    if (!live.includes(layer)) return; // closed by Back: its entry is already gone
    drop(layer);
    if (layer.watched) return;
    // Its entry has another page's address right under it (pageAgainState): leave the entry, without the layer, instead of
    // going back onto that page.
    const s = nav().state as Record<string, unknown> | null;
    if (s?.ckStay === layer.token) {
      const { ckStay: _stay, ...rest } = s;
      nav().replaceState({ ...rest, ckLayers: layersOf(s).filter((t) => t !== layer.token) }, "");
    } else closing.add(layer.token);
    if (!queued) {
      queued = true;
      queueMicrotask(flush);
    }
  };
}

/**
 * While `active`, the layer has its own history entry: Back calls `onBack` (which normally closes it). If the layer is
 * still open afterwards (onBack asked "Discard draft?" instead), it gets a fresh entry or is watched, so the next Back
 * works too: with a question open (useBackAnswer) that one answers it.
 * When it closes another way, its entry is gone from history right after.
 */
export function useBackEntry(active: boolean, onBack: () => void, opts?: { keep?: boolean; watchUntouched?: boolean; ignorePop?: () => boolean }) {
  const keep = !!opts?.keep;
  const ignorePop = useRef(opts?.ignorePop);
  ignorePop.current = opts?.ignorePop;
  const fn = useRef(onBack);
  fn.current = onBack;
  const [gen, setGen] = useState(0);
  const again = useRef(false);
  // Touches count from the start, also the one that opens the first layer.
  useEffect(listen, []);
  useEffect(() => {
    const stayed = again.current;
    again.current = false;
    if (!active) return;
    return openBackEntry(() => {
      (asks[asks.length - 1] ?? fn.current)();
      again.current = true;
      setGen((g) => g + 1);
    }, keep, stayed, () => !!ignorePop.current?.(), opts?.watchUntouched);
  }, [active, gen, keep, opts?.watchUntouched]);
}

/** While `active`, a question open over a layer: Back calls `cancel`, and the layer under it stays as it is. */
export function useBackAnswer(active: boolean, cancel: () => void) {
  const fn = useRef(cancel);
  fn.current = cancel;
  useEffect(() => {
    if (!active) return;
    const ask = () => fn.current();
    asks.push(ask);
    return () => { asks.splice(asks.indexOf(ask), 1); };
  }, [active]);
}

/**
 * The layers of `state` that stay open under a page opened on top with a new URL (a ticket opened from the phone's Ask
 * tab): the page's entry carries them, so Back from a dialog over that page doesn't close them. Only layers opened with
 * `keep` (a phone tab); a dialog closing as the page opens is left out, or its going back would close the page.
 */
export function keptLayers(state: unknown): string[] {
  const kept = new Set(live.filter((l) => l.keep && !closing.has(l.token)).map((l) => l.token));
  return layersOf(state).filter((t) => kept.has(t));
}

/**
 * The state for a page shown again on an entry of its own over an alert or a ticket: it carries the page's layer (the
 * lowest), and closing the page keeps the entry (there is no plain one under it to go back to).
 */
export function pageAgainState(state: unknown): object | null {
  const layer = keptLayers(state).slice(0, 1);
  return layer.length ? { ckLayers: layer, ckStay: layer[0] } : null;
}

/**
 * After a reload the entry still names the layers that were open, but none is: goes back over their entries, so none is
 * left as a Back that does nothing. Returns whether it did.
 */
export function leaveOldLayers(): boolean {
  const n = live.length || queued || ignore > 0 ? 0 : layersOf(nav().state).length;
  if (!n) return false;
  listen();
  ignore++;
  nav().go(-n);
  return true;
}

/** The entry's layers are all open: a page wrote it, and that page still stands. False for a typed address, an entry
 *  another address was opened over, and one reached with Forward after its page closed. */
export function layersLive(state: unknown): boolean {
  const l = layersOf(state);
  return !!l.length && l.every((t) => live.some((x) => x.token === t));
}

/** Whether any layer has a history entry now (exitGuard.ts adds its guard only with none). */
export function backLayersOpen(): boolean {
  return live.length > 0 || queued || ignore > 0;
}

/** For tests: forget every layer. */
export function resetBackEntries() {
  live.length = 0;
  asks.length = 0;
  touched = false;
  watchTop();
  closing.clear();
  waiting.length = 0;
  ignore = 0;
  queued = false;
  listening = false;
}
