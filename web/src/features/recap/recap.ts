// "Since you left": when this device was away, and the texts of the window. No React, so tests can import it.
import type { Store } from "../../lib/drafts";
import type { RecapAnswer, RecapGroup, RecapRow } from "../../lib/api/types/recap";
import { answers } from "../board/inboxOrder";

/** When this device last had the board on screen (ms since 1970), kept while the page is visible. */
export const SEEN_KEY = "ckanban.recap.seenAt";
/** "0" when the user turned the window off in Notifications (on by default). Per device. */
export const ON_KEY = "ckanban.recap.on";
/** Away longer than this (hidden or closed) shows the window on return. */
export const AWAY_MS = 60 * 60_000;
/** While visible, the seen time is written this often, so a closed tab still left a recent one. */
export const SEEN_EVERY_MS = 60_000;
/** Rows the window shows; the rest are "and N more". */
export const RECAP_ROWS = 30;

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

/**
 * The page is on screen now (opened, or shown again). Back within AWAY_MS, on a first visit (no seen time yet) or with
 * the window turned off: the seen time becomes now and there is nothing to show. After more than AWAY_MS away it asks
 * `ask` what changed since the last seen time, and only after a good answer (an empty one counts) does the seen time
 * become now, so one return shows the window once. If the request fails (offline just after waking, the board
 * restarting) the seen time stays and the next check asks again. Another visible tab on this device keeps it fresh too.
 */
export async function checkRecap(
  store: Store | null, now: number, ask: (sinceIso: string) => Promise<RecapAnswer>,
): Promise<{ answer: RecapAnswer; awayMs: number } | null> {
  const last = lastSeen(store);
  if (last === null || now - last <= AWAY_MS || !recapOn(store)) {
    markSeen(store, now);
    return null;
  }
  const answer = await ask(new Date(last).toISOString());
  // Another tab may have saved a later time meanwhile: never move it back.
  markSeen(store, Math.max(now, lastSeen(store) ?? 0));
  return answer.total > 0 ? { answer, awayMs: now - last } : null;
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
  { group: "finished", label: "Finished" },
  { group: "working", label: "Still working" },
];

/** The rows of each group, in the window's order; empty groups left out. */
export function groupRows(rows: RecapRow[]): { group: RecapGroup; label: string; rows: RecapRow[] }[] {
  return GROUPS.map((g) => ({ ...g, rows: rows.filter((r) => r.group === g.group) })).filter((g) => g.rows.length > 0);
}

/** The button on a Needs you row: Review for work to check, Answer for a question, else Open. */
export function needsAction(r: RecapRow): "Answer" | "Review" | "Open" {
  if (!r.attention) return "Open";
  if (r.attention.kind === "review") return "Review";
  return answers({ attention: r.attention }) ? "Answer" : "Open";
}

/** Rows left out of the window ("and N more"). */
export const moreCount = (a: Pick<RecapAnswer, "total" | "tickets">) => Math.max(0, a.total - a.tickets.length);

/** Board tags are shown only when the rows come from more than one board. */
export const manyBoards = (rows: RecapRow[]) => new Set(rows.map((r) => r.profile)).size > 1;
