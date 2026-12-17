// Who runs a schedule: a teammate (its own prompt, AI, model and effort) or an AI with its model, effort and, for
// Claude, which account (either, only A, only B). The words the form's Runs on card, the sheet and the list use.
// Plain helpers, no React, so tests can import them. Fields: the schedule's `teammate`, `provider`, `model`, `effort`,
// `account` (all optional: a schedule saved before has none and runs as Claude on either account with its model).
import { AI_NAMES, type ProviderId } from "../../lib/models";
import {
  accountName, aiOf, choiceProblem, goneModel, modelName, runsOnText, teammateRuns, type AccountName, type RunsOn, type RunsOnAi, type TeammateOption,
} from "../team/runsOn";

export { accountName, teammateRuns, type AccountName, type TeammateOption };

/** What the schedule form edits. */
export interface ScheduleWho extends RunsOn {
  /** A teammate's handle (no @); null: the AI below runs it. */
  teammate: string | null;
  /** Claude's account id; null: either account. */
  account: string | null;
}


/** A schedule's choice; one saved before these fields existed is Claude, either account, with its own model. */
export function whoOf(s: { teammate?: string | null; provider?: ProviderId | null; model?: string | null; effort?: string | null; account?: string | null } | null | undefined): ScheduleWho {
  return {
    teammate: s?.teammate || null,
    provider: s?.provider ?? "claude",
    model: s?.model || null,
    effort: s?.effort || null,
    account: s?.account || null,
  };
}

/** The fields to save: a teammate's own settings win, so the rest is cleared; an account only goes with Claude. */
export function whoInput(w: ScheduleWho): { teammate: string | null; provider: ProviderId | null; model: string | null; effort: string | null; account: string | null } {
  if (w.teammate) return { teammate: w.teammate, provider: null, model: null, effort: null, account: null };
  return { teammate: null, provider: w.provider, model: w.model, effort: w.effort, account: w.provider === "claude" ? w.account : null };
}

export const sameWho = (a: ScheduleWho, b: ScheduleWho) =>
  a.teammate === b.teammate && a.provider === b.provider && a.model === b.model && a.effort === b.effort && a.account === b.account;


/** "either account", "only B". */
export const accountWords = (account: string | null, accounts: AccountName[] | null | undefined) =>
  account ? `only ${accountName(account, accounts)}` : "either account";


/** The list's line: "@reviewer · Claude · Opus 5.5 · high", "Claude, only B · Opus 5.5", "Codex · GPT-6.1 Sol · medium". */
export function whoLine(w: ScheduleWho, ais: RunsOnAi[] | null, teammates: TeammateOption[] | null, accounts: AccountName[] | null): string {
  if (w.teammate) {
    const t = teammates?.find((x) => x.name === w.teammate);
    return t ? `@${w.teammate} · ${runsOnText(aiOf(ais, teammateRuns(t).provider), teammateRuns(t), true)}` : `@${w.teammate}`;
  }
  const [lead, ...rest] = runsOnText(aiOf(ais, w.provider), w, true).split(" · ");
  const head = w.provider === "claude" ? `${lead}, ${accountWords(w.account, accounts)}` : lead;
  return [head, ...rest].join(" · ");
}

/** What happens when it runs, under the card in the form. */
export function whoHint(w: ScheduleWho, accounts: AccountName[] | null): string {
  if (w.teammate) return `Each run uses @${w.teammate}'s instructions and AI. Change its AI on the Team tab.`;
  const name = AI_NAMES[w.provider];
  if (w.provider !== "claude") return `When ${name} can't run (not signed in or at its limit), the run waits for it.`;
  if (w.account) {
    const n = accountName(w.account, accounts);
    return `Always uses Claude account ${n}. When ${n} is at its limit, the run waits for it.`;
  }
  return "Uses whichever Claude account is in use and moves to the other one when it runs out, as today.";
}

/** Why it won't run as set: the teammate is gone, the account was removed, the AI can't run or its model is gone; null when fine. */
export function whoWarning(w: ScheduleWho, ais: RunsOnAi[] | null, accounts: AccountName[] | null, opts: { teammateGone?: boolean; clock: (iso: string) => string }): string | null {
  if (w.teammate) {
    return opts.teammateGone ? `@${w.teammate} no longer exists, so this schedule doesn't run. Pick someone else.` : null;
  }
  if (w.provider === "claude" && w.account && accounts && !accounts.some((a) => a.id === w.account)) {
    return `Claude account ${w.account} isn't on this Mac any more, so runs wait. Pick either account.`;
  }
  const ai = aiOf(ais, w.provider);
  const name = AI_NAMES[w.provider];
  if (ai && !ai.canRun && !(w.provider === "claude" && !w.account)) {
    if (ai.ready && ai.atLimit) return `${name} is at its usage limit${ai.resetAt ? ` till ${opts.clock(ai.resetAt)}` : ""}. Runs wait for it.`;
    return `${ai.why || `${name} can't run here.`} Runs wait until it can.`;
  }
  if (goneModel(ai, w.model)) return `${modelName(ai, w.model, w.provider)} is gone, runs on ${modelName(ai, null, w.provider)} until you pick one.`;
  return null;
}

/** Why the sheet can't be confirmed (an AI pick the AI would refuse); a teammate pick is always fine. */
export const whoProblem = (w: ScheduleWho, ais: RunsOnAi[] | null) => (w.teammate ? null : choiceProblem(aiOf(ais, w.provider), w));
