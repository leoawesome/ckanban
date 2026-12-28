import { canResume } from "./deskLock";
import { snoozedText } from "../../lib/snooze";
import { at } from "./deskView";
import { boardColumnOf, COLUMNS, familyBusy, placeLabel, saysSnoozed, waitsForSlot, type Status } from "../board/columns";
import { HUDDLE_WAIT, waitsForHuddle, HUDDLE_WORKING, type FinishMark } from "../board/cardState";

/** The colour of the phone header's status button. */
export type StatusTone = "ok" | "warn" | "err" | "info" | "neutral";

export interface PhoneStatus {
  label: string;
  tone: StatusTone;
  /** A run is going: the dot spins. */
  busy?: boolean;
  count?: boolean;
  /** Claude's own run (not a huddle's): words and the run's time, no dot or face (the chat's avatar ring shows it working). */
  own?: true;
  /** The just-finished mark (✓, ✕ or !) shown in place of the dot. */
  icon?: string;
}

/** The ticket fields the status reads (kept free of api.ts so tests can import it). */
interface StatusTicket {
  status: Status;
  ticketPaused?: boolean;
  desk?: { state: string; restsTill?: string | null } | null;
  outcome?: string | null;
  running?: boolean;
  error?: string | null;
  slotWait?: { at: string } | null;
  autoHuddle?: { state: string } | null;
  huddleBusy?: boolean;
  lastActivity?: string | null;
  main?: boolean;
  familyWorking?: number;
  stepsRunning?: number;
  tracking?: { on: boolean } | null;
  followUp?: { dueAt: string; missedAt?: string | null; wait?: { kind: string } | null } | null;
  snoozed?: { attention: { kind: string }; until: string } | null;
}

/** "Snoozed · back in 24h" while a snoozed ticket rests in the Tracking row; null while it works, or for one on Tracking only. */
export const restText = (t: StatusTicket): string | null =>
  saysSnoozed(t) && boardColumnOf({ id: "", order: 0, ...t }) === "tracking" ? snoozedText(t.snoozed.until) : null;

const columnLabel = (s: Status) => COLUMNS.find((c) => c.id === (s === "ready" ? "in_progress" : s))?.label ?? s;

export const attTone = (kind: string): StatusTone => (kind === "failed" || kind === "blocked" ? "err" : kind === "review" ? "ok" : "warn");

/**
 * The one label and colour of a ticket's header: a phone's status button, and on a computer the words beside the column.
 * Same order as the desktop header: the just-finished mark, then "Your turn" (its reason), then the run's outcome,
 * else the column name in grey.
 */
export function phoneStatus(t: StatusTicket, finish: FinishMark | null, att: { kind: string; label: string } | null, activeTasks = 0, now = Date.now()): PhoneStatus {
  if (canResume(t)) return { label: "Paused", tone: "neutral" };
  if (finish) return { label: finish.label, tone: finish.tone === "failed" ? "err" : finish.tone, icon: finish.icon };
  if (activeTasks && (!att || att.kind === "review")) {
    return { label: `${activeTasks} task${activeTasks === 1 ? "" : "s"} running`, tone: "info", count: true };
  }
  const rests = att ? null : restText(t);
  if (rests) return { label: rests, tone: "neutral" };
  // A main ticket whose tasks still run sits in In Progress on the board: say so, not "Ready for review" (questions still lead).
  if ((!att || att.kind === "review") && familyBusy({ id: "", order: 0, ...t })) return { label: "Working on tasks", tone: "info", busy: true };
  if (att) return { label: att.kind === "limit" ? "Limit hit" : att.label, tone: attTone(att.kind) };
  const column = { label: columnLabel(t.status), tone: "neutral" as const };
  if (t.huddleBusy) return { label: HUDDLE_WORKING, tone: "info", busy: true };
  if (waitsForSlot({ id: "", order: 0, ...t })) return { label: "Queued", tone: "warn" };
  // Queued (waiting for a slot): the same word as its card ("Queued · #N") and the In Progress column's queue.
  if (t.status === "ready" && !t.running) return { label: "Queued", tone: "warn" };
  if (waitsForHuddle(t)) return { label: HUDDLE_WAIT, tone: "warn" };
  if (t.status === "in_progress") return { label: "Running", tone: "info", busy: true, own: true };
  if (t.running) return { label: "Replying", tone: "info", busy: true, own: true };
  if (t.error?.startsWith("corrupt")) return { label: "Corrupt file", tone: "err" };
  if (t.status === "done") return column;
  // Tracking only: its place on the board, not an outcome that would seem to ask for something.
  if (boardColumnOf({ id: "", order: 0, ...t }) === "tracking") return { label: placeLabel("tracking"), tone: "neutral" };
  switch (t.outcome) {
    case "blocked": return { label: "Blocked", tone: "warn" };
    case "needs_input": return { label: "Needs your input", tone: "warn" };
    case "failed": return { label: "Failed", tone: "err" };
    case "stopped": return { label: "Stopped", tone: "neutral" };
    case "limit":
      // It goes on by itself at the reset: the words of its card (deskView.ts cardDesk).
      if (t.desk?.state === "rest") return { label: ["Resting", at(t.desk.restsTill, now)].filter(Boolean).join(" · till "), tone: "neutral" };
      return { label: "Limit hit", tone: "warn" };
    case "done": return t.status === "review" ? { label: "Ready for review", tone: "ok" } : column;
    default: return column;
  }
}

/** Whether the phone header shows its status row under the title. Not while the ticket's own run replies or runs: the
 *  chat already shows it working, unless the row can say when it will be done (`timed`). An open question's "Your turn"
 *  link always shows. */
export function phoneStatusRow(ps: PhoneStatus, question: boolean, timed = false): boolean {
  return question || !ps.own || timed;
}

/** "Answer 2 questions" as the reason after "Your turn ·": lower case first, and Review in plain words. A reply's
 *  label starts with the AI's name ("Gemini replied"), which keeps its capital. */
export function turnReason(att: { kind: string; label: string } | null, limitLabel = ""): string {
  if (!att) return "";
  if (att.kind === "review") return "review the result";
  const label = att.kind === "limit" ? limitLabel : att.label;
  if (att.kind === "reply") return label;
  return label.charAt(0).toLowerCase() + label.slice(1);
}

/** Whether the phone header's status line shows "· Your turn" and the reason after it (": review the result"). Not
 *  while the chat's green "Your turn" bar says the same right above the message box (the header reads "Review ▾");
 *  other tabs keep both ("limit hit, resets 14:00", "run failed"). The header's aria-label always keeps both. */
export function headerShowsTurn(o: { phone: boolean; tab: string; turnBarShown: boolean }): boolean {
  return !(o.phone && o.tab === "chat" && o.turnBarShown);
}

/**
 * A main ticket whose plan is under way: a task runs or is queued now, or its plan is running with tasks still open (the
 * plan starts them on its own). Start work isn't offered then, even while the ticket itself still sits in Planning.
 */
export function tasksUnderWay(t: {
  main?: boolean; plan?: { state: string } | null;
  familyCard?: { running: string[]; open?: number } | null;
}): boolean {
  if (!t.main) return false;
  if ((t.familyCard?.running.length ?? 0) > 0) return true;
  return t.plan?.state === "running" && (t.familyCard?.open ?? 0) > 0;
}

/** What the phone Chat tab's turn bar offers: the attention's own button, else the ticket's next step. */
export type TurnStep = { kind: "goal" | "start" | "done"; text: string; label: string; tone: StatusTone | "accent" };

/**
 * The phone Chat tab's one-line bar above the message box, so a phone never needs the Ticket tab for the next step.
 * "Your turn" (the attention, with its own button) wins; else Start work in Backlog/Planning (not while the chat's
 * newest proposal card waits to be written or shows its own Start work, nor for a task its main ticket starts, nor for a
 * main ticket whose tasks already run, nor while it waits for its own next check), else Mark done in Review (a snoozed question offers neither) or
 * Mark done once every task of a main ticket's plan is done (the board moves it to Review then). Nothing while Claude works.
 */
export function turnStep(o: {
  status: string; working: boolean; att: { kind: string; label: string } | null; goalLabel: string | null;
  reason: string; finished: boolean; isTask: boolean; taskWaits: boolean; proposalPending: boolean;
  /** The newest proposal card shows its own Start work ("Ticket updated" or "Proposed ticket", not started yet). */
  cardOffersStart?: boolean;
  /** A main ticket whose tasks already run or wait in its plan (tasksUnderWay): no Start work. */
  tasksRun?: boolean;
  /** It looks again by itself at a set time and needs nobody: no Start work (that stays in the ticket's sheet). */
  comesBack?: boolean;
  /** What it waits for while it is snoozed (its kind): only finished work still offers its button, Mark done. */
  snoozed?: string;
}): TurnStep | null {
  if (o.working || (o.snoozed && o.snoozed !== "review")) return null;
  if (o.att && o.goalLabel) return { kind: "goal", text: o.reason, label: o.goalLabel, tone: attTone(o.att.kind) };
  if (o.status === "done") return null;
  if (o.finished) return { kind: "done", text: o.reason || "every task is done", label: "Mark done", tone: "ok" };
  if (o.status === "review") return { kind: "done", text: o.reason || "review the result", label: "Mark done", tone: o.att ? attTone(o.att.kind) : "ok" };
  if ((o.status === "backlog" || o.status === "planning") && !o.taskWaits && !o.proposalPending && !o.cardOffersStart && !o.tasksRun && !(o.comesBack && !o.att)) {
    return { kind: "start", text: o.reason || "ready when you are", label: o.isTask ? "Start this task" : "Start work", tone: o.att ? attTone(o.att.kind) : "accent" };
  }
  return null;
}
