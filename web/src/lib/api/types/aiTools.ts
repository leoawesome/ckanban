import type { ProviderId } from "../../models";

/** The last update of one AI since the board started. */
export interface AiToolUpdate {
  /** "waiting": until no run of the board uses this AI (its files are replaced in place). */
  state: "waiting" | "updating" | "done" | "failed";
  from: string;
  /** The version being installed; for "done", the one the tool reports now. */
  to: string;
  /** How many runs it waits for. */
  waiting: number;
  /** Plain words for "failed". */
  error: string | null;
  /** Models that came with the update ("Grok 4.8"). */
  newModels: string[];
  startedAt: string;
  finishedAt: string | null;
}

/** One AI from `GET /api/ai-tools` and the `ai-tools.updated` event. */
export interface AiTool {
  id: ProviderId;
  name: string;
  installed: boolean;
  version: string | null;
  /** The newest version; null when it couldn't be found out (then never say it is up to date). */
  latest: string | null;
  updateAvailable: boolean;
  /** When `latest` was last found out (ISO). */
  checkedAt: string | null;
  managedBy: "own" | "npm" | "homebrew" | "app" | null;
  /** The app that updates it ("ChatGPT"), for `managedBy: "app"`. */
  app: string | null;
  update: AiToolUpdate | null;
}
