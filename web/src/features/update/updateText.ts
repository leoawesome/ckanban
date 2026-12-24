import type { RestartState, UpdateInstall, VersionInfo } from "../../lib/api/types/disk";

/** Which line the update banner shows (the mockup's states 1 to 6), or null for none. */
export type UpdateView =
  | { kind: "new"; latest: string; current: string; url: string | null }
  | { kind: "installing"; version: string | null }
  | { kind: "waiting"; version: string | null; running: number; phase: RestartPhase }
  | { kind: "restarting"; version: string | null }
  | { kind: "restartYourself"; version: string | null }
  | { kind: "done"; version: string; url: string | null }
  | { kind: "upToDate"; version: string }
  | { kind: "failed"; reason: string; current: string };

/** What the page knows besides the server's answers. */
export interface UpdateLocal {
  /** Update now was clicked and its answer hasn't come yet. */
  asking: boolean;
  /** Restart now was clicked and accepted. */
  restartAsked: boolean;
  /** Update now's request itself failed (not the user, a build from source, no answer). */
  askError: string | null;
  /** Update now was clicked in this page and its up-to-date answer not hidden (only worth saying then). */
  startedHere: boolean;
  /** The new version's banner was hidden (per version). */
  newHidden: boolean;
  /** The "You're on vX" line was hidden. */
  doneHidden: boolean;
  /** The server's failure was hidden (per finish time). */
  failHidden: boolean;
}

/** A build from source ("dev") updates through version history, never from the board. */
export const isDevBuild = (v: VersionInfo | null) => !v || v.version === "dev";

/** The banner's state from the version answer, the live install state and the restart state. */
export function updateView(v: VersionInfo | null, install: UpdateInstall | null, restart: RestartState, local: UpdateLocal): UpdateView | null {
  if (!v || isDevBuild(v)) return null;
  const inst = install ?? v.install;
  if (local.askError) return { kind: "failed", reason: local.askError, current: v.version };
  if (local.asking || inst?.state === "downloading" || inst?.state === "checking") return { kind: "installing", version: inst?.version ?? v.latest };
  if (inst?.state === "installed") {
    // Run in the foreground: nobody would start it again, so it doesn't restart by itself.
    if (inst.autoRestart === false && !local.restartAsked) return { kind: "restartYourself", version: inst.version };
    // Nothing running and a restart wanted: the quiet restart fires within a moment.
    const phase = restartPhase(restart);
    if (local.restartAsked || (restart.waiting === 0 && phase)) return { kind: "restarting", version: inst.version };
    return { kind: "waiting", version: inst.version, running: restart.waiting, phase };
  }
  if (inst?.state === "failed" && !local.failHidden) {
    return { kind: "failed", reason: inst.error ?? "Something went wrong.", current: v.version };
  }
  if (inst?.state === "upToDate" && local.startedHere) return { kind: "upToDate", version: v.version };
  if (v.justUpdated && v.justUpdated.to === v.version && !local.doneHidden) {
    // The address is the newest release's: only this version's own notes say what's new here.
    return { kind: "done", version: v.version, url: v.latest === v.version ? v.url : null };
  }
  if (v.updateAvailable && v.latest && !local.newHidden) return { kind: "new", latest: v.latest, current: v.version, url: v.url };
  return null;
}

/** The failure's reason ends by saying nothing changed (the server's words already do). */
export function failReason(reason: string): string {
  const r = reason.trim().replace(/\s+$/, "");
  return /nothing (was )?changed\.?$/i.test(r) ? r : `${r.replace(/\.?$/, ".")} Nothing was changed.`;
}

type RestartPhase = "quiet" | "holding" | null;

export const restartPhase = (restart: RestartState): RestartPhase =>
  restart.mode ?? (restart.pending ? "holding" : null);

const holdText = "New tickets wait. The board restarts within 2 minutes. Interrupted work resumes afterward.";
const quietText = "New tickets can start. The board restarts when nothing is running.";

export function waitingText({ phase, running }: { phase: RestartPhase; running: number }) {
  const count = running === 1 ? "1 job is running." : `${running} jobs are running.`;
  if (phase === "holding") return `${count} ${holdText}`;
  if (phase === "quiet") return `${count} ${quietText}`;
  return "Restart the board to start using it.";
}

/** The one restart message: the top bar's label on a computer, the strip on a phone; `title` is its details. */
export function restartPill(restart: RestartState) {
  const phase = restartPhase(restart);
  if (!phase) return null;
  const running = restart.waiting;
  if (!running) return { text: "Restarting", title: "The board is restarting." };
  return {
    text: phase === "holding" ? `New tickets wait · ${running} running` : `Restart waiting · ${running} running`,
    title: waitingText({ phase, running }) + (phase === "holding"
      ? " Huddle wakes and Planning interviews also wait. Chat replies continue."
      : " After 6 hours, new tickets wait and the board restarts within 2 minutes."),
  };
}
