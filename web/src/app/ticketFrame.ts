// The board's own page in a frame beside the chat (features/chatpage/TicketFrame.tsx): it then shows one ticket and
// nothing else. Who is in that mode, what the two pages say to each other, and the frame's own history.
//
// The mode comes from the element around the page: `window.frameElement` is null when a page of another site frames this
// one, so a stranger can't switch it on, and no address does it either.
import { useEffect, useRef } from "react";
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
  | { page: "chat"; bot?: string } | { page: "memory" | "dreaming" | "inbox" | "settings" | "connections" };
/** To the frame. `n` counts the outer page's wishes, and the frame's answers repeat the last one it heard. */
export type ToFrame = { do: "open"; n: number; board: string; id: string; /** Into its form or message box, as Answer does. */ answer?: boolean } | { do: "close"; n: number };
/** From the frame. `first`: it has just loaded. */
export type FromFrame = { n: number; first?: boolean } & (
  | { do: "shows"; board: string; id: string; title: string | null }
  | { do: "closed" }
  /** The user was asked about unsaved edits and keeps the ticket open. */
  | { do: "stays" }
  | { do: "dirty"; dirty: boolean }
  | { do: "go"; go: FrameGo });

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

let heardN = 0;
/** Its scroll bars look like the Chat page's (styles.css). */
let unwatch = () => {};
const sayOut = (say: { [K in FromFrame["do"]]: Omit<Extract<FromFrame, { do: K }>, "n"> }[FromFrame["do"]]) =>
  window.parent.postMessage(wrap({ ...say, n: heardN }), location.origin);
/** In the frame: the outer page opens this. */
export const frameGo = (go: FrameGo) => sayOut({ do: "go", go });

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
  unwatch = watchScrolling();
  heardN = 0;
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
export function closeFramedTicket(board: string | null) {
  setTimeout(() => {
    const i = before();
    if (i >= 0) jump(i);
    else startAt(hashFor(board));
  });
}

/**
 * In the frame: does what the outer page asks and tells it what shows.
 * `covered`: a page over the ticket (the side chat) took its address for a while; that isn't closing.
 * `leave`: asks about unsaved edits first; `drop`: forgets them. Returns whether Back leads to another ticket.
 */
export function useTicketFrame(on: boolean, { board, id, title, covered, dirty, leave, drop, onAnswer }: {
  board: string | null; id: string | null; title: string | null; covered: boolean; dirty: boolean;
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
  useEffect(() => { if (on && (id || !covered)) tell(); }, [on, board, id, title, covered]);
  useEffect(() => { if (on) sayOut({ do: "dirty", dirty }); }, [on, dirty]);
  useEffect(() => {
    if (!on) return;
    const onMessage = (e: MessageEvent) => {
      const say = heard<ToFrame>(e, window.parent);
      if (!say) return;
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
  // The ticket's own ‹ shows only then: "‹ All tickets" stands above the frame (styles.css).
  useEffect(() => { if (on) document.documentElement.toggleAttribute("data-nested", nested); }, [on, nested]);
  return nested;
}
