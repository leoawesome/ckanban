// Pure (no React, no API client), so the root typecheck can follow its test. What a run did (contracts/api.md
// "What a run did"): the ticket's `runSteps` summary and the entries of GET .../run-steps.

/** The ticket's summary of its newest run that used a tool. unseen: steps worth a look since the user pressed Seen. */
export interface RunStepsSummary { run: number; at: string; risky: number; changed: number; read: number; tried: number; unseen: number }

export type RiskyKind = "push" | "publish" | "install" | "delete" | "history" | "network" | "admin" | "outside";
export interface RiskyStep { kind: RiskyKind; label: string; command: string; failed?: boolean }

/** One run's entry in run-steps.json. */
export interface RunStepsEntry {
  run: number;
  at: string;
  risky: RiskyStep[]; riskyCount: number;
  changed: string[]; changedCount: number;
  read: string[]; readCount: number;
  tried: { path: string; why: string }[]; triedCount: number;
}

const n = (x: number) => x.toLocaleString("en-US");
const plural = (x: number, one: string, many: string) => `${n(x)} ${x === 1 ? one : many}`;

/** Steps worth a look the user hasn't marked seen (0: no warning on the card). */
export function unseenSteps(t: { runSteps?: RunStepsSummary | null }): number {
  return t.runSteps?.unseen ?? 0;
}

/** The card's chip: "2 steps to check". */
export function stepsChipText(unseen: number): string {
  return `${plural(unseen, "step", "steps")} to check`;
}

/** The ticket panel's quiet chip when nothing waits to be checked: "Last run: 3 files changed". */
export function quietChipText(s: RunStepsSummary): string {
  if (s.changed > 0) return `Last run: ${plural(s.changed, "file", "files")} changed`;
  if (s.read > 0) return `Last run: ${plural(s.read, "file", "files")} read`;
  return "What the last run did";
}

export const STEPS_TITLE = "What the last run did";

/** Under the title: what the list is for. */
export const STEPS_WHY = "Runs on this board may run any command. These are the ones that reach outside this ticket's folder or are hard to take back.";

export const NOTHING_RISKY = "Nothing reached outside this ticket's folder.";

/** The risky steps the panel lists: every step of each run still unseen (newest run first), else the newest run's. */
export function stepsToShow(runs: RunStepsEntry[], unseen: number): { run: number; steps: RiskyStep[]; more: number }[] {
  const out: { run: number; steps: RiskyStep[]; more: number }[] = [];
  let left = unseen;
  for (const r of runs) {
    if (left <= 0 && out.length > 0) break;
    if (r.riskyCount > 0 || out.length === 0) out.push({ run: r.run, steps: r.risky, more: Math.max(0, r.riskyCount - r.risky.length) });
    left -= r.riskyCount;
    if (unseen === 0) break;
  }
  return out.filter((g) => g.steps.length > 0 || g.more > 0);
}

/** A file list's heading: "Changed (3)". */
export function listHead(label: string, count: number): string {
  return `${label} (${n(count)})`;
}

/** Under a list that was cut short: "and 40 more". */
export function moreText(count: number, shown: number): string | null {
  return count > shown ? `and ${n(count - shown)} more` : null;
}
