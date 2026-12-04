import type { RestartState, UpdateInstall, VersionInfo } from "../../lib/api/types/disk";

/** Which line the update banner shows (the mockup's states 1 to 6), or null for none. */
export type UpdateView =
  | { kind: "new"; latest: string; current: string; url: string | null }
  | { kind: "installing"; version: string | null }
  | { kind: "waiting"; version: string | null; running: number }
  | { kind: "restarting"; version: string | null }
  | { kind: "restartYourself"; version: string | null }
  | { kind: "done"; version: string }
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
    if (local.restartAsked || (restart.waiting === 0 && restart.mode)) return { kind: "restarting", version: inst.version };
    return { kind: "waiting", version: inst.version, running: restart.waiting };
  }
  if (inst?.state === "failed" && !local.failHidden) {
    return { kind: "failed", reason: inst.error ?? "Something went wrong.", current: v.version };
  }
  if (inst?.state === "upToDate" && local.startedHere) return { kind: "upToDate", version: v.version };
  if (v.justUpdated && v.justUpdated.to === v.version && !local.doneHidden) return { kind: "done", version: v.version };
  if (v.updateAvailable && v.latest && !local.newHidden) return { kind: "new", latest: v.latest, current: v.version, url: v.url };
  return null;
}

/** The failure's reason ends by saying nothing changed (the server's words already do). */
export function failReason(reason: string): string {
  const r = reason.trim().replace(/\s+$/, "");
  return /nothing (was )?changed\.?$/i.test(r) ? r : `${r.replace(/\.?$/, ".")} Nothing was changed.`;
}

const runs = (n: number) => `${n} running ${n === 1 ? "ticket" : "tickets"}`;

/** The waiting line: who it waits for, and that new work keeps starting. */
export const waitingText = (n: number) =>
  n === 0 ? "Restart the board to start using it." : `The board restarts when ${n === 1 ? "the running ticket finishes" : `${runs(n)} finish`}. New work keeps starting.`;

/**
 * The header pill for a restart (an installed update, or `ckanban restart` on a build from source), with a tooltip
 * that says what really happens. Null: no restart wanted.
 */
export function restartPill(restart: RestartState, updateInstalled: boolean): { text: string; title: string } | null {
  const mode = restart.mode ?? (restart.pending ? "holding" : null);
  if (!mode) return null;
  const n = restart.waiting;
  if (mode === "holding") {
    return {
      text: `Restarting soon${n > 0 ? ` · waiting for ${n}` : ""}`,
      title: `The board restarts once ${n === 1 ? "the 1 running ticket finishes" : `the ${n} running tickets finish`}, within 2 minutes; work it cuts off carries on after the restart. Until then new tickets, huddle wakes and Planning interviews wait; your own chat messages are answered as usual.`,
    };
  }
  return {
    text: n === 0 ? "Restarting" : `${updateInstalled ? "Update waiting" : "Restart waiting"} · ${n} running`,
    title: `${updateInstalled ? "The new version is installed. " : ""}The board restarts by itself the first moment nothing is running. New work keeps starting meanwhile. If it isn't quiet within 6 hours, new work waits and the board restarts within 2 minutes; work it cuts off carries on after the restart.`,
  };
}
