import { type ChannelLike, LIVE_NAME, type LocksLike, type PageLike, type SourceLike, createLive } from "../../app/liveEvents";
import { shareSid, shareSource } from "../shareMode";
import { NO_ANSWER, boardDown, fromBoard, isNoAnswer } from "../boardDown";
import type { BusEvent } from "./types/board";
import type { Ticket } from "./types/ticket";

import { askAndResend, type ConfirmAnswer, type ServerConfirm } from "./confirm";

export { NotStarted, serverConfirmOf, resendBody, type ConfirmAnswer, type ServerConfirm } from "./confirm";
let askConfirm: ((q: ServerConfirm) => Promise<ConfirmAnswer>) | null = null;
/** ParallelConfirm registers the dialog that answers ServerConfirm questions (null: unregister). */
export function setServerConfirm(fn: typeof askConfirm) { askConfirm = fn; }

/** The board has no such route. The page can be newer than the board: it is live once built, the board after its restart. */
const NOT_YET = "The board doesn't know this yet. New buttons work after the board has restarted.";

/** Changes (a tap, an upload) on their way to the board: the page isn't loaded again meanwhile (app/newVersion.ts). */
let sending = 0;
export const changesUnderway = () => sending > 0;
export async function underway<T>(change: Promise<T>): Promise<T> {
  sending++;
  try {
    return await change;
  } finally {
    sending--;
  }
}

/** A start (Start work, Move to Planning) without an answer gives up after this long, so its button comes back. */
export const START_LIMIT_MS = 30_000;

/** `limit` (instead of a `signal`): gives up after this many ms without an answer. Each request has its own, so a question to the user in between isn't counted. */
export function req<T>(method: string, url: string, body?: unknown, signal?: AbortSignal, limit?: number): Promise<T> {
  const answer = ask<T>(method, url, body, signal, limit);
  return method === "GET" ? answer : underway(answer);
}

async function ask<T>(method: string, url: string, body?: unknown, signal?: AbortSignal, limit?: number): Promise<T> {
  const hasBody = method === "POST" || method === "PATCH" || method === "PUT";
  const late = limit === undefined ? undefined : new AbortController();
  const timer = late && setTimeout(() => late.abort(), limit);
  const giveUp = () => {
    boardDown.suspect();
    return new Error(NO_ANSWER);
  };
  let r: Response;
  try {
    r = await fetch(url, {
      method, signal: late?.signal ?? signal,
      // x-ckanban-source: the daemon records where huddle posts come from.
      headers: hasBody ? { "content-type": "application/json", "x-ckanban-source": "ui" } : undefined,
      body: hasBody ? JSON.stringify(body ?? {}) : undefined,
    });
  } catch (e) {
    // No answer at all: the board may be down (restarting). The page checks and shows its strip if it stays down.
    clearTimeout(timer);
    if (late?.signal.aborted) throw giveUp();
    if (signal?.aborted || !isNoAnswer(e)) throw e;
    boardDown.suspect();
    throw new Error(NO_ANSWER);
  }
  const read: { data: unknown } | null = r.status === 204 ? { data: undefined } : await r.json().then((data) => ({ data }), () => null);
  clearTimeout(timer);
  if (!read && late?.signal.aborted) throw giveUp();
  if (!fromBoard(r.status, !!read)) {
    // Stopped by the page while the answer came in: that says nothing about the board.
    if (!signal?.aborted) boardDown.suspect();
    throw new Error(NO_ANSWER);
  }
  boardDown.answered();
  if (r.status === 204) return undefined as T;
  const data = read ? read.data : {};
  // The daemon asks first (409 + confirm): resend with the user's yes, or stop with nothing started.
  if (r.status === 409 && askConfirm && body && typeof body === "object") {
    const asked = await askAndResend(data, body, askConfirm, (again) => req<T>(method, url, again, signal, limit));
    if (asked) return asked.value;
  }
  if (!r.ok) {
    const said = (data as any).error;
    // Only for a change (a tap): reading also gets "not found" for a missing file. A missing thing has its own words.
    const e = new Error(r.status === 404 && said === "not found" && method !== "GET" ? NOT_YET : said ?? `${r.status} ${r.statusText}`) as Error & { code?: string; status?: number; body?: unknown };
    e.status = r.status;
    // The whole answer, for errors that carry more than a message (a quick chat's AccountBlock offer).
    e.body = data;
    if (typeof (data as any).code === "string") e.code = (data as any).code;
    throw e;
  }
  return data as T;
}

// One live connection per browser, shared across board tabs (see liveEvents.ts). A shared ticket's page has its own.
const live = createLive<BusEvent>({
  makeSource: () => (shareSid() ? shareSource() : new EventSource("/api/events")) as unknown as SourceLike,
  locks: !shareSid() && typeof navigator !== "undefined" && navigator.locks ? (navigator.locks as unknown as LocksLike) : null,
  makeChannel: !shareSid() && typeof BroadcastChannel !== "undefined" ? () => new BroadcastChannel(LIVE_NAME) as unknown as ChannelLike : null,
  page: typeof document !== "undefined" ? pageEvents() : null,
  makeAbort: typeof AbortController !== "undefined" ? () => new AbortController() : null,
  onReturn: () => boardDown.suspect(),
});

/** The page's state for the live connection: on screen or not, frozen by Chrome or put in the back/forward cache. */
function pageEvents(): PageLike {
  return {
    visible: () => document.visibilityState === "visible",
    on(event, fn) {
      if (event === "visible") document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") fn(); });
      else if (event === "hidden") document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") fn(); });
      else if (event === "freeze") { document.addEventListener("freeze", fn); window.addEventListener("pagehide", fn); }
      else { document.addEventListener("resume", fn); window.addEventListener("pageshow", fn); }
    },
  };
}

export function subscribe(fn: (e: BusEvent) => void): () => void {
  return live.subscribe(fn);
}

/** Shows a ticket this tab just changed (a request's answer) at once, without waiting for the live connection. */
export function showTicket(profile: string, ticket: Ticket): void {
  live.emitLocal({ type: "ticket.updated", profile, ticket });
}

/** Called after the live connection comes back (daemon restart, laptop sleep, leader tab closed): refetch state. */
export function onReconnect(fn: () => void): () => void {
  return live.onReconnect(fn);
}

/** Called when the live connection drops (relayed to every tab): the board may be down. */
export function onLost(fn: () => void): () => void {
  return live.onLost(fn);
}

/** Only allow https links from untrusted data (e.g. PR URLs reported by Claude). */
export function safeHref(url: string | null | undefined): string | undefined {
  return url && /^https:\/\//.test(url) ? url : undefined;
}

/**
 * Copies a text that is still on its way (the answer to the tap that asks for it). An iPhone only lets a page copy
 * during the tap, so the clipboard gets the promise at once. False: it couldn't be copied; it throws when the text fails.
 */
export async function copyLater(text: Promise<string>): Promise<boolean> {
  if (typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function") {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]);
      return true;
    } catch { /* not this browser, or the text failed: which one shows below */ }
  }
  return copy(await text);
}

/** Resolves false when nothing could be copied. Over plain http (a phone on the LAN) navigator.clipboard is missing. */
export async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    // Off-screen and read-only: no scroll jump and no phone keyboard popping up.
    ta.readOnly = true;
    ta.style.position = "fixed";
    ta.style.top = "-1000px";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length); // iOS Safari ignores select() alone
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { /* not supported */ }
    ta.remove();
    return ok;
  }
}
