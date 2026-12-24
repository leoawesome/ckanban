// "Who does tasks" in Board settings and Team (TasksGroup.tsx): who a saved row means, what changing it saves, and the
// model and effort a task will run on. Each row is "Follow the ticket" (whoever is at the ticket's desk when the task is
// made) or a teammate, plus an effort step: one lower, the teammate's, or one higher. The model is always the teammate's
// own. The server decides the same way when a task is made (contracts/api.md "Who does tasks"). Plain helpers, no React.
import type { BoardTeammate, BoardTeammates } from "../../lib/api/types/teammates";
import type { TicketKind } from "../family/family";
import { isProviderId, type ModelPick, type TaskModels } from "../../lib/models";

/** The first choice: whoever is at the ticket's desk when the task is made. */
export const FOLLOW = "";
/** The effort a step starts from when neither the teammate, the board nor the AI names one (the server's `FALLBACK_EFFORT`). */
export const FALLBACK_EFFORT = "medium";

export type EffortStep = -1 | 0 | 1;
export const STEPS: { step: EffortStep; label: string }[] = [
  { step: -1, label: "Lower" },
  { step: 0, label: "Teammate's" },
  { step: 1, label: "Higher" },
];

/** Who a row means. `value`: FOLLOW, a teammate ID (also for a row saved under its older name) or a legacy ai: value.
 *  `mate`: that teammate, when the board has it. */
export interface TaskWho {
  value: string;
  mate: BoardTeammate | null;
  /** The saved teammate's name when the board no longer has it. */
  gone: string | null;
}

/** A provider-only row stays unresolved until the user chooses a teammate or Follow. */
export function rowWho(row: ModelPick | undefined, list: BoardTeammates | null): TaskWho {
  if (row?.teammate) {
    const find = (name: string | null | undefined) => list?.teammates.find((m) => m.name === name);
    const mate = find(row.teammate) ?? find(list?.legacyOwners?.find((o) => o.name === row.teammate)?.now) ?? null;
    return { value: mate?.name ?? row.teammate, mate, gone: list && !mate ? row.teammate : null };
  }
  if (isProviderId(row?.provider)) {
    return { value: `ai:${row.provider}`, mate: null, gone: null };
  }
  return { value: FOLLOW, mate: null, gone: null };
}

/** The row's effort step; an old row's model or effort counts as the teammate's (0). */
export const rowStep = (row: ModelPick | undefined): EffortStep => {
  const s = row?.effortStep;
  return s === -1 || s === 1 ? s : 0;
};

/** Whether a row says something: a teammate, an AI, an effort step or `copy`. An older row with only a model or effort
 *  says nothing now, so the all-boards row of its kind shows through (the server's `task_row_counts`). */
export const rowCounts = (row: ModelPick | undefined): boolean =>
  !!row && (!!row.teammate?.trim() || !!row.provider || rowStep(row) !== 0 || row.copy === true);

/** `tasks` without the rows that say nothing. */
export const meaningful = (tasks: TaskModels): TaskModels =>
  Object.fromEntries(Object.entries(tasks).filter(([, row]) => rowCounts(row))) as TaskModels;

/** `tasks` with this row, or without it when it says nothing. */
function put(tasks: TaskModels, kind: TicketKind, who: string, step: EffortStep, list: BoardTeammates | null): TaskModels {
  const { [kind]: _, ...rest } = tasks;
  if (!who && !step) return rest;
  const row: ModelPick = { model: "", effort: "" };
  if (who) {
    const mate = rowWho({ ...row, teammate: who }, list).mate;
    row.teammate = who;
    if (mate) row.provider = mate.runsOn.ai;
  }
  if (step) row.effortStep = step;
  return { ...rest, [kind]: row };
}

/** Another choice of who; the effort step stays. */
export function setWho(tasks: TaskModels, kind: TicketKind, value: string, list: BoardTeammates | null): TaskModels {
  const was = rowWho(tasks[kind], list);
  if (was.value === value) return tasks;
  return put(tasks, kind, value, rowStep(tasks[kind]), list);
}

/** Another effort step; who stays. */
export function setStep(tasks: TaskModels, kind: TicketKind, step: EffortStep, list: BoardTeammates | null): TaskModels {
  if (rowWho(tasks[kind], list).value.startsWith("ai:") || rowStep(tasks[kind]) === step) return tasks;
  // The name as saved stays, so a step there and back is no change.
  return put(tasks, kind, tasks[kind]?.teammate ?? FOLLOW, step, list);
}

/** A row as the unsaved count compares it: the same keys in the same order; null: nothing picked. */
export const rowKey = (p: ModelPick | undefined) => (p ? { teammate: rowWho(p, null).value, provider: p.teammate ? "" : p.provider ?? "", step: rowStep(p) } : null);

/** `base` moved `step` along `levels`, stopping at the ends; a base not in the list counts from the middle-most level. */
export function stepEffort(levels: string[], base: string, step: EffortStep): string {
  if (!levels.length || !step) return base;
  const at = levels.indexOf(base);
  const from = at >= 0 ? at : Math.max(0, levels.indexOf(FALLBACK_EFFORT));
  return levels[Math.min(levels.length - 1, Math.max(0, from + step))];
}

/** Who new tickets on this board start with: whom "Follow the ticket" means for a new ticket. */
export function followMate(list: BoardTeammates | null): BoardTeammate | null {
  const d = list?.teammates.find((m) => m.name === list.default);
  return d ?? null;
}
