import { useSyncExternalStore } from "react";
import { onReconnect, req, subscribe, type AlertsView, type ByTeammate } from "../../lib/api";

// The helper (src/helper/): its status line, the helper line per Inbox row, settings, "What the helper knows
// about you", and the messages it (or the board) sent the user. One shared copy for every screen, kept fresh by the
// live events helper.updated and messages.updated.

/** GET /api/helper (src/helper/runner.ts HelperStatus). */
export interface HelperStatus {
  on: boolean;
  /** The teammate that watches the alerts, and the AI it runs on now (the model setting only counts on Claude). */
  by?: ByTeammate | null;
  ai?: string | null;
  model: "sonnet" | "haiku";
  night: { start: string; end: string };
  nightOptIn: boolean | null;
  lastCheckAt: string | null;
  lastOkAt: string | null;
  nextWakeAt: string | null;
  failures: number;
  failReason: string | null;
  paused: boolean;
  /** No phone channel works: "I can only reach you on this Mac". */
  onlyMac: boolean;
  /** Show the one-time "Notifications now come grouped" notice. */
  notice: boolean;
  /** "@scout is watching, checked 2:41, nothing waits on you". */
  line: string;
  /** Red: failing or paused. */
  problem: boolean;
  waiting: number;
  /** The helper line per waiting ticket, keyed "<board>/<ticketId>". */
  lines: Record<string, string>;
  /** The message each line is about (same keys), when there is one: the line links to its page. */
  lineMsg?: Record<string, string>;
  /** The helper's paid checks today and what they cost. */
  today?: { checks: number; costUsd: number };
}

import { boardColumnOf } from "../board/columns";
import { takeCardFromHash } from "../chat/sendCards";
import { readFromHash, type Message } from "./helperText";
export type { Message, MessageItem, MessageLevel, MessageSend } from "./helperText";

/**
 * Whether the one-time notice about alerts has something to be about: this board has a ticket that finished or needs the
 * user. Unfinished tickets are always all loaded; Done comes a page at a time, so its unloaded ones count as a number.
 */
export const noticeDue = (tickets: Parameters<typeof boardColumnOf>[0][], doneUnseen: number): boolean =>
  doneUnseen > 0 || tickets.some((t) => t.status === "done" || boardColumnOf(t) === "review");

export interface FeedbackLine {
  id: string;
  text: string;
  at?: string;
}

export const helperApi = {
  status: () => req<HelperStatus>("GET", "/api/helper"),
  settings: (patch: { model?: "sonnet" | "haiku"; night?: { start: string; end: string }; nightOptIn?: boolean }) =>
    req<HelperStatus>("POST", "/api/helper/settings", patch),
  feedback: () => req<{ lines: FeedbackLine[] }>("GET", "/api/helper/feedback"),
  addFeedback: (text: string) => req<{ line: FeedbackLine; lines: FeedbackLine[] }>("POST", "/api/helper/feedback", { text }),
  removeFeedback: (id: string) => req<{ lines: FeedbackLine[] }>("DELETE", `/api/helper/feedback/${encodeURIComponent(id)}`),
  shouldHavePinged: (profile: string, ticketId: string) => req<{ text: string }>("POST", "/api/helper/should-have-pinged", { profile, ticketId }),
  noticeSeen: () => req<HelperStatus>("POST", "/api/helper/notice-seen", {}),
  /** A pretend urgent alert: one now, one reminder a minute later unless Stop reminders stops it. */
  practice: () => req<{ messageId: string }>("POST", "/api/helper/practice", {}),
  /** Urgent alerts still waiting on the user, then the ones handled in the last 7 days (the Alerts page). */
  alerts: () => req<AlertsView>("GET", "/api/messages/alerts"),
  /** Just the bell's number (the server skips building the rows; an older one ignores count=1 and still sends open). */
  alertCount: () => req<Pick<AlertsView, "open">>("GET", "/api/messages/alerts?count=1"),
  /** A message page's up/down: the newer and older message in a tab's order. */
  message: (id: string) => req<Message>("GET", `/api/messages/${encodeURIComponent(id)}`),
  markRead: (id: string) => req<{ message: Message; unread: number }>("POST", `/api/messages/${encodeURIComponent(id)}/read`, {}),
  stop: (id: string, how: "got-it" | "not-urgent", key?: string | null) =>
    req<{ stopped: number; text: string; message: Message; unread: number }>("POST", `/api/messages/${encodeURIComponent(id)}/${how}`, key ? { key } : {}),
};

// ---- the shared copy ----

interface Shared {
  status: HelperStatus | null;
  /** Urgent alerts still waiting on the user (the bell's number): the server's `alerts`, or `unread` before it sent one. */
  unread: number;
  /** Bumped when messages change, so open lists reload. */
  messagesRev: number;
}

let shared: Shared = { status: null, unread: 0, messagesRev: 0 };
const subs = new Set<() => void>();
let started = false;
let loading: Promise<void> | null = null;

function set(patch: Partial<Shared>) {
  shared = { ...shared, ...patch };
  subs.forEach((f) => f());
}

/** Refetch the status and the unread count (one request each at a time). */
export function reloadHelper(): Promise<void> {
  loading ??= Promise.all([
    helperApi.status().then((status) => set({ status }), () => {}),
    helperApi.alertCount().then((r) => set({ unread: r.open }), () => {}),
  ]).then(() => { loading = null; });
  return loading;
}

/** Put a status the server just returned in place (after a settings change). */
export function setHelperStatus(status: HelperStatus) {
  set({ status });
}

/** Fired on window when "?read=" was taken; detail is the ticket's address without it ("#/<board>/<ticketId>"). */
export const READ_TAKEN = "ck:read-taken";

/**
 * The address came from a tap on an urgent alert about one ticket (#/<board>/<ticketId>?read=<id>): marks that
 * message read and drops "?read=…" from the address (same history entry). The ticket view opening stops its reminders
 * and clears the alert; a drawer already showing that ticket hears READ_TAKEN and tells the server again.
 * The bell isn't set from this answer: it races the seen call, and messages.updated brings the settled number.
 */
export function takeReadFromHash() {
  takeCardFromHash();
  const r = readFromHash(location.hash);
  if (!r) return;
  history.replaceState({ ...history.state, ckAlertLink: true }, "", r.hash);
  helperApi.markRead(r.id).catch(() => {});
  window.dispatchEvent(new CustomEvent(READ_TAKEN, { detail: r.hash }));
}

/** The server said how many messages are unread now (mark read, Stop reminders). */
export function setUnread(unread: number) {
  set({ unread });
}

function start() {
  if (started) return;
  started = true;
  void reloadHelper();
  subscribe((e) => {
    if (e.type === "helper.updated") void reloadHelper();
    else if (e.type === "messages.updated") set({ unread: e.alerts ?? e.unread, messagesRev: shared.messagesRev + 1 });
    // messages.updated only comes when the open-alert count changes: a new reminder on an alert that is already open
    // (its "reminded N times") or a fresh alert's text also has to refresh the Alerts page.
    else if (e.type === "helper.message" && (e.level === "urgent" || e.level === "reminder")) set({ messagesRev: shared.messagesRev + 1 });
  });
  onReconnect(() => {
    void reloadHelper();
    set({ messagesRev: shared.messagesRev + 1 });
  });
}

function subscribeShared(fn: () => void) {
  start();
  subs.add(fn);
  return () => subs.delete(fn);
}

/** The helper's status, the unread count and a counter that moves when messages change. */
export function useHelper(): Shared {
  return useSyncExternalStore(subscribeShared, () => shared);
}

export * from "./helperText";

/** After a replaceState or pushState: tell the app's hashchange handler the address moved (they fire no event). */
export function hashMoved(oldURL = location.href): void {
  window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: location.href }));
}
