// "Since you left": when this device was away, and the texts of the window. No React, so tests can import it.
import type { Store } from "../../lib/drafts";
import type { RecapAnswer, RecapGroup, RecapRow } from "../../lib/api/types/recap";
import { attentionGoal, CHECK } from "../board/attentionGoal";
import { answers } from "../board/inboxOrder";

/** When this device last had the board on screen (ms since 1970), kept while the page is visible. */
export const SEEN_KEY = "ckanban.recap.seenAt";
/** "0" when the user turned the window off in Notifications (on by default). Per device. */
export const ON_KEY = "ckanban.recap.on";
/** Away longer than this (hidden or closed) shows the window on return. */
export const AWAY_MS = 60 * 60_000;
/** While visible, the seen time is written this often, so a closed tab still left a recent one. */
export const SEEN_EVERY_MS = 60_000;
/** After a request that got no answer: tried again after so long, so many times, then only by the minute check. */
export const RETRY_MS = 3000;
export const RETRIES = 5;
/** Typed words or a key pressed this recently hold the window; on the board the page looks again this often. */
export const TYPED_MS = 5000;
export const LOOK_MS = 1000;
/** Finished rows the window can show; the rest are "and N more in Done". */
export const RECAP_ROWS = 30;
/** Finished rows shown before "Show more". */
export const FINISHED_FIRST = 5;

export function recapOn(store: Store | null): boolean {
  try {
    return store?.getItem(ON_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setRecapOn(store: Store | null, on: boolean) {
  try {
    if (on) store?.removeItem(ON_KEY);
    else store?.setItem(ON_KEY, "0");
  } catch {}
}

export function lastSeen(store: Store | null): number | null {
  try {
    const n = Number(store?.getItem(SEEN_KEY));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function markSeen(store: Store | null, now = Date.now()) {
  try {
    store?.setItem(SEEN_KEY, String(now));
  } catch {}
}

/** Away for more than AWAY_MS when last seen at `last`: a window is owed. */
const owed = (last: number | null, now: number) => last !== null && now - last > AWAY_MS;

/** The page is hidden or closed: the seen time becomes now, except while a window is still owed (its list is out or failed, or it waits for an alert's ticket). */
export function markLeft(store: Store | null, now = Date.now()) {
  if (!owed(lastSeen(store), now)) markSeen(store, now);
}

/** Tickets that only kept working are no news. */
export const isNews = (a: Pick<RecapAnswer, "counts">) => a.counts.needs > 0 || a.counts.finished > 0;

/** The open ticket has news itself: it is in the list under Needs you or Finished, or is the task a main ticket's row is about. */
export const hasNews = (a: Pick<RecapAnswer, "tickets">, open: { board: string; id: string } | null) =>
  !!open && a.tickets.some((r) => r.group !== "working" && r.profile === open.board && (r.id === open.id || r.via?.id === open.id));

/**
 * The page is on screen now (opened, or shown again). Back within AWAY_MS, on a first visit (no seen time yet) or with
 * the window turned off: the seen time becomes now and there is nothing to show. After more than AWAY_MS away it asks
 * `ask` what changed since the last seen time, and only after a good answer (one without news counts) does the seen time
 * become now, so one return shows the window once. If the request fails (offline just after waking, the board
 * restarting) the seen time stays and the next check asks again. Another visible tab on this device keeps it fresh too.
 * While `held` says so (asked before the request, and again with its answer: a tapped alert's page is on screen, the
 * user is typing, the open ticket has the news) the seen time stays too: "held", check again later.
 */
export async function checkRecap(
  store: Store | null, now: number, ask: (sinceIso: string) => Promise<RecapAnswer>, held: (answer?: RecapAnswer) => boolean = () => false,
): Promise<{ answer: RecapAnswer; since: number; awayMs: number } | "held" | null> {
  const last = lastSeen(store);
  if (last === null || !owed(last, now) || !recapOn(store)) {
    markSeen(store, now);
    return null;
  }
  if (held()) return "held";
  const answer = await ask(new Date(last).toISOString());
  if (held(answer)) return "held";
  // Another tab may have saved a later time meanwhile: never move it back.
  markSeen(store, Math.max(now, lastSeen(store) ?? 0));
  return isNews(answer) ? { answer, since: last, awayMs: now - last } : null;
}

/** "3 h 12 min", "1 h", "2 d 4 h": how long you were away (at least an hour). */
export function awayFor(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  const h = Math.floor(m / 60);
  if (h >= 24) {
    const d = Math.floor(h / 24);
    return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
  }
  if (h >= 1) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  return `${m} min`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The line under the title: "3 h 12 min ago · 7 tickets moved on 3 boards". */
export function recapSubtitle(a: Pick<RecapAnswer, "total" | "boards">, awayMs: number): string {
  const where = a.boards > 1 ? ` on ${a.boards} boards` : "";
  return `${awayFor(awayMs)} ago · ${plural(a.total, "ticket")} moved${where}`;
}

export const GROUPS: { group: RecapGroup; label: string }[] = [
  { group: "needs", label: "Needs you" },
  { group: "working", label: "Still working" },
  { group: "finished", label: "Finished" },
];

/** The rows of each group, in the window's order; empty groups left out. */
export function groupRows(rows: RecapRow[]): { group: RecapGroup; label: string; rows: RecapRow[] }[] {
  return GROUPS.map((g) => ({ ...g, rows: rows.filter((r) => r.group === g.group) })).filter((g) => g.rows.length > 0);
}

/** The button on a Needs you row: Review for work to check, Check for a message to send, Answer for a question, else Open. */
export function needsAction(r: RecapRow): "Answer" | "Review" | "Check" | "Open" {
  if (!r.attention) return "Open";
  if (r.attention.kind === "review") return "Review";
  if (attentionGoal(r.attention)?.button === CHECK) return CHECK;
  return answers({ attention: r.attention }) ? "Answer" : "Open";
}

/** Finished tickets the server left out ("and N more in Done"). */
export const moreCount = (a: Pick<RecapAnswer, "counts" | "tickets">) =>
  Math.max(0, a.counts.finished - a.tickets.filter((r) => r.group === "finished").length);

export const rowKey = (r: RecapRow) => `${r.profile}/${r.id}`;

/**
 * Where to return to after `opened`: its row, while it is still in its group (an answered ticket has left Needs you),
 * else the nearest row after it in `before` (the rows as they were) that is still there, else the nearest one above.
 */
export function returnRow(before: RecapRow[], opened: RecapRow, now: RecapRow[]): RecapRow | null {
  const at = before.findIndex((r) => rowKey(r) === rowKey(opened));
  for (const r of [opened, ...before.slice(at + 1), ...before.slice(0, Math.max(at, 0)).reverse()]) {
    const same = now.find((n) => rowKey(n) === rowKey(r) && n.group === r.group);
    if (same) return same;
  }
  return now[0] ?? null;
}

/** Board tags are shown only when the rows come from more than one board. */
export const manyBoards = (rows: RecapRow[]) => new Set(rows.map((r) => r.profile)).size > 1;
