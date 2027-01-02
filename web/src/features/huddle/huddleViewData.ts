// The running huddle's views beside the chat (HuddlePanel's Chat / Table / Threads / Timeline tabs) and the person
// filter. Plain functions so they can be tested without a page.
//
// All of these work on the messages already loaded in the log (the latest page, plus what "Load earlier" fetched):
// they never fetch the whole history. A long huddle's Threads and Timeline start where the loaded log starts.
import type { HuddleMessage } from "../../lib/api";

export type HuddleView = "chat" | "table" | "threads" | "timeline";
export const HUDDLE_VIEWS: { key: HuddleView; label: string }[] = [
  { key: "chat", label: "Chat" },
  { key: "table", label: "Table" },
  { key: "threads", label: "Threads" },
  { key: "timeline", label: "Timeline" },
];

const viewKey = (huddleId: string) => `ckanban.huddleView.${huddleId}`;
const isView = (v: unknown): v is HuddleView => HUDDLE_VIEWS.some((x) => x.key === v);

/** The tab picked for this huddle in this browser session (Chat when none). */
export function readView(huddleId: string): HuddleView {
  try {
    const v = sessionStorage.getItem(viewKey(huddleId));
    return isView(v) ? v : "chat";
  } catch {
    return "chat";
  }
}

export function saveView(huddleId: string, v: HuddleView): void {
  try {
    sessionStorage.setItem(viewKey(huddleId), v);
  } catch { /* private mode: the tab just isn't remembered */ }
}

/** Who a message is to: its tags, lower case, without the writer. */
const tagsOf = (m: HuddleMessage) => (m.mentions ?? []).map((x) => x.toLowerCase()).filter((x) => x !== m.from.toLowerCase());

/** Written words, not system lines or hand-in cards. */
const said = (m: HuddleMessage) => m.kind === "message" || m.kind === "finding";

/**
 * The person filter: does this message belong to @handle (they wrote it or it tags them)? System lines count when
 * they name them. A message to @all alone does not count: the filter is for what is said to that person.
 */
export function showsPerson(m: HuddleMessage, handle: string): boolean {
  const h = handle.toLowerCase();
  if (m.from.toLowerCase() === h) return true;
  if ((m.mentions ?? []).some((x) => x.toLowerCase() === h)) return true;
  return new RegExp(`(^|[^a-z0-9_-])@${h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9_-])`, "i").test(m.text);
}

export type Thread = { key: string; label: string; messages: HuddleMessage[] };

export const KICK_OFF = "Kick-off";
export const NO_TAG = "No one tagged";

/**
 * Threads: the loaded messages grouped by conversation pair (who tags whom, the pair in either direction); a message
 * to @all goes under "Kick-off", one with no tag under "No one tagged". A message tagging several people goes under its
 * first tag. Threads keep the order they started in; each keeps its messages in log order.
 */
export function threadsOf(messages: HuddleMessage[]): Thread[] {
  const out = new Map<string, Thread>();
  for (const m of messages) {
    if (!said(m)) continue;
    const tags = tagsOf(m);
    let key: string;
    let label: string;
    if (tags.includes("all")) key = label = KICK_OFF;
    else if (!tags.length) key = label = NO_TAG;
    else {
      const pair = [m.from.toLowerCase(), tags[0]].sort();
      key = pair.join("|");
      label = pair.map((x) => `@${x}`).join(" ↔ ");
    }
    const t = out.get(key) ?? { key, label, messages: [] };
    t.messages.push(m);
    out.set(key, t);
  }
  return [...out.values()];
}

export type Dot = { m: HuddleMessage; at: number };
export type Lane = { handle: string; wrote: Dot[]; tagged: Dot[] };
export type Timeline = { start: number; end: number; lanes: Lane[] };

/**
 * Timeline: one lane per person (in the order given), a dot for each loaded message they wrote and a small one for
 * each that tagged them, placed by time between the first and last loaded message (0 to 100). Same-time messages
 * (one second apart or a single message) sit in the middle.
 */
export function timelineOf(messages: HuddleMessage[], handles: string[]): Timeline {
  const list = messages.filter(said);
  const times = list.map((m) => Date.parse(m.ts)).filter((t) => !Number.isNaN(t));
  const start = times.length ? Math.min(...times) : 0;
  const end = times.length ? Math.max(...times) : 0;
  const span = end - start;
  const at = (m: HuddleMessage) => (span < 1000 ? 50 : ((Date.parse(m.ts) - start) / span) * 100);
  const lanes = handles.map((handle) => {
    const h = handle.toLowerCase();
    return {
      handle,
      wrote: list.filter((m) => m.from.toLowerCase() === h).map((m) => ({ m, at: at(m) })),
      tagged: list.filter((m) => m.from.toLowerCase() !== h && tagsOf(m).includes(h)).map((m) => ({ m, at: at(m) })),
    };
  });
  return { start, end, lanes };
}

/** One line of a message for a list or a label: markdown and line breaks flattened, cut at `max` characters. */
export function oneLine(text: string, max = 140): string {
  const s = text.replace(/```[\s\S]*?```/g, " ").replace(/[*_`#>]+/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

export type DotGroup = { at: number; dots: Dot[] };

/**
 * Dots closer than `minGap` (in % of the track) fold into one, so each tap target keeps its full size and none
 * covers another. A group sits at its first dot and opens its first message.
 */
export function groupDots(dots: Dot[], minGap: number): DotGroup[] {
  const out: DotGroup[] = [];
  for (const d of [...dots].sort((a, b) => a.at - b.at)) {
    const last = out.at(-1);
    if (last && d.at - last.at < minGap) last.dots.push(d);
    else out.push({ at: d.at, dots: [d] });
  }
  return out;
}

export function readPosition(el: { hidden: boolean; scrollTop: number; scrollHeight: number; clientHeight: number }, observedHeight = el.clientHeight) {
  // Scroll events can arrive after hiding the log or before ResizeObserver restores its position.
  if (el.hidden || !el.clientHeight || el.clientHeight !== observedHeight) return null;
  return { top: el.scrollTop, stick: el.scrollHeight - el.scrollTop - el.clientHeight < 60 };
}
