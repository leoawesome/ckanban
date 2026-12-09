// Going back on the Alerts screens (no React here, so tests can drive it with a pretend history).
//
// Every message page sits on a history entry with the Alerts list right under it, and the list sits on an entry
// with the board under it. So the phone's back gesture (or browser Back) on a message always lands on the list, and
// Back on the list lands on the board, however the message was opened: a row, a notification, a toast, the bell,
// or a fresh page load. A message that isn't an alert (a summary, a direct message) isn't on the list, so its Back
// skips the list and lands on the board.
//
// A notification's message is the one exception: it opens on top of whatever page the user was on (marker "notif"),
// so Back returns to that page. A notification that launches the app (sw.js adds ?from=notif) puts the board under it.
import { MESSAGES_HASH, messageHash, messagesRoute } from "../helper/helperText";

/**
 * The marker in history.state: "list" for the Alerts list, "msg" for a message page with the list under it, "notif"
 * for a message a notification opened over the page the user was on (or over the board, when it launched the app).
 */
export const MSG_STATE = "ckMsgs";

/** The bits of window.history this uses. */
export interface Hist {
  readonly state: unknown;
  readonly length: number;
  replaceState(state: unknown, unused: string, url: string): void;
  pushState(state: unknown, unused: string, url: string): void;
  back(): void;
  go(delta: number): void;
}

export type Marker = "list" | "msg" | "notif";
export const marker = (state: unknown): Marker | null => {
  const v = (state as Record<string, unknown> | null)?.[MSG_STATE];
  return v === "list" || v === "msg" || v === "notif" ? v : null;
};
const mark = (state: unknown, v: Marker) => ({ ...((state as object | null) ?? {}), [MSG_STATE]: v });

/**
 * Called when the address becomes a Messages route. prevHash: the address before (a hashchange's old one; null on the
 * first load, when nothing of the board's may be under this entry). Puts the entries Back needs under this one.
 */
export function settleMessagesEntry(h: Hist, hash: string, prevHash: string | null, boardHash: string, fromNotif = false): void {
  const route = messagesRoute(hash);
  if (!route) return;
  const now = marker(h.state);
  if (route.id === null ? now === "list" : now === "msg" || now === "notif") return;
  // The app launched by a notification's tap: the board under the message, so Back lands on the board.
  if (prevHash === null && fromNotif && route.id !== null) {
    h.replaceState(null, "", boardHash);
    h.pushState(mark(null, "notif"), "", messageHash(route.id));
    return;
  }
  const prev = prevHash === null ? null : messagesRoute(prevHash);
  // Only the list itself was under it (a toast's Open on the list): just mark this entry.
  if (route.id !== null && prev && prev.id === null) {
    h.replaceState(mark(h.state, "msg"), "", hash);
    return;
  }
  // A fresh load (nothing of ours under it), or a link from a message page ("✉ 1 new", a toast): what is under this
  // entry is a message, so marking it would make Back (and ‹ Board) land there. Put the board here first instead.
  if (prevHash === null || (prev !== null && prev.id !== null)) {
    h.replaceState(null, "", boardHash);
    h.pushState(mark(null, "list"), "", MESSAGES_HASH);
  } else {
    h.replaceState(mark(route.id === null ? h.state : null, "list"), "", MESSAGES_HASH);
  }
  if (route.id !== null) h.pushState(mark(null, "msg"), "", messageHash(route.id));
}

/** A row on the list opens its message on a new entry (the list stays under it). */
export function openFromList(h: Hist, id: string): void {
  h.pushState(mark(null, "msg"), "", messageHash(id));
}

/** Where a message page was opened from, when not the Alerts list: "inbox" for the phone's Inbox tab. */
export const FROM_STATE = "ckFrom";

/**
 * An alert's Details opened from the phone's Inbox tab: a "msg" entry over the board (the tab), so Back (backToList)
 * steps back onto the Inbox tab; FROM_STATE makes its button say "‹ Inbox".
 */
export function openFromInbox(h: Hist, id: string): void {
  h.pushState({ ...mark(null, "msg"), [FROM_STATE]: "inbox" }, "", messageHash(id));
}

/**
 * A tapped notification while the app is open (push.ts): its message opens on a new entry over the page the user is
 * on, so Back returns there. Returns false when the address isn't a message page (the caller just sets the hash).
 */
export function openFromNotification(h: Hist, hash: string, currentHash: string): boolean {
  const route = messagesRoute(hash);
  if (!route || route.id === null) return false;
  if (currentHash !== hash) h.pushState(mark(null, "notif"), "", messageHash(route.id));
  return true;
}

/**
 * What the message page's back button says: "‹ Back" over the page a notification opened it on, "‹ Inbox" when the
 * phone's Inbox tab opened it, else "‹ Alerts" for an alert (urgent, reminder, practice) and "‹ Board" for any other message.
 */
export const backLabel = (state: unknown, alert = true) => (marker(state) === "notif" ? "‹ Back"
  : (state as Record<string, unknown> | null)?.[FROM_STATE] === "inbox" ? "‹ Inbox" : alert ? "‹ Alerts" : "‹ Board");

/**
 * The message page's own back for a message that isn't an alert: a notification's entry as for alerts; with the list
 * under it (and the board under the list), two steps back to the board; else (an old entry) the board on this entry.
 */
export function backFromMessage(h: Hist, boardHash: string, alert: boolean): "back" | "replace" {
  const now = marker(h.state);
  // From the Inbox tab only the board (the tab) is under it, whatever the message is.
  if (alert || now === "notif" || (h.state as Record<string, unknown> | null)?.[FROM_STATE] === "inbox") return backToList(h, boardHash);
  if (now === "msg") {
    h.go(-2);
    return "back";
  }
  h.replaceState(null, "", boardHash);
  return "replace";
}

/**
 * The page's own back (‹ Alerts / ‹ Back, the sideways swipe): Back when the list (or, for a notification, the page
 * the user was on) is under this entry, else (an old entry from before this) put the list here. A notification's entry
 * with nothing under it goes to the board instead. Returns "back" or "replace" (the caller then shows the new page).
 */
export function backToList(h: Hist, boardHash: string): "back" | "replace" {
  const now = marker(h.state);
  if (now === "notif" && h.length <= 1) {
    h.replaceState(null, "", boardHash);
    return "replace";
  }
  if (now === "msg" || now === "notif") {
    h.back();
    return "back";
  }
  h.replaceState(mark(null, "list"), "", MESSAGES_HASH);
  return "replace";
}

/** ‹ Board on the list: Back when the board is under it, else go to the board on this entry. */
export function backToBoard(h: Hist, boardHash: string): "back" | "replace" {
  if (marker(h.state) === "list") {
    h.back();
    return "back";
  }
  h.replaceState(null, "", boardHash);
  return "replace";
}

/** The first moves of a touch decide what it is: "back" (mostly sideways, to the right), "scroll" (anything else), or not yet. */
export function swipeIntent(dx: number, dy: number): "back" | "scroll" | null {
  const ax = Math.abs(dx), ay = Math.abs(dy);
  if (ax < 10 && ay < 10) return null;
  return dx > 0 && ax > ay * 2 ? "back" : "scroll";
}

/** Whether a sideways drag this far (px) in this long (ms) closes the page: past 90px, or a quick 40px flick. */
export const swipeCloses = (dx: number, ms: number) => dx > 90 || (dx > 40 && ms < 250);
