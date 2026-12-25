// Going back from a message's page (no React here, so tests can drive it with a pretend history).
//
// A message page opened inside the app (a notification, a link in a ticket, Details in the Inbox) sits on top of the
// page the user was on, so Back returns there. One that started the app (a link from Telegram, a tapped notification)
// has nothing under it: the Inbox's address (#/~messages) goes there first, so Back lands on the Inbox. App.tsx turns
// that address into the Inbox when it is reached.
import { MESSAGES_HASH, messageHash, messagesRoute } from "../helper/helperText";

/**
 * The marker in history.state: "list" for the Inbox's address put under a message, "msg" for a message page with the
 * Inbox under it, "notif" for one opened over any other page the user was on.
 */
export const MSG_STATE = "ckMsgs";

/** The bits of window.history this uses. */
export interface Hist {
  readonly state: unknown;
  readonly length: number;
  replaceState(state: unknown, unused: string, url: string): void;
  pushState(state: unknown, unused: string, url: string): void;
  back(): void;
}

export type Marker = "list" | "msg" | "notif";
export const marker = (state: unknown): Marker | null => {
  const v = (state as Record<string, unknown> | null)?.[MSG_STATE];
  return v === "list" || v === "msg" || v === "notif" ? v : null;
};
const mark = (state: unknown, v: Marker) => ({ ...((state as object | null) ?? {}), [MSG_STATE]: v });

/**
 * Called when the address becomes a message's page. `fresh`: the page was just loaded, so nothing of the board's may be
 * under this entry and the Inbox goes there; otherwise the page the user came from is.
 */
export function settleMessagesEntry(h: Hist, hash: string, fresh: boolean): void {
  const id = messagesRoute(hash)?.id;
  const now = marker(h.state);
  if (!id || now === "msg" || now === "notif") return;
  if (!fresh) return h.replaceState(mark(h.state, "notif"), "", hash);
  h.replaceState(mark(null, "list"), "", MESSAGES_HASH);
  h.pushState(mark(null, "msg"), "", messageHash(id));
}

/** An alert's Details in the Inbox: its page on a new entry, over the Inbox. */
export function openFromInbox(h: Hist, id: string): void {
  h.pushState(mark(null, "msg"), "", messageHash(id));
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

/** What the message page's back button says: "‹ Back" over the page it was opened on, else "‹ Inbox". */
export const backLabel = (state: unknown) => (marker(state) === "notif" ? "‹ Back" : "‹ Inbox");

/**
 * The message page's own back (its button, the sideways swipe): Back when something of ours is under this entry, else (an
 * old entry) the Inbox's address on this one. Returns "back" or "replace" (the caller then shows the new page).
 */
export function backFromMessage(h: Hist): "back" | "replace" {
  const now = marker(h.state);
  if ((now === "msg" || now === "notif") && h.length > 1) {
    h.back();
    return "back";
  }
  h.replaceState(mark(null, "list"), "", MESSAGES_HASH);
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
