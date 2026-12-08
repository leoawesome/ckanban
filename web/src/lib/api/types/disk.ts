// Kept apart from board.ts (no imports), so the disk banner's unit tests type-check without the browser globals.

/** `GET /api/disk`: free space on the disk of the ticket folders (kept a minute by the server). */
export interface DiskSpace {
  freeBytes: number | null;
  low: boolean;
  lowBelowBytes: number;
  checkedAt: string;
}

/** `GET`/`POST /api/disk/free-up`: Free up space (old ticket copies, then packages of finished tickets). */
export interface FreeUp {
  state: "idle" | "running" | "done";
  phase: "removing" | "trimming" | null;
  reportOnly: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  bytesFreed: number;
  foldersRemoved: number;
  foldersTrimmed: number;
  error?: string;
  alreadyRunning?: boolean;
}

/** `GET /api/restart` and the `restart.updated` event. */
export interface RestartState {
  /** The restart holds new runs (backstop or Restart now). */
  pending: boolean;
  /** Work active now (runs, huddle helpers mid-turn, quick chat replies). */
  waiting: number;
  /** "quiet": waits for a moment with nothing running, holds nothing; "holding": holds new work; null: none wanted. */
  mode?: "quiet" | "holding" | null;
  /** When the restart was asked for (ISO). */
  since?: string | null;
  /** When a quiet wait turns into holding (ISO). */
  holdAt?: string | null;
}

/** Update now's state: `install` of `GET /api/version`, `POST /api/update` and the `update.updated` event. */
export interface UpdateInstall {
  /** "installed": swapped in, the board restarts once nothing is running; "failed": `error` says why, nothing changed. */
  state: "idle" | "downloading" | "checking" | "installed" | "upToDate" | "failed";
  /** This daemon's version. */
  from: string;
  /** The release being installed (null until known). */
  version: string | null;
  /** Plain words for "failed", ending "Nothing was changed.". */
  error: string | null;
  /** True only once the new version is swapped in. */
  changed: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  /** False when the board runs in the foreground (not as the background service): it doesn't restart by itself. */
  autoRestart?: boolean;
}

/** `GET /api/version`. */
export interface VersionInfo {
  version: string;
  latest: string | null;
  updateAvailable: boolean;
  url: string | null;
  install: UpdateInstall;
  /** Set when this daemon is the version the last update installed (at most 7 days ago): show "You're on v`to`" once per `at`. */
  justUpdated: { from: string; to: string; at: string } | null;
  /** The computer the board runs on: "mac" or "linux" (missing from an older daemon: a Mac). */
  host?: "mac" | "linux";
}
