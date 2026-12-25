// The "Get started" checklist's steps, worked out from what the board already knows. Pure: no React, no DOM.

export type SetupStepId = "teammate" | "folder" | "ticket" | "phone" | "alerts";

export interface SetupFacts {
  /** Somebody sits at the desk: the first teammate is made, on whichever AI is signed in (null: not known yet). */
  teammate: boolean | null;
  /** The board has a folder (every board is made with one). */
  folder: boolean;
  /** A ticket of this board has finished a run (it sits in Review or Done). */
  ranTicket: boolean;
  /** A phone way of reaching the user works: push or a web address (null: not checked yet). */
  phoneAlerts: boolean | null;
  /** The board was opened from a phone, or this page is open on one (null: not checked yet). */
  phoneOpened: boolean | null;
}

export interface SetupStep {
  id: SetupStepId;
  label: string;
  done: boolean;
}

export const SETUP_LABELS: Record<SetupStepId, string> = {
  teammate: "Meet your first teammate",
  folder: "Pick your project folder",
  ticket: "Run your first ticket",
  // Before the alerts: they are turned on in the board on the phone, so it has to be open there first.
  phone: "Open the board on your phone",
  alerts: "Get alerts on your phone",
};

/**
 * Only boards made from this day on get the checklist: older boards are already set up, so it never shows there.
 * (A date and not a ticket count, so a new board keeps it after its first ticket finishes, which is one of its steps.)
 */
export const SETUP_SINCE = "2026-12-10T00:00:00.000Z";

export function boardIsNew(createdAt: string | undefined | null): boolean {
  if (!createdAt) return false;
  const t = Date.parse(createdAt);
  return Number.isFinite(t) && t >= Date.parse(SETUP_SINCE);
}

/** The steps in order, or null until every fact is known (so the card doesn't show a step ticking a moment later). */
export function setupSteps(f: SetupFacts): SetupStep[] | null {
  if (f.teammate === null || f.phoneAlerts === null || f.phoneOpened === null) return null;
  const done: Record<SetupStepId, boolean> = {
    teammate: f.teammate, folder: f.folder, ticket: f.ranTicket, phone: f.phoneOpened, alerts: f.phoneAlerts,
  };
  return (Object.keys(SETUP_LABELS) as SetupStepId[]).map((id) => ({ id, label: SETUP_LABELS[id], done: done[id] }));
}

export function setupProgress(steps: SetupStep[]): { done: number; total: number; complete: boolean } {
  const done = steps.filter((s) => s.done).length;
  return { done, total: steps.length, complete: done === steps.length };
}

/** localStorage key: the checklist was hidden (or finished) on this board, on this device. */
export const setupHiddenKey = (slug: string) => `ckanban.setupHidden.${slug}`;
