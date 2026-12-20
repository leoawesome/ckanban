export type Status = "backlog" | "planning" | "ready" | "in_progress" | "review" | "done";

/** The ticket fields that place a card on the board (kept apart from api.ts so tests can load this file). */
interface Placed {
  id: string; status: Status; order: number; pinnedAt?: string | null; slotWait?: { at: string } | null; running?: boolean; main?: boolean; familyWorking?: number; stepsRunning?: number;
  /** Why it waits on the user (server-computed, api.ts Attention): its card shows in Need me. */
  attention?: { kind: string; since: string } | null;
}

/** Kinds that stop the AI until the user acts: they lead Need me (inboxOrder.ts WAITING_KINDS, kept in step). */
const BLOCKING = new Set(["questions", "blocked", "proposal", "failed", "stalled", "limit", "huddle"]);

/**
 * Need me (status `review`'s column) is a view, not a status: every Review card, and every card that waits on the
 * user whatever its status (Planning asking questions, a stopped, failed, blocked, stalled or limit run). Done cards never show there,
 * and a card whose own run is working stays where it works.
 */
export const needsMe = (t: Placed): boolean => t.status === "review" || (!!t.attention && t.status !== "done" && !t.running);

/** Whether this card in Need me blocks the AI (it leads the column) rather than waits to be checked. */
export const blocksAi = (t: Placed): boolean => !!t.attention && BLOCKING.has(t.attention.kind);

/**
 * A main ticket shows In progress while any ticket of its family works (its steps and tickets the user added) and it
 * sits in Review or Planning. Parked in Done or Backlog it moves only while one of its own steps runs (a step it started
 * after a new message); a ticket the user added running doesn't undo the user's park.
 */
export const familyBusy = (t: Placed): boolean => !!t.main && (
  (!!t.familyWorking && (t.status === "review" || t.status === "planning"))
  || (!!t.stepsRunning && (t.status === "done" || t.status === "backlog")));

/** claude: dropping a card here makes Claude start (or it is running). */
export const COLUMNS: { id: Status; label: string; hint: string; claude: boolean }[] = [
  { id: "backlog", label: "Backlog", hint: "Park ideas. Nothing runs.", claude: false },
  { id: "planning", label: "Planning", hint: "Your teammate interviews you and shapes the ticket", claude: true },
  { id: "ready", label: "Queued", hint: "Your teammate starts the work on its own right away", claude: true },
  { id: "in_progress", label: "In Progress", hint: "Your teammate is working, or queued until the folder is free", claude: true },
  { id: "review", label: "Need me", hint: "Your turn: answer, check or unblock", claude: false },
  { id: "done", label: "Done", hint: "Finished", claude: false },
];

/** A column's hint naming who starts ("@rex interviews you and shapes the ticket") where it says "your teammate". */
export const columnHint = (hint: string, ai: string): string => hint.replace(/^Your teammate\b/, ai).replace(/\byour teammate\b/g, ai);

/** Columns the board shows: queued (`ready`) tickets sit in In Progress, under the running ones. */
export const BOARD_COLUMNS = COLUMNS.filter((c) => c.id !== "ready");

/** A chat reply waiting for the folder (another ticket edits it in place): the board shows it in the queue, ahead of Ready tickets. */
export function waitsForSlot(t: Placed): boolean {
  return t.status === "in_progress" && !!t.slotWait && !t.running;
}

/** Tickets per column (in `COLUMNS` order), each column sorted the way the board shows it. */
export function groupByColumn<T extends Placed>(tickets: T[]): Map<Status, T[]> {
  const m = new Map<Status, T[]>(COLUMNS.map((c) => [c.id, []]));
  // Replies waiting for a slot sit in the queue, first in line (oldest first), like the server starts them.
  for (const t of tickets) m.get(placeOf(t))?.push(t);
  for (const [id, list] of m) list.sort(id === "review" ? byNeed : byPlace);
  return m;
}

const sameItems = <T>(a: T[], b: T[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * groupByColumn, keeping the previous array of every column whose cards didn't change (same ticket objects in the same
 * order), so a live update to one card leaves the other columns' lists, and their drag and drop lists, as they were.
 */
export function regroupByColumn<T extends Placed>(tickets: T[], prev: Map<Status, T[]> | null): Map<Status, T[]> {
  const next = groupByColumn(tickets);
  if (prev) {
    for (const [id, list] of next) {
      const old = prev.get(id);
      if (old && sameItems(old, list)) next.set(id, old);
    }
  }
  return next;
}

/** The column list a ticket joins: the queue, Need me, In Progress for a busy feature, else its status. */
const placeOf = (t: Placed): Status => (waitsForSlot(t) ? "ready" : needsMe(t) ? "review" : familyBusy(t) ? "in_progress" : t.status);

/** Need me's order: pinned first, then cards that block the AI, then cards to check; newest wait first in each. */
function byNeed(a: Placed, b: Placed): number {
  if (a.pinnedAt || b.pinnedAt) return byPlace(a, b);
  const block = Number(blocksAi(b)) - Number(blocksAi(a));
  if (block) return block;
  const since = (b.attention?.since ?? "").localeCompare(a.attention?.since ?? "");
  return since || a.order - b.order;
}

/** 📌 Pinned cards first in every column (newest pin first), then replies waiting for a slot (oldest first), then `order`. */
function byPlace(a: Placed, b: Placed): number {
  if (a.pinnedAt || b.pinnedAt) {
    if (!a.pinnedAt) return 1;
    if (!b.pinnedAt) return -1;
    const newer = b.pinnedAt.localeCompare(a.pinnedAt);
    if (newer) return newer;
  }
  return a.slotWait && b.slotWait ? a.slotWait.at.localeCompare(b.slotWait.at)
    : a.slotWait ? -1 : b.slotWait ? 1 : a.order - b.order;
}

/**
 * Where a card dropped on the board lands, as an `order` among the column's unpinned cards (`list`, in board order,
 * without the dragged card). Pinned cards keep the top whatever their order, so a drop onto or above them means the top
 * of the unpinned cards. `index`: the drop position counted in `list`. Null: nothing to save (a pinned card dragged
 * within its own column stays where its pin puts it).
 */
export function dropOrder<T extends Placed>(ticket: T, targetStatus: Status, list: T[], index: number): number | null {
  if (ticket.pinnedAt && targetStatus === ticket.status) return null;
  const pinned = list.filter((t) => t.pinnedAt).length;
  const rest = list.filter((t) => !t.pinnedAt);
  // A pinned card moving to another column shows among the pins there; it goes to the top of the unpinned cards for when it is unpinned.
  const at = ticket.pinnedAt ? 0 : Math.max(0, Math.min(index - pinned, rest.length));
  const before = rest[at - 1]?.order;
  const after = rest[at]?.order;
  return before === undefined && after === undefined ? 1
    : before === undefined ? after! - 1
    : after === undefined ? before + 1
    : (before + after) / 2;
}

/** What a board column shows: In Progress also lists the queued (`ready`) tickets, under the running ones. */
const shownIn = <T extends Placed>(byColumn: Map<Status, T[]>, id: Status): T[] =>
  id === "in_progress" ? [...(byColumn.get("in_progress") ?? []), ...(byColumn.get("ready") ?? [])] : byColumn.get(id) ?? [];

/** The board column a ticket's card sits in: queued tickets and replies waiting for a slot show under In Progress. */
export const boardColumnOf = (t: Placed): Status => {
  const at = placeOf(t);
  return at === "ready" ? "in_progress" : at;
};

/** Ids of the tickets in one board column, top to bottom. */
export const columnOrder = (tickets: Placed[], column: Status): string[] => shownIn(groupByColumn(tickets), column).map((t) => t.id);

/**
 * Prev/next of the open ticket in a column order captured earlier. Tickets deleted or moved out of that column
 * since are skipped; the open ticket keeps its place wherever it went. No wrapping at either end.
 */
export function columnNeighbours(order: string[], column: Status, openId: string, tickets: Placed[]): { prev: string | null; next: string | null } {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const ids = order.filter((id) => {
    const t = byId.get(id);
    return id === openId || (!!t && boardColumnOf(t) === column);
  });
  const at = ids.indexOf(openId);
  return { prev: at > 0 ? ids[at - 1] : null, next: at >= 0 && at < ids.length - 1 ? ids[at + 1] : null };
}

/**
 * Where marking a ticket Done goes next: the ticket after it in the column it sits in now (not the column the panel
 * opened in), in the board's current order. Null when it is the column's last card or isn't on the board (then the
 * panel closes). `tickets`: the cards the board shows.
 */
export function nextInColumn(tickets: Placed[], id: string): string | null {
  const t = tickets.find((x) => x.id === id);
  if (!t) return null;
  const ids = columnOrder(tickets, boardColumnOf(t));
  const at = ids.indexOf(id);
  return at >= 0 && at < ids.length - 1 ? ids[at + 1] : null;
}

/** The status menu: no Queued entry; In Progress starts the work now, or queues it until a slot is free. */
export const STATUS_MENU = BOARD_COLUMNS.map((c) => (c.id === "in_progress" ? { ...c, hint: "Your teammate starts the work now, or as soon as a slot is free" } : c));

/** Phone Move to list: one-line hints that fit at 390px. Only the columns that make Claude act get one; the desktop dropdown keeps STATUS_MENU's longer wording. */
export const PHONE_MOVE_HINT: Partial<Record<Status, string>> = {
  planning: "Talk it through with your teammate first",
  in_progress: "Your teammate starts now, or when a slot is free",
};

/** The status a menu pick saves: In Progress on a ticket that isn't there yet queues it, since only Claude puts a ticket in progress. */
export const menuPick = (t: Placed, picked: Status): Status =>
  picked === boardColumnOf(t) ? t.status : picked === "in_progress" ? "ready" : picked;
