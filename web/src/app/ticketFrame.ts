// The board's own page in a frame beside the chat (features/chatpage/TicketFrame.tsx): it then shows one ticket and
// nothing else. Who is in that mode, what the two pages say to each other, and the frame's own history.
//
// The mode comes from the element around the page: `window.frameElement` is null when a page of another site frames this
// one, so a stranger can't switch it on, and no address does it either.
import { useEffect, useRef, useSyncExternalStore } from "react";
import { hashFor, parseHash } from "./hash";
import { afterBackSteps } from "./backEntry";
import { watchScrolling } from "../lib/scrollLine";
import { showToastsOutside, type ToastHost } from "../components/toast";
import type { TeamRequest } from "../features/team/Team";

/** On the iframe that holds a ticket. */
export const FRAME_ATTR = "data-ticket-frame";
/** On <html> of the page inside it (styles.css, lib/layers.ts). */
export const IN_FRAME = "data-in-ticket-frame";

export function inTicketFrame(): boolean {
  try {
    return window.parent !== window && !!window.frameElement?.hasAttribute(FRAME_ATTR);
  } catch {
    return false;
  }
}

// ---- what the pages say ----

/** A page the ticket leads to that isn't a ticket: the outer page opens it. */
export type FrameGo = { page: "team"; request?: TeamRequest } | { page: "schedules"; ticket?: string | null; bot?: string } | { page: "automations"; loop?: string | null }
  | { page: "chat"; bot?: string } | { page: "activity"; sent?: boolean } | { page: "memory" | "dreaming" | "inbox" | "settings" | "connections" };
/** To the frame. `n` counts the outer page's wishes, and the frame's answers repeat the last one it heard. */
export type ToFrame = { do: "open"; n: number; board: string; id: string; /** Into its form or message box, as Answer does. */ answer?: boolean } | { do: "close"; n: number }
  /** Esc: Back was pressed while something lies over the ticket. */
  | { do: "esc" }
  | ({ do: "around" } & Around);
/** How the ticket stands on the outer page, for the buttons in its header. */
export interface Around {
  /** Where its ‹ leads: the list's name, or "Chat" over the whole window. */
  back: string;
  /** Over the whole window. */
  full: boolean;
  /** There is no smaller place for it (a low window), so no button for one. */
  only: boolean;
  /** The outer page's own bar stands above the frame (over a file): the header leaves both buttons to it. */
  bar: boolean;
}
/** From the frame. `first`: it has just loaded. */
export type FromFrame = { n: number; first?: boolean } & (
  | { do: "shows"; board: string; id: string; title: string | null }
  | { do: "closed" }
  /** The user was asked about unsaved edits and keeps the ticket open. */
  | { do: "stays" }
  | { do: "dirty"; dirty: boolean }
  /** Esc, and nothing lies over the ticket: over the whole window it goes back beside the chat. */
  | { do: "small" }
  /** The ticket's header is there, with ‹ and full screen: the outer page's bar goes. */
  | { do: "head"; on: boolean }
  /** ‹ in that header. */
  | { do: "back" }
  | { do: "full" }
  /** What lies over the ticket now: a file, or a window (a preview, a photo). Beside the chat both get the whole window. */
  | { do: "over"; what: FrameOver | null }
  /** ⌘K in the ticket: the outer page opens its search over everything, and full screen stays. */
  | { do: "search" }
  | { do: "go"; go: FrameGo });

export type FrameOver = "file" | "window";

const TAG = "ckanban-ticket";
type Tagged<T> = { ckanban: typeof TAG; say: T };
const wrap = <T,>(say: T): Tagged<T> => ({ ckanban: TAG, say });
/** What `from` said, or null: another window, another site or another kind of message. */
function heard<T>(e: MessageEvent, from: MessageEventSource | null | undefined): T | null {
  if (!from || e.source !== from || e.origin !== location.origin) return null;
  const d = e.data as Partial<Tagged<T>> | null;
  return d && typeof d === "object" && d.ckanban === TAG && d.say && typeof d.say === "object" ? d.say : null;
}
export const sayToFrame = (frame: HTMLIFrameElement, say: ToFrame) => frame.contentWindow?.postMessage(wrap(say), location.origin);
export const heardFromFrame = (e: MessageEvent, frame: HTMLIFrameElement | null) => heard<FromFrame>(e, frame?.contentWindow);

/** On the outer page's window: the frame asks for a page (App.tsx opens it). */
export const FRAME_GO = "ckanban:frame-go";

/** On the outer page's window: the frame asks for the search (useAppKeys.ts opens it). */
export const FRAME_SEARCH = "ckanban:frame-search";

let heardN = 0;
/** Its scroll bars look like the Chat page's (styles.css). */
let unwatch = () => {};
const sayOut = (say: { [K in FromFrame["do"]]: Omit<Extract<FromFrame, { do: K }>, "n"> }[FromFrame["do"]]) =>
  window.parent.postMessage(wrap({ ...say, n: heardN }), location.origin);
/** In the frame: the outer page opens this. */
export const frameGo = (go: FrameGo) => sayOut({ do: "go", go });
/** In the frame: ⌘K. A browser forgets what had the keyboard in here once the search has it, so the next time this page gets
 *  the keyboard (Esc in the search) it goes back there. */
export function frameSearch() {
  const was = document.activeElement;
  giveBack();
  if (was instanceof HTMLElement && was !== document.body) {
    const back = () => { giveBack(); if (was.isConnected && document.activeElement === document.body) was.focus({ preventScroll: true }); };
    giveBack = () => { window.removeEventListener("focus", back); giveBack = () => {}; };
    window.addEventListener("focus", back);
  }
  sayOut({ do: "search" });
}
let giveBack = () => {};

// ---- over the whole window ----

/** On the outer page's box around the frame while the ticket has the whole window. */
export const FULL_ATTR = "data-full";
/** The ticket stands beside the chat, not over the whole window. */
export const besideChat = () => inTicketFrame() && !window.frameElement!.closest(`[${FULL_ATTR}]`);
/** Esc in the ticket itself. True: it had the whole window and goes back beside the chat. */
export function frameEscape(): boolean {
  if (!inTicketFrame() || besideChat()) return false;
  sayOut({ do: "small" });
  return true;
}

// ---- the ticket's header, which holds the outer page's two buttons ----

let around: Around | null = null;
const aroundHeard = new Set<() => void>();
const setAround = (to: Around | null) => { around = to; aroundHeard.forEach((f) => f()); };
const onAround = (f: () => void) => { aroundHeard.add(f); return () => void aroundHeard.delete(f); };
let heads = 0;
let headSaid = false;
/** In the ticket's header: how the ticket stands on the outer page, and that this header now has its buttons. Null: not
 *  beside the chat, or the outer page hasn't said yet (its own bar shows until then). */
export function useFrameHead(): Around | null {
  const now = useSyncExternalStore(onAround, () => around);
  const on = !!now;
  useEffect(() => {
    if (!on) return;
    // After this task: the header of the next ticket isn't a header that went.
    const tell = () => queueMicrotask(() => { if (heads > 0 !== headSaid) sayOut({ do: "head", on: headSaid = heads > 0 }); });
    heads++;
    tell();
    return () => { heads--; tell(); };
  }, [on]);
  return now;
}
export const frameBack = () => sayOut({ do: "back" });
export const frameFull = (on: boolean) => sayOut({ do: on ? "full" : "small" });

const overs: FrameOver[] = [];
let overSaid: FrameOver | null = null;
/** In the frame: while `on`, this lies over the ticket and gets the whole window. Outside a frame it does nothing. */
export function useFrameOver(what: FrameOver, on = true) {
  useEffect(() => {
    if (!on || !inTicketFrame()) return;
    // After this task: a file that takes the place of another isn't a file that closed.
    const tell = () => queueMicrotask(() => {
      const now = overs.includes("window") ? "window" : overs[0] ?? null;
      if (now !== overSaid) sayOut({ do: "over", what: overSaid = now });
    });
    overs.push(what);
    tell();
    return () => { overs.splice(overs.indexOf(what), 1); tell(); };
  }, [what, on]);
}

/**
 * Another width breaks every line anew, and a scroll place in pixels then shows other words. Each box that was scrolled
 * keeps what stood at its top there. One at its end follows its end by itself (hooks/useChatFollow.ts).
 */
function keepPlaces(): () => void {
  const places = new Map<Element, { at: Element; off: number }>();
  let width = window.innerWidth, busy = false;
  const note = (box: Element) => {
    if (box.scrollTop <= 0 || box.scrollHeight - box.scrollTop - box.clientHeight < 2) return void places.delete(box);
    const r = box.getBoundingClientRect();
    const at = document.elementFromPoint?.(r.left + box.clientWidth / 2, r.top + 24);
    if (at && at !== box && box.contains(at)) places.set(box, { at, off: at.getBoundingClientRect().top - r.top });
  };
  const onScroll = (e: Event) => { if (!busy && window.innerWidth === width && e.target instanceof Element) note(e.target); };
  const restore = () => {
    for (const [box, { at, off }] of places) {
      if (!box.isConnected || !at.isConnected || !at.getClientRects().length) { places.delete(box); continue; }
      box.scrollTop += at.getBoundingClientRect().top - box.getBoundingClientRect().top - off;
    }
  };
  const onResize = () => {
    if (window.innerWidth === width) return;
    width = window.innerWidth;
    busy = true;
    // Once when the page has its new width, once after what answered to that.
    requestAnimationFrame(() => { restore(); requestAnimationFrame(() => { restore(); busy = false; }); });
  };
  window.addEventListener("scroll", onScroll, { capture: true, passive: true });
  window.addEventListener("resize", onResize);
  return () => { window.removeEventListener("scroll", onScroll, true); window.removeEventListener("resize", onResize); };
}

// ---- the frame's own history ----
//
// A frame shares the window's Back with the page around it, so one entry added here would take a Back from that page.
// Inside, the app keeps its entries in memory instead: `history` works as always (dialogs and tickets opened from
// tickets add steps and go back over them), and the browser never hears of it.

interface Entry { state: unknown; url: string }
let entries: Entry[] = [];
let at = 0;
const native = () => History.prototype.replaceState;
const show = (e: Entry) => native().call(history, null, "", e.url);

function jump(to: number) {
  const next = entries[to];
  if (!next || to === at) return;
  arrive(() => { at = to; }, next);
}
function arrive(move: () => void, next: Entry) {
  const oldURL = location.href;
  move();
  show(next);
  window.dispatchEvent(new PopStateEvent("popstate", { state: next.state }));
  if (location.href !== oldURL) window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: location.href }));
}

const PRIVATE = { state: 0, length: 0, pushState: 0, replaceState: 0, go: 0, back: 0, forward: 0 };
/** Before the app's first render: marks the page and gives it its own history. False: an ordinary page. */
export function enterTicketFrame(): boolean {
  if (!inTicketFrame()) return false;
  const root = document.documentElement;
  if (root.hasAttribute(IN_FRAME)) return true;
  root.setAttribute(IN_FRAME, "");
  showToastsOutside((window.frameElement as Element & { toasts?: ToastHost }).toasts ?? null);
  unwatch();
  const off = [watchScrolling(), keepPlaces()];
  unwatch = () => off.forEach((f) => f());
  heardN = 0;
  overs.length = 0;
  overSaid = null;
  setAround(null);
  headSaid = false;
  entries = [{ state: null, url: location.href }];
  at = 0;
  const resolve = (url?: string | URL | null) => (url == null ? location.href : new URL(url, location.href).href);
  // Later, as the browser does it.
  const go = (n = 0) => void setTimeout(() => (n ? jump(at + n) : location.reload()));
  const mine: PropertyDescriptorMap = {
    state: { get: () => entries[at].state },
    length: { get: () => entries.length },
    pushState: { value: (state: unknown, _: string, url?: string | URL | null) => {
      entries = [...entries.slice(0, at + 1), { state, url: resolve(url) }];
      at++;
      show(entries[at]);
    } },
    replaceState: { value: (state: unknown, _: string, url?: string | URL | null) => {
      entries[at] = { state, url: resolve(url) };
      show(entries[at]);
    } },
    go: { value: go },
    back: { value: () => go(-1) },
    forward: { value: () => go(1) },
  };
  for (const k of Object.keys(PRIVATE)) mine[k].configurable = true;
  Object.defineProperties(history, mine);
  // A plain link to a place on the board would add a real entry.
  window.addEventListener("click", onLink);
  return true;
}
/** For tests. */
export function leaveTicketFrame() {
  for (const k of Object.keys(PRIVATE)) delete (history as unknown as Record<string, unknown>)[k];
  document.documentElement.removeAttribute(IN_FRAME);
  showToastsOutside(null);
  setAround(null);
  unwatch();
  window.removeEventListener("click", onLink);
}

function onLink(e: MouseEvent) {
  if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = (e.target as Element | null)?.closest?.<HTMLAnchorElement>("a[href]");
  if (!a || (a.target && a.target !== "_self") || a.hasAttribute("download")) return;
  const to = new URL(a.href, location.href);
  if (to.origin !== location.origin || to.pathname !== location.pathname || !to.hash) return;
  e.preventDefault();
  if (to.href === location.href) return;
  const oldURL = location.href;
  history.pushState(null, "", to.hash);
  window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: location.href }));
}

const ticketOf = (url: string) => {
  const h = parseHash(new URL(url).hash);
  return h.slug && h.ticket ? `${h.slug}/${h.ticket}` : null;
};
/** The entry of the ticket this one was opened from, or -1. */
function before(): number {
  const here = ticketOf(location.href);
  for (let i = at - 1; i >= 0; i--) {
    const t = ticketOf(entries[i].url);
    if (t && t !== here) return i;
  }
  return -1;
}
/** Starts over at `hash`: nothing to go back to. */
function startAt(hash: string) {
  const next = { state: null, url: new URL(hash, location.href).href };
  arrive(() => { entries = [next]; at = 0; }, next);
}

/** Closes the ticket: back to the one it was opened from, else none is left and the outer page shows its list. */
export function closeFramedTicket(board: string | null, id: string | null) {
  setTimeout(() => {
    // The outer page can open another ticket during the slide-out or this timeout.
    if (!board || !id || ticketOf(location.href) !== `${board}/${id}`) return;
    const i = before();
    if (i >= 0) jump(i);
    else startAt(hashFor(board));
  });
}

/**
 * In the frame: does what the outer page asks and tells it what shows.
 * `leave`: asks about unsaved edits first; `drop`: forgets them. Returns whether Back leads to another ticket.
 */
export function useTicketFrame(on: boolean, { board, id, title, dirty, leave, drop, onAnswer }: {
  board: string | null; id: string | null; title: string | null; dirty: boolean;
  leave: (fn: () => void, stays?: () => void) => void; drop: () => void; onAnswer: (id: string) => void;
}): boolean {
  const now = useRef({ board, id, title, dirty, leave, drop, onAnswer });
  now.current = { board, id, title, dirty, leave, drop, onAnswer };
  const first = useRef(true);
  const tell = useRef(() => {
    const { board, id, title } = now.current;
    const start = first.current ? { first: true } : {};
    first.current = false;
    sayOut(board && id ? { do: "shows", board, id, title, ...start } : { do: "closed", ...start });
  }).current;
  useEffect(() => { if (on) tell(); }, [on, board, id, title]);
  useEffect(() => { if (on) sayOut({ do: "dirty", dirty }); }, [on, dirty]);
  useEffect(() => {
    if (!on) return;
    const onMessage = (e: MessageEvent) => {
      const say = heard<ToFrame>(e, window.parent);
      if (!say) return;
      if (say.do === "esc") return void document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      if (say.do === "around") return setAround({ back: say.back, full: say.full, only: say.only, bar: say.bar });
      heardN = say.n;
      const { board, id, dirty, leave, drop } = now.current;
      if (say.do === "open" && say.board === board && say.id === id) {
        if (say.answer) now.current.onAnswer(say.id);
        return tell();
      }
      if (say.do === "close" && !id) return tell();
      // It stays for now, and the question shows: the outer page keeps this ticket too.
      if (dirty) tell();
      leave(() => {
        if (dirty) drop();
        afterBackSteps(() => {
          startAt(say.do === "open" ? hashFor(say.board, say.id) : hashFor(now.current.board));
          if (say.do === "open" && say.answer) now.current.onAnswer(say.id);
        });
      }, () => sayOut({ do: "stays" }));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [on]);
  const nested = on && !!id && before() >= 0;
  return nested;
}
