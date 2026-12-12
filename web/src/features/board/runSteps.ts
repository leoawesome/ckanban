// Pure (no React, no API client), so the root typecheck can follow its test. What a run did (contracts/api.md
// "What a run did"): the ticket's `runSteps` summary and the entries of GET .../run-steps.

/** The ticket's summary of its newest run that used a tool. unseen: steps worth a look since the user pressed Seen
 *  (kept by the server; the board no longer shows a chip for it, the list is in the ticket's ⋯ menu). */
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

export const STEPS_TITLE = "What the last run did";

/** Under the title: what the list is for. */
export const STEPS_WHY = "Commands that reach outside this ticket's folder or are hard to take back, and the files the run touched.";

export const NOTHING_RISKY = "Nothing reached outside this ticket's folder.";

/** A file list's heading: "Changed (3)". */
export function listHead(label: string, count: number): string {
  return `${label} (${n(count)})`;
}

/** Under a list that was cut short: "and 40 more". */
export function moreText(count: number, shown: number): string | null {
  return count > shown ? `and ${n(count - shown)} more` : null;
}
