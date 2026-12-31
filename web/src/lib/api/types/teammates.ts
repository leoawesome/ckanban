import type { ProviderId } from "../../models";

/** One row of `GET /api/profiles/:slug/teammates` (contracts/api.md "One list of teammates"), the parts the page uses. */
export interface BoardTeammate {
  botId?: string;
  handle?: string;
  eligibleDefault?: boolean;
  outsideJobs?: { can: boolean; why: string | null };
  /** Permanent ID for saved bots. */
  name: string;
  /** Its plain name ("Claude", "QA lead"). */
  label: string;
  does: string | null;
  runsOn: { ai: ProviderId; aiName: string; model: string | null; effort: string | null; modelLabel: string | null };
  /** The AI whose own teammate it is; null: one the user made. */
  aiOf: ProviderId | null;
  isDefault: boolean;
  shared?: boolean;
  /** The board its chat on the Chat page happens on; null: none. */
  homeBoard?: { slug: string; name: string } | null;
  /** It can work now; if not, till when it rests (when known) and why. */
  canWork: boolean;
  restsTill: string | null;
  why: string | null;
}

/** `default`: who new tickets start with; null before the board has teammates. */
export interface BoardTeammates {
  defaultProblem?: string | null;
  /** `now`: the teammate a setting saved under this name means; null: nobody any more. An older server doesn't say. */
  /** `deleted`: only its old work names it now, with a "Deleted" mark. */
  legacyOwners?: { name: string; handle?: string; label: string; hidden: boolean; deleted?: boolean; now?: string | null }[];
  coreAgent?: string | null;
  coreRevision?: number;
  boardOverride?: string | null;
  default: string | null;
  teammates: BoardTeammate[];
  /** The board's jobs, alerts and small first. */
  jobs?: TeammateJob[];
}

/** A background job: `alerts`, `small`, or `schedule:<id>`. `off`: why nobody does it (null: somebody does). */
export interface TeammateJob {
  id: string;
  kind: "alerts" | "small" | "schedule";
  title: string;
  note?: string;
  scope: string;
  off: string | null;
  /** In the board's list: who does it. */
  who?: string | null;
  enabled?: boolean;
  named?: boolean;
}
