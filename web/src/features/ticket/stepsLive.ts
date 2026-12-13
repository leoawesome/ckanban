// A main ticket's chat while tasks of its feature work: the "Working now" panel above the message box (one row per task
// with its plan's bar and step) and its words. Live state only: never saved as a chat message.
import { familyOf, workingInFamily, type FamilyTicket } from "../family/family";
import { planLive, progressLine, type PlanLike, type ProgressLine } from "../board/runPlan";

/** Names the line spells out before "and N more". */
export const STEPS_NAMED = 2;

/** The steps (and tickets the user added) of main's feature working now, in family order; [] for other tickets. */
export function stepsWorking<T extends FamilyTicket & { running?: boolean }>(tickets: T[], main: { id: string; main?: boolean }): T[] {
  if (!main.main) return [];
  return workingInFamily(familyOf(tickets, main.id).map((r) => r.ticket), main.id, (t) => !!t.running);
}

/** The line's parts: its lead ("Working:" or "3 tasks working:"), the names it shows and how many it leaves out. */
export function stepsLine<T>(steps: T[], max = STEPS_NAMED): { lead: string; shown: T[]; more: number } | null {
  if (!steps.length) return null;
  const shown = steps.slice(0, max);
  return { lead: steps.length === 1 ? "Working:" : `${steps.length} tasks working:`, shown, more: steps.length - shown.length };
}

/** The line as plain text (its tooltip and tests). */
export function stepsLineText(names: string[], max = STEPS_NAMED): string {
  const l = stepsLine(names, max);
  if (!l) return "";
  return `${l.lead} ${l.shown.join(", ")}${l.more ? ` and ${l.more} more` : ""}`;
}

/** A task's row in the "Working now" panel: its plan's line while the plan belongs to the run working now, else null
 *  (no plan yet, or one left by an earlier run while this one waits its turn). */
export function workingLine(t: { status?: string; running?: boolean; runStartedAt?: string | null; runPlan?: PlanLike | null }): ProgressLine | null {
  const plan = t.runPlan ?? null;
  if (!plan) return null;
  const live = planLive(t, plan, t.status === "in_progress" || !!t.running);
  return live ? progressLine(plan, true) : null;
}

/** The panel's folded line: how many tasks work and the steps done out of all in the plans they show now. */
export function workingSum(lines: (ProgressLine | null)[]): { tasks: number; done: number; total: number } {
  let done = 0, total = 0;
  for (const l of lines) if (l) { done += l.done; total += l.total; }
  return { tasks: lines.length, done, total };
}

/** The folded line's words: "· 2 tasks" and "3 of 13 steps done" ("· 2" and "3 of 13" on a phone; no steps part
 *  while no task has a plan). */
export function workingHead(sum: { tasks: number; done: number; total: number }, phone: boolean): { count: string; steps: string } {
  const count = phone ? `· ${sum.tasks}` : `· ${sum.tasks} task${sum.tasks === 1 ? "" : "s"}`;
  const steps = sum.total ? (phone ? `${sum.done} of ${sum.total}` : `${sum.done} of ${sum.total} steps done`) : "";
  return { count, steps };
}
