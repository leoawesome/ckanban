import { AI_NAMES, type ProviderId } from "../../lib/models";
import {
  aiOf, choiceProblem, goneModel, modelName, runsOnText, teammateRuns, type RunsOn, type RunsOnAi, type TeammateOption,
} from "../team/runsOn";

export { teammateRuns, type TeammateOption };

/** What the schedule form edits. */
export interface ScheduleWho extends RunsOn {
  /** A teammate's handle (no @); null: the AI below runs it. */
  teammate: string | null;
}


/** A schedule's choice; one saved before these fields existed is Claude, with its own model. */
export function whoOf(s: { teammate?: string | null; provider?: ProviderId | null; model?: string | null; effort?: string | null } | null | undefined): ScheduleWho {
  return {
    teammate: s?.teammate || null,
    provider: s?.provider ?? "claude",
    model: s?.model || null,
    effort: s?.effort || null,
  };
}

/** The fields to save: a teammate's own settings win, so the rest is cleared. */
export function whoInput(w: ScheduleWho): { teammate: string | null; provider: ProviderId | null; model: string | null; effort: string | null } {
  if (w.teammate) return { teammate: w.teammate, provider: null, model: null, effort: null };
  return { teammate: null, provider: w.provider, model: w.model, effort: w.effort };
}

export const sameWho = (a: ScheduleWho, b: ScheduleWho) =>
  a.teammate === b.teammate && a.provider === b.provider && a.model === b.model && a.effort === b.effort;

/** The list's line: "@reviewer · Claude · Opus 5.5 · high", "Claude · Opus 5.5", "Codex · GPT-6.1 Sol · medium". */
export function whoLine(w: ScheduleWho, ais: RunsOnAi[] | null, teammates: TeammateOption[] | null): string {
  if (w.teammate) {
    const t = teammates?.find((x) => x.name === w.teammate);
    return t ? `@${w.teammate} · ${runsOnText(aiOf(ais, teammateRuns(t).provider), teammateRuns(t), true)}` : `@${w.teammate}`;
  }
  return runsOnText(aiOf(ais, w.provider), w, true);
}

/** What happens when it runs, under the card in the form. */
export function whoHint(w: ScheduleWho): string {
  if (w.teammate) return `Each run uses @${w.teammate}'s instructions and AI. Change its AI on the Team page.`;
  const name = AI_NAMES[w.provider];
  return `When ${name} can't run (not signed in or at its limit), the run waits for it.`;
}

/** Why it won't run as set: the teammate is gone, the AI can't run or its model is gone; null when fine. */
export function whoWarning(w: ScheduleWho, ais: RunsOnAi[] | null, opts: { teammateGone?: boolean; clock: (iso: string) => string }): string | null {
  if (w.teammate) {
    return opts.teammateGone ? `@${w.teammate} no longer exists, so this schedule doesn't run. Pick someone else.` : null;
  }
  const ai = aiOf(ais, w.provider);
  const name = AI_NAMES[w.provider];
  if (ai && !ai.canRun) {
    if (ai.ready && ai.atLimit) return `${name} is at its usage limit${ai.resetAt ? ` till ${opts.clock(ai.resetAt)}` : ""}. Runs wait for it.`;
    return `${ai.why || `${name} can't run here.`} Runs wait until it can.`;
  }
  if (goneModel(ai, w.model)) return `${modelName(ai, w.model, w.provider)} is gone, runs on ${modelName(ai, null, w.provider)} until you pick one.`;
  return null;
}

/** Why the sheet can't be confirmed (an AI pick the AI would refuse); a teammate pick is always fine. */
export const whoProblem = (w: ScheduleWho, ais: RunsOnAi[] | null) => (w.teammate ? null : choiceProblem(aiOf(ais, w.provider), w));
