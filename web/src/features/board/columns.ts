import { snoozeForever } from "../../lib/snooze";

export type Status = "backlog" | "planning" | "ready" | "in_progress" | "review" | "done";

/** Where a card shows: a column, or the Tracking row under In Progress (Tracking only is on, it is snoozed or waits for the board's restart, and nothing asks or works). */
export type Place = Status | "tracking";

/** The ticket fields that place a card on the board (kept apart from api.ts so tests can load this file). */
interface Placed {
  id: string; status: Status; order: number; pinnedAt?: string | null; slotWait?: { at: string } | null; running?: boolean; main?: boolean; familyWorking?: number; stepsRunning?: number;
  /** Why it waits on the user (server-computed, api.ts Attention): its card shows in Need me. */
  attention?: { kind: string; since: string } | null;
  /** Tracking only: quiet, except when a follow-up comes due or it asks the user something (the server then sends `attention`). */
  tracking?: { on: boolean } | null;
  plan?: { state: string } | null;
  /** Its last run's end, and for "limit" whether the board goes on by itself at the reset. */
  outcome?: string | null; limit?: { auto: boolean } | null;
  followUp?: { dueAt: string; missedAt?: string | null; wait?: { kind: string } | null } | null;
  /** Snoozed: what it waits for and until when (`attention` is null meanwhile, server-computed). */
  snoozed?: { attention: { kind: string }; until: string } | null;
}

/** Snoozed and not on Tracking only: the row, the card and the open ticket say "Snoozed"; with both, Tracking's own text shows. */
export const saysSnoozed = <T extends Pick<Placed, "snoozed" | "tracking">>(t: T): t is T & { snoozed: NonNullable<T["snoozed"]> } => !!t.snoozed && !t.tracking?.on;

/**
 * Finished work that only waits for the board's restart: its teammate checks it then and closes it by itself, so it rests
 * in the Tracking row. The server's rule is `index/attention.rs waits_for_restart`; whatever still asks has `attention`.
 */
export const waitsForRestart = (t: Pick<Placed, "status" | "outcome" | "followUp" | "attention" | "running">): boolean =>
  t.status === "review" && t.outcome === "done" && t.followUp?.wait?.kind === "restart" && !t.followUp.missedAt && !t.attention && !t.running;

/** Kinds that stop the AI until the user acts: they lead Need me (inboxOrder.ts WAITING_KINDS, kept in step). */
const BLOCKING = new Set(["questions", "blocked", "proposal", "failed", "stalled", "limit", "huddle", "share"]);

/** Someone the ticket is shared with waits for the user: it leads Need me, also while a run works, snoozed or on Tracking only. */
const personWaits = (t: Placed): boolean => t.attention?.kind === "share" && t.status !== "done";

/**
 * Need me (status `review`'s column) is a view, not a status: every Review card, and every card that waits on the
 * user whatever its status (Planning asking questions, a stopped, failed, blocked, stalled or limit run). Done cards never show there,
 * and a card whose own run is working stays where it works. A main ticket in Review whose tasks work, or whose run goes on
 * with its plan, waits on nobody unless the server names something; nor does one resting at a usage limit. Cards on Tracking only have rules of their own (placeOf).
 */
export const needsMe = (t: Placed): boolean => personWaits(t) || (t.status === "review" && !(!t.attention && (familyBusy(t) || planGoesOn(t) || restsAtLimit(t)))) || (!!t.attention && t.status !== "done" && !t.running);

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

/** A main ticket in Review whose own run carries its plan on, between two of its tasks. */
const planGoesOn = (t: Placed): boolean => !!t.main && t.status === "review" && !!t.running && (t.plan?.state === "running" || t.plan?.state === "finishing");

/**
 * In Review only because a usage limit cut its run off, and it goes on by itself at the reset: its card says "Resting" in
 * In Progress. Where the user must pick (`limit.auto` off, the server then sends `attention`) or resume its plan, it stays in Need me.
 */
export const restsAtLimit = (t: Placed): boolean =>
  t.status === "review" && t.outcome === "limit" && !!t.limit?.auto && !t.attention && !t.running && t.plan?.state !== "paused";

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

/** Tickets per place (the columns in `COLUMNS` order, then Tracking), each sorted the way the board shows it. */
export function groupByColumn<T extends Placed>(tickets: T[]): Map<Place, T[]> {
  const m = new Map<Place, T[]>(COLUMNS.map((c) => [c.id, []]));
  m.set("tracking", []);
  // Replies waiting for a slot sit in the queue, first in line (oldest first), like the server starts them.
  for (const t of tickets) m.get(placeOf(t))?.push(t);
  for (const [id, list] of m) list.sort(id === "review" ? byNeed : id === "tracking" ? byCheck : byPlace);
  return m;
}

const sameItems = <T>(a: T[], b: T[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * groupByColumn, keeping the previous array of every column whose cards didn't change (same ticket objects in the same
 * order), so a live update to one card leaves the other columns' lists, and their drag and drop lists, as they were.
 */
export function regroupByColumn<T extends Placed>(tickets: T[], prev: Map<Place, T[]> | null): Map<Place, T[]> {
  const next = groupByColumn(tickets);
  if (prev) {
    for (const [id, list] of next) {
      const old = prev.get(id);
      if (old && sameItems(old, list)) next.set(id, old);
    }
  }
  return next;
}

/** The list a ticket joins: the queue, Tracking, Need me, In Progress for a busy feature or one resting at a limit, else its status. */
export function placeOf(t: Placed): Place {
  if (personWaits(t)) return "review";
  if (waitsForSlot(t)) return "ready";
  // Snoozed, it rests in the Tracking row whatever its status, unless its own run or a step of its own works.
  if (t.snoozed && t.status !== "done" && t.status !== "ready") return t.running || t.stepsRunning ? "in_progress" : "tracking";
  if (t.tracking?.on && t.status !== "done") {
    if (t.attention && !t.running) return "review";
    if (t.status === "ready") return "ready";
    return t.running || t.status === "in_progress" || familyBusy(t) ? "in_progress" : "tracking";
  }
  if (waitsForRestart(t) && !familyBusy(t)) return "tracking";
  return needsMe(t) ? "review" : familyBusy(t) || planGoesOn(t) || restsAtLimit(t) ? "in_progress" : t.status;
}

/** When a card is checked next: its follow-up's set time (a missed one has none). */
const checkAt = (t: Placed): string | null => (t.followUp && !t.followUp.missedAt ? t.followUp.dueAt : null);

/** The earliest set check among these cards, for the Tracking row's "next check Sat 10:00". */
export const nextCheck = (list: Placed[]): string | null =>
  list.reduce<string | null>((first, t) => { const at = checkAt(t); return at && (!first || at < first) ? at : first; }, null);

/** When a card of the row comes up next by itself: its snooze's end or its check, whichever is first. */
const nextAt = (t: Placed): string | null => {
  const check = checkAt(t), end = t.snoozed && !snoozeForever(t.snoozed.until) ? t.snoozed.until : null;
  return check && end ? (check < end ? check : end) : check ?? end;
};

/** Tracking's order: what comes up soonest first, cards without a time last. */
function byCheck(a: Placed, b: Placed): number {
  const x = nextAt(a), y = nextAt(b);
  return x && y ? x.localeCompare(y) || a.order - b.order : x ? -1 : y ? 1 : a.order - b.order;
}

/** Need me's order: a person who waits first, then pinned, then cards that block the AI, then cards to check; newest wait first in each. */
function byNeed(a: Placed, b: Placed): number {
  const person = Number(personWaits(b)) - Number(personWaits(a));
  if (person) return person;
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
const shownIn = <T extends Placed>(byColumn: Map<Place, T[]>, id: Place): T[] =>
  id === "in_progress" ? [...(byColumn.get("in_progress") ?? []), ...(byColumn.get("ready") ?? [])] : byColumn.get(id) ?? [];

/** A column's cards with the searched one (its id was typed in full) moved to the top; the same array when nothing moves. */
export function leadFirst<T extends { id: string }>(list: T[], lead: string | null | undefined): T[] {
  const at = lead ? list.findIndex((t) => t.id === lead) : -1;
  return at > 0 ? [list[at], ...list.slice(0, at), ...list.slice(at + 1)] : list;
}

/** The place a ticket's card sits in: queued tickets and replies waiting for a slot show under In Progress. */
export const boardColumnOf = (t: Placed): Place => {
  const at = placeOf(t);
  return at === "ready" ? "in_progress" : at;
};

/**
 * Whether a card let go in this tile changes nothing: it already shows in In Progress though its status is another one (a
 * feature whose tasks work, a run resting at a usage limit), and queueing it would start a run nobody asked for.
 */
export const staysPut = (t: Placed, to: Place | undefined): boolean =>
  to === "in_progress" && boardColumnOf(t) === to && t.status !== "in_progress" && t.status !== "ready";

/** A place's name on the board. */
export const placeLabel = (p: Place): string => (p === "tracking" ? "Tracking" : BOARD_COLUMNS.find((c) => c.id === (p === "ready" ? "in_progress" : p))!.label);

/** Whether the user moving this card to a status takes it off Tracking only or ends its snooze (else it would jump back to the row). */
export const leavesTracking = (t: Placed, to: Status): boolean => (!!t.tracking?.on || !!t.snoozed) && boardColumnOf(t) !== (to === "ready" ? "in_progress" : to);

/** Ids of the tickets in one board column, top to bottom (`lead`: the search's exact match, see leadFirst). */
export const columnOrder = (tickets: Placed[], column: Place, lead?: string | null): string[] =>
  leadFirst(shownIn(groupByColumn(tickets), column), lead).map((t) => t.id);

/**
 * Prev/next of the open ticket in a column order captured earlier. Tickets deleted or moved out of that column
 * since are skipped; the open ticket keeps its place wherever it went. No wrapping at either end.
 */
export function columnNeighbours(order: string[], column: Place, openId: string, tickets: Placed[]): { prev: string | null; next: string | null } {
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
export function nextInColumn(tickets: Placed[], id: string, lead?: string | null): string | null {
  const t = tickets.find((x) => x.id === id);
  if (!t) return null;
  const ids = columnOrder(tickets, boardColumnOf(t), lead);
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
