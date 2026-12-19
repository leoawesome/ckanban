// "Who does tasks" in Board settings (TasksGroup.tsx): who a saved row means, what changing it saves, and what a task
// runs on when the row leaves the model or effort open. The server decides the same way when a task is made
// (contracts/api.md "Who does tasks"). Plain helpers, no React.
import type { BoardTeammate, BoardTeammates } from "../../lib/api/types/teammates";
import type { TicketKind } from "../family/family";
import { EFFORTS, isProviderId, KIND_DEFAULTS, type ModelPick, type ProviderId, type TaskModels } from "../../lib/models";

/** The first choice: a copy of whoever is at the desk (for a review: somebody who didn't build it). */
export const COPY = "";
/** An AI without a teammate of its own on this board (a new data folder, or the list didn't load). */
const aiValue = (ai: ProviderId) => `ai:${ai}`;

/** Who a row means. `value`: its choice in the list. `ai`: the AI its tasks run on; null: whoever does the task. */
export interface TaskWho {
  value: string;
  ai: ProviderId | null;
  mate: BoardTeammate | null;
  /** The saved teammate's name when the board no longer has it. */
  gone: string | null;
}

const ownOf = (list: BoardTeammates | null, ai: ProviderId) => list?.teammates.find((m) => m.aiOf === ai) ?? null;

/** `list` null: not loaded yet (a saved name is then taken as it is). */
export function rowWho(row: ModelPick | undefined, list: BoardTeammates | null): TaskWho {
  const ai = isProviderId(row?.provider) ? row.provider : null;
  if (row?.teammate) {
    const mate = list?.teammates.find((m) => m.name === row.teammate) ?? null;
    return { value: row.teammate, ai: mate?.runsOn.ai ?? ai, mate, gone: list && !mate ? row.teammate : null };
  }
  if (!ai) return { value: COPY, ai: null, mate: null, gone: null };
  const mate = ownOf(list, ai);
  return { value: mate?.name ?? aiValue(ai), ai, mate, gone: null };
}

/** The AIs to offer by themselves: the ones of `ais` nobody on the board stands for, and the row's own. */
export function loneAis(ais: ProviderId[], who: TaskWho, list: BoardTeammates | null): { value: string; ai: ProviderId }[] {
  return ais.filter((ai) => !ownOf(list, ai) || who.value === aiValue(ai)).map((ai) => ({ value: aiValue(ai), ai }));
}

/** What the row holds for its AI: a model saved while its teammate ran on another AI no longer counts. */
export function rowPick(row: ModelPick | undefined, who: TaskWho): { model: string; effort: string } {
  const counts = !!row && (row.provider || "claude") === (who.ai ?? "claude");
  return counts ? { model: row.model ?? "", effort: row.effort ?? "" } : { model: "", effort: "" };
}

/** `tasks` with this row, or without it when it says nothing. */
function put(tasks: TaskModels, kind: TicketKind, row: ModelPick): TaskModels {
  const { [kind]: _, ...rest } = tasks;
  return row.provider || row.teammate || row.model || row.effort ? { ...rest, [kind]: row } : rest;
}

/** Another choice of who: a model and effort picked for the same AI stay. */
export function setWho(tasks: TaskModels, kind: TicketKind, value: string, list: BoardTeammates | null): TaskModels {
  const was = rowWho(tasks[kind], list);
  if (was.value === value) return tasks;
  const ai = value.startsWith("ai:") ? value.slice(3) : null;
  const mate = list?.teammates.find((m) => m.name === value);
  const row: ModelPick = { model: "", effort: "" };
  if (isProviderId(ai)) row.provider = ai;
  else if (mate) Object.assign(row, { provider: mate.runsOn.ai, teammate: mate.name });
  const keep = (was.ai ?? "claude") === (row.provider || "claude") ? rowPick(tasks[kind], was) : {};
  return put(tasks, kind, { ...row, ...keep });
}

export function setPick(tasks: TaskModels, kind: TicketKind, patch: Partial<{ model: string; effort: string }>, list: BoardTeammates | null): TaskModels {
  const row = tasks[kind];
  const who = rowWho(row, list);
  return put(tasks, kind, { ...row, ...(who.ai ? { provider: who.ai } : {}), ...rowPick(row, who), ...patch });
}

/** A row as the unsaved count compares it: the same keys in the same order; null: nothing picked. */
export const rowKey = (p: ModelPick | undefined) => (p ? { teammate: p.teammate ?? "", provider: p.provider ?? "", model: p.model, effort: p.effort } : null);

/** The kinds that run on their teammate's own model and effort (the server's `OWN_MODEL_KINDS`). */
export const ownModelKind = (kind: TicketKind): boolean => kind === "design" || kind === "build" || kind === "fix" || kind === "test";

const family = (m: string) => ["haiku", "sonnet", "opus", "fable"].findIndex((f) => m.toLowerCase().includes(f));
/** `own` where it is lighter than `usual` (the order of `at`, -1: unknown). */
const lighter = (own: string | null, usual: string, at: (v: string) => number) => (own && at(own) >= 0 && at(own) < at(usual) ? own : usual);

/**
 * What `mate` (or the AI alone) runs a kind of task on when the row says nothing: ids in that AI's names, null where
 * the AI's own default decides. `board`: the board's model and effort for an AI other than Claude.
 */
export function usualPick(kind: TicketKind, ai: ProviderId, mate: BoardTeammate | null, board: { model: string; effort: string } | null): { model: string | null; effort: string | null } {
  const own = ownModelKind(kind);
  const mine = { model: (own && mate?.runsOn.model) || null, effort: (own && mate?.runsOn.effort) || null };
  const usual = ai === "claude" ? KIND_DEFAULTS[kind] : { model: board?.model || null, effort: board?.effort || null };
  if (mate && !mate.aiOf) return { model: mine.model ?? usual.model, effort: mine.effort ?? usual.effort };
  if (ai === "claude") {
    // Claude's own teammate does most tasks, so its own settings count only where they cost less.
    const d = KIND_DEFAULTS[kind];
    return { model: lighter(mine.model, d.model, family), effort: lighter(mine.effort, d.effort, (e) => EFFORTS.indexOf(e)) };
  }
  return { model: usual.model ?? mine.model, effort: usual.effort ?? mine.effort };
}

/** Who new tickets on this board start with: what a copy usually is. */
export function usualMate(list: BoardTeammates | null, boardAi: ProviderId): BoardTeammate | null {
  const d = list?.teammates.find((m) => m.name === list.default);
  return d?.botId ? d : d?.runsOn.ai === boardAi ? d : ownOf(list, boardAi);
}
