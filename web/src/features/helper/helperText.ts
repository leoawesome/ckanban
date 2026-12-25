// Words and routes for the helper screens (no browser APIs here, so tests can load it).
import type { AlertCard, AlertHow, AutomationInfo, ByTeammate, SignInInfo } from "../../lib/api/types/helper";
import { aboutPct } from "../../lib/plan";
import { machine } from "../../lib/host";

export type MessageLevel = "urgent" | "reminder" | "summary" | "routine" | "pause" | "fallback" | "digest" | "hello" | "direct" | "message" | "test";

export interface MessageItem {
  key?: string | null;
  board: string;
  boardName: string;
  ticketId: string;
  title: string;
  question: string;
}

/** One row of a summary's page (src/helper/messages.ts SummaryRow). */
export interface SummaryRow {
  key?: string | null;
  board: string;
  boardName: string;
  ticketId: string;
  title: string;
  label: string;
  since?: string;
  /** Runs of one repeating schedule merged into this row. */
  count?: number;
}

/** A summary's rows; older summaries have none (their page shows the text). */
export interface SummaryView {
  new: SummaryRow[];
  still: SummaryRow[];
  stillCount: number;
  oldestAt: string | null;
  /** Waits older than the stale cut-off, counted only (missing on older summaries). */
  olderCount?: number;
  checkins: SummaryRow[];
  olderCheckins: number;
  notes: string[];
  grouped: boolean;
}

export interface MessageSend {
  channel: string;
  at: string;
  ok: boolean;
  devices?: number;
  error?: string | null;
}

/** One message the board sent (src/helper/messages.ts StoredMessage). */
export interface Message {
  id: string;
  at: string;
  level: MessageLevel;
  oneLine: string;
  text: string;
  why: string | null;
  items: MessageItem[];
  sends: MessageSend[];
  readAt: string | null;
  /** The teammate that sent it (left out on messages from before teammates). */
  by?: ByTeammate;
  /** A sign-in alert: the task waits for the user to sign in to this site in this board browser (items holds the task). */
  signIn?: SignInInfo | null;
  /** The automation it is about. */
  automation?: AutomationInfo | null;
  /** An alert about no ticket that is over by itself (signed in again, the automation makes tickets again). */
  endedAt?: string;
  /** Stop reminders ("got-it") or Not urgent was tapped on this alert. */
  tapped?: { how: "got-it" | "not-urgent"; at: string } | null;
  held?: boolean;
  summary?: SummaryView;
  /** A pretend urgent alert (or its reminder) the user asked for. */
  practice?: boolean;
  /** Carries the night question while the user hasn't chosen. */
  nightAsk?: boolean;
  /** The morning message's first line: "Held overnight: <title>, marked urgent 22:35". */
  heldOvernight?: string;
  /** Where each ticket stands now, keyed by itemStateKey (one message's GET; lists leave it out). */
  itemState?: Record<string, ItemState>;
}

/** src/helper/core.ts ItemState: still open, answered (seen, no longer waiting) or the ticket was removed. */
export interface ItemState {
  state: "open" | "answered" | "removed";
  at?: string | null;
  how?: "answered" | "seen" | "done";
  /** When the user opened the ticket (a "seen" wait); older servers put it in `at` only. */
  openedAt?: string | null;
}

/** The itemState key of a message item or summary row: its wait's key, else "<board>/<ticketId>". */
export const itemStateKey = (i: { key?: string | null; board: string; ticketId: string }) => i.key || `${i.board}/${i.ticketId}`;

/** What an old message's ticket shows instead of its helper line: "Answered 14:02", "Ticket removed"; null while open. */
export function itemStateLabel(st: ItemState | undefined, time: (iso: string) => string = clock): string | null {
  if (!st || st.state === "open") return null;
  if (st.state === "removed") return "Ticket removed";
  const at = st.at ? ` ${time(st.at)}` : "";
  return st.how === "seen" ? `Seen${at}` : st.how === "done" ? `No longer waiting${at}` : `Answered${at}`;
}

/** The alert's buttons show while some ticket of the alert is still open (or the page doesn't know: no states, no tickets). */
export function anyItemOpen(m: Pick<Message, "items" | "itemState" | "endedAt">): boolean {
  if (m.endedAt) return false;
  if (!m.itemState || !m.items.length) return true;
  return m.items.some((i) => (m.itemState![itemStateKey(i)]?.state ?? "open") === "open");
}

/**
 * An alert whose every ticket is settled and at least one by the user opening it: "You opened the ticket at 11:52. No
 * more reminders." (the latest open). null while a ticket is still open, or none was settled by opening.
 */
export function openedLine(m: Pick<Message, "items" | "itemState">, time: (iso: string) => string = clock): string | null {
  if (!m.itemState || !m.items.length || anyItemOpen(m)) return null;
  const seen = m.items.map((i) => m.itemState![itemStateKey(i)]).filter((st) => st?.state === "answered" && st.how === "seen");
  if (!seen.length) return null;
  const at = seen.map((st) => st!.openedAt ?? st!.at ?? "").sort().at(-1);
  // Two waits of one ticket (a review and a question) are still "the ticket".
  const what = new Set(m.items.map((i) => `${i.board}/${i.ticketId}`)).size === 1 ? "the ticket" : "the tickets";
  return `You opened ${what}${at ? ` at ${time(at)}` : ""}. No more reminders.`;
}

/** An alert about no ticket that ended by itself: "No longer waiting since 11:52." */
export const endedLine = (m: Pick<Message, "endedAt">, time: (iso: string) => string = clock): string | null =>
  m.endedAt ? `No longer waiting since ${time(m.endedAt)}.` : null;

/**
 * A reminder's text once the user opened the ticket, read as history: "Reminder 1 of 2, not opened yet." becomes
 * "Reminder 1 of 2, sent before you opened it.", and the "Next reminder on …" / "This is the last reminder." line goes.
 */
export function asOpenedHistory(text: string): string {
  return text
    .replace(/^Reminder (\d+) of (\d+), not opened yet\./, "Reminder $1 of $2, sent before you opened it.")
    .replace(/\n*(?:Next reminder on [^\n]*|This is the last reminder\.)\s*$/, "")
    .trim();
}

/** What the server closes an alert's text with: when it reminds again, how often it did, "Right call? …" (helper/text.rs). */
const PLAN_LINE = /^(?:Next: I'll remind you|No reminders planned|Next reminder on |This is the last reminder\.|Right call\?)/;
const COUNT_LINE = /^Reminder \d+ of \d+, /;

/**
 * An alert's text without what its page shows anyway: the title, the reason and the tickets, each only where it stands
 * word for word as a part of its own. `next` is what is said about reminders, in one line (once the alert is `settled`
 * only which reminder it was); `rest` is any other part.
 */
export function alertExtra(m: Pick<Message, "oneLine" | "why" | "items">, text: string, settled: boolean): { next: string; rest: string } {
  let left = `\n\n${text}\n\n`;
  const shown = (part: string) => {
    const words = withoutLinks(part);
    // A function: "$" in a title is no pattern.
    if (words) left = left.replace(`\n\n${words}\n\n`, () => "\n\n");
  };
  shown(m.oneLine);
  shown(m.oneLine.replace(/^Reminder: /, ""));
  if (m.why) shown(`Why: ${m.why}`);
  for (const i of m.items) {
    const full = `${i.title} (${i.boardName})`;
    for (const part of [`${full}\n${i.question}`, `${i.title}\n${i.question}`, full, i.title, i.question]) shown(part);
  }
  const parts = left.split("\n\n").map((p) => p.trim()).filter(Boolean);
  const about = (p: string) => PLAN_LINE.test(p) || COUNT_LINE.test(p);
  return {
    next: parts.filter((p) => about(p) && !(settled && PLAN_LINE.test(p))).join(" "),
    rest: parts.filter((p) => !about(p)).join("\n\n"),
  };
}

// ---- words ----

/** Messages pages: #/~messages and #/~messages/<id> ("~" can't start a board slug). */
export const MESSAGES_HASH = "#/~messages";
export const messageHash = (id: string) => `${MESSAGES_HASH}/${encodeURIComponent(id)}`;

/**
 * A tap on an urgent alert about one ticket opens #/<board>/<ticketId>?read=<messageId>: the message to mark read and
 * the address without "?read=…". null when the hash has none.
 */
export function readFromHash(hash: string): { id: string; hash: string } | null {
  const m = /^(#\/[^?]*)\?(?:.*&)?read=([^&]+)/.exec(hash);
  if (!m) return null;
  let id = m[2];
  try {
    id = decodeURIComponent(id);
  } catch {}
  return id ? { id, hash: m[1] } : null;
}

/** The message route in a hash: null when it isn't one; id null for the history. */
export function messagesRoute(hash: string): { id: string | null } | null {
  const m = /^#\/~messages(?:\/([^/?#]+))?\/?$/.exec(hash);
  if (!m) return null;
  let id: string | null = null;
  try {
    id = m[1] ? decodeURIComponent(m[1]) : null;
  } catch {
    id = m[1] ?? null;
  }
  return { id };
}

/** The badge word for each kind of message. */
export function levelLabel(level: MessageLevel, held?: boolean, practice?: boolean): string {
  if (held) return "Kept quiet";
  if (practice) return "Practice";
  switch (level) {
    case "urgent": return "Urgent";
    case "reminder": return "Reminder";
    case "summary": return "Summary";
    case "digest": return "Summary";
    case "fallback": return "Missed";
    case "pause": return "Alerts not watched";
    case "hello": return "Hello";
    case "test": return "Test";
    case "message": return "Message";
    default: return "Update";
  }
}

/** Badge colour: urgent red, summaries blue, hello green, held and pause amber, the rest grey. */
export function levelTone(level: MessageLevel, held?: boolean, practice?: boolean): "urgent" | "sum" | "ok" | "warn" | "plain" {
  if (held) return "warn";
  if (practice) return "urgent";
  if (level === "urgent" || level === "reminder") return "urgent";
  if (level === "summary" || level === "digest") return "sum";
  if (level === "hello" || level === "test") return "ok";
  if (level === "pause" || level === "fallback") return "warn";
  return "plain";
}

const CHANNEL_WORDS: Record<string, string> = { push: "Phone", webhook: "ntfy" };
export const channelWord = (name: string) => (name === "mac" ? `This ${machine()}` : CHANNEL_WORDS[name] ?? name);

/** "2:10" in the Mac's clock, "Yesterday 4:00 pm"-style days are made by dayLabel. */
export function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** "Today", "Yesterday" or "Mon 3 Nov". */
export function dayLabel(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  const start = (t: Date) => new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
  const days = Math.round((start(new Date(now)) - start(d)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
}

/** "Stop reminders" or "Not urgent": the button the user tapped ("got-it" is Stop reminders, once called Got it). */
export const tapWord = (how: "got-it" | "not-urgent") => (how === "got-it" ? "Stop reminders" : "Not urgent");

/** Stop reminders' hint in a ⋯ menu, where it goes on an alert that has a real action. */
export const STOP_HINT = "Seen it, I'll do it later";

/** A sign-in alert's item key: the server's "<board>/<ticketId>|signin:<browserId>", or "…|signin" before 15 Dec. */
const SIGN_IN_KEY = /\|signin(:[^|]*)?$/;

/** Whether an alert card is a sign-in alert: it carries signIn, or (older card rows) its key says so. */
export const isSignInCard = (c: Pick<AlertCard, "key" | "signIn" | "board" | "ticketId">) =>
  !!c.board && !!c.ticketId && (!!c.signIn || SIGN_IN_KEY.test(c.key ?? ""));

/**
 * What the user did with a message, oldest first: "You opened it" (left out when it was only read by the tap itself)
 * and "You tapped Stop reminders" / "You tapped Not urgent".
 */
export function userTrail(m: Pick<Message, "readAt" | "tapped">): { at: string; text: string }[] {
  const out: { at: string; text: string }[] = [];
  if (m.readAt && !(m.tapped && m.readAt >= m.tapped.at)) out.push({ at: m.readAt, text: "You opened it" });
  if (m.tapped) out.push({ at: m.tapped.at, text: `You tapped ${tapWord(m.tapped.how)}` });
  return out;
}

/**
 * A held item's helper line ("In the 4 pm summary: ..."; older daemons: "Held for the ..."): it was kept for a later
 * summary, so "Should have pinged me" fits. A told item's "In the 4 pm summary" has no colon and doesn't match.
 */
export const isHeldLine = (line: string | undefined) => !!line && (line.startsWith("Held for") || /^In the \S+ summary: /.test(line));

/**
 * The helper line as an Inbox row says it: "Told your phone 0:56, next reminder 1:26" without its "Urgent: ", and
 * nothing for a held line that only repeats what the row already says ("In the 7:00 summary: Ready for review").
 */
export function rowLine(line: string | undefined, says: (string | undefined)[]): string | undefined {
  if (!line) return undefined;
  const urgent = /^Urgent: (.)/.exec(line);
  if (urgent) return urgent[1].toUpperCase() + line.slice(urgent[0].length);
  const held = /^(?:In the \S+ summary|Held for [^:]+): (.+)$/.exec(line)?.[1].replace(/…$/, "").trim();
  return held && says.some((s) => s?.startsWith(held)) ? undefined : line;
}

/** A board link on a line of its own ("  https://mac.ts.net/#/kanban/t_1"): left out on the page, where Open buttons do that. */
const LINK_LINE = /^\s*https?:\/\/\S*#\/\S*\s*$/;

/** A message's stored text without the board links it carried for phones (older messages keep one per ticket). */
export function withoutLinks(text: string): string {
  return text.split("\n").filter((l) => !LINK_LINE.test(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Rows under board headings, in first-seen order. */
export function rowsByBoard<T extends { board: string; boardName: string }>(rows: T[]): { board: string; boardName: string; rows: T[] }[] {
  const out: { board: string; boardName: string; rows: T[] }[] = [];
  for (const r of rows) {
    const g = out.find((x) => x.board === r.board);
    if (g) g.rows.push(r);
    else out.push({ board: r.board, boardName: r.boardName, rows: [r] });
  }
  return out;
}

/** "27 more still wait on you, oldest from 12 Oct." (as the summary's text says it). */
export function stillWaitingLine(v: Pick<SummaryView, "stillCount" | "oldestAt" | "new">): string {
  const n = v.stillCount;
  const d = v.oldestAt ? new Date(v.oldestAt) : null;
  const day = d ? `${d.getDate()} ${d.toLocaleString("en-GB", { month: "short" })}` : null;
  return `${n}${v.new.length ? " more" : ""} still ${n === 1 ? "waits" : "wait"} on you${day ? `, oldest from ${day}` : ""}.`;
}

/** The night question, as the board asks it (src/helper/settings.ts nightQuestion). */
export function nightQuestion(night: { start: string; end: string }): string {
  return `Should urgent alerts wake you at night (${night.start}-${night.end})? I'd only do it when harm keeps growing, like customers billed twice.`;
}

/** The message page asks the night question: the user hasn't chosen, and the message carries it (or is a tapped practice alert). */
export function asksNight(m: Pick<Message, "nightAsk" | "heldOvernight" | "practice" | "tapped">, nightOptIn: boolean | null | undefined): boolean {
  return nightOptIn === null && (!!m.nightAsk || !!m.heldOvernight || (!!m.practice && !!m.tapped));
}

/**
 * The helper card's line: "Today: 12 checks, about 0.3% of a 5-hour window", "Today: no checks yet" (`rate`: % of the
 * window per dollar; null: the count alone).
 */
export function spendLine(today: { checks: number; costUsd: number } | undefined, rate: number | null = null): string | null {
  if (!today) return null;
  if (!today.checks) return "Today: no checks yet";
  const about = today.costUsd > 0 ? aboutPct(today.costUsd, rate) : null;
  return `Today: ${today.checks} check${today.checks === 1 ? "" : "s"}${about ? `, ${about} of a 5-hour window` : ""}`;
}

// ---- the Alerts page ----

/** "46 min", "3 h", "3 h 20 min", "2 days": how long an alert has waited. */
export function waitedFor(sinceIso: string, now = Date.now()): string {
  const min = Math.max(0, Math.floor((now - Date.parse(sinceIso)) / 60_000));
  if (min < 60) return `${Math.max(1, min)} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 && h < 6 ? `${h} h ${min % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return d === 1 ? "1 day" : `${d} days`;
}

/** A waiting card's line under the text: "fattinterior · waiting 46 min · reminded 2 times" (parts, so the wait can be red). */
export function alertMeta(c: Pick<AlertCard, "boardName" | "tickets" | "reminders" | "practice" | "automation">): { where: string | null; reminded: string | null } {
  const where = c.practice ? null : c.boardName ?? c.automation?.boardName ?? (c.tickets > 1 ? `${c.tickets} tickets` : null);
  const reminded = c.reminders > 0 ? `reminded ${c.reminders === 1 ? "once" : `${c.reminders} times`}` : null;
  return { where, reminded };
}

/** How a handled alert was settled, as its row says it. */
export function handledWord(how: AlertHow, practice?: boolean): string {
  switch (how) {
    case "got-it": return "You tapped Stop reminders";
    case "not-urgent": return "You marked it not urgent";
    case "opened": return "You opened the ticket";
    case "removed": return "Ticket removed";
    // A ticketless alert (like "Browser logged out") or a practice alert that timed out.
    case "expired": return practice ? "Practice ended" : "Ended after a day";
    // The ticket stopped waiting by itself (a sign-in pause ended, a question was answered): as Details says.
    default: return practice ? "Practice ended" : "No longer waiting";
  }
}

/** "10:42" today, "Fri 15:31" earlier in the week (handled rows are at most 7 days old). */
export function whenLine(iso: string, now = Date.now()): string {
  const day = dayLabel(iso, now);
  if (day === "Today") return clock(iso);
  const d = new Date(iso);
  return `${day === "Yesterday" ? "Yesterday" : d.toLocaleDateString([], { weekday: "short" })} ${clock(iso)}`;
}

/**
 * Where an alert's tap goes: its ticket when it is about one that still exists (a waiting card adds ?read=<id>, like a
 * push tap, so the message is marked read), else its full message page (Details).
 */
export function alertTarget(a: Pick<AlertCard, "id" | "board" | "ticketId">, ticketHash: (board: string, ticketId: string) => string, o: { read?: boolean; removed?: boolean } = {}): string {
  if (!a.board || !a.ticketId || o.removed) return messageHash(a.id);
  return `${ticketHash(a.board, a.ticketId)}${o.read ? `?read=${encodeURIComponent(a.id)}` : ""}`;
}
