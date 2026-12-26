import type { AutomationProposal, Loop, LoopInput, LoopPatch, LoopTest, Pass } from "../../../features/schedules/automationTypes";
import type { Status } from "../../../features/board/columns";
import type { JobState } from "../../../features/schedules/jobText";
import type { Outcome, TicketMode } from "./ticket";
import type { PlanUsed } from "./usage";
import type { BrowserPick } from "./browsers";
import type { ProviderId } from "../../models";

/** What the user did with a teammate card. */
export interface ScheduleDeleteCardState {
  state: "deleted" | "kept";
  at: string;
  /** The schedule's name when it was deleted. */
  name?: string;
  /** The schedule it deleted (another card for the same schedule names it from here once it is gone). */
  scheduleId?: string;
}

export type { AutomationProposal, Loop, LoopColumn, LoopInput, LoopPatch, LoopSeenItem, LoopTest, Pass } from "../../../features/schedules/automationTypes";

export interface Schedule {
  id: string;
  name: string;
  title: string;
  body: string;
  mode: TicketMode;
  cron: string;
  enabled: boolean;
  skipIfRunning: boolean;
  /** Tags every ticket it creates gets. */
  tags?: string[];
  createdAt: string;
  updatedAt: string;
  lastFiredAt: string | null;
  nextRunAt: string | null;
  lastError: string | null;
  /** Plain-English cron, e.g. "Weekdays at 09:00". */
  summary: string;
  /** Its previous ticket is still queued or running. */
  active: boolean;
  /** Quiet when nothing needs the user: runs that find nothing are removed, leaving a line in the history. */
  quiet?: boolean;
  /** The teammate (its @handle without @) that runs it, with its own prompt, AI, model and effort; null: an AI below. */
  teammate?: string | null;
  /** The AI its runs use when no teammate is set; null: Claude. */
  provider?: ProviderId | null;
  /** Model for its runs, in its AI's names (e.g. "sonnet"); null: the AI's (for Claude the board's) default. */
  model?: string | null;
  /** That AI's effort; null: the AI's default. */
  effort?: string | null;
  /** The teammate it names no longer exists, so it doesn't run (list only). */
  teammateGone?: boolean;
  /** The newest run's model: the full version it really used. */
  lastModel?: string;
  /** Set when the newest run failed because Claude no longer offers this schedule's model. */
  modelGone?: string;
  /** The feature (main ticket or one of its groups) each run goes into as a task; null: each run gets its own card. */
  partOf?: string | null;
  /** That ticket's title (null: it no longer exists). */
  partOfTitle?: string | null;
  /** The browsers every ticket it creates gets as its own pick (a ticket's `browsers`); null: the board's choice. */
  browsers?: BrowserPick[] | null;
  /** What it spent over the last 7 days, in USD (list only). */
  spend7dUsd?: number;
  /** The same as plan % at the recent rate (an estimate); null: no window history. */
  spend7dPlan?: PlanUsed | null;
  /** Quiet checks per local day, newest first (list only). */
  quietPerDay?: { day: string; count: number }[];
  /** Paused only, from its last "paused" edit (list only): when, and by the user or Claude in a ticket (title null: deleted). */
  pausedAt?: string;
  /** board: set when the ticket is on another board. */
  pausedBy?: "user" | { ticketId: string; title: string | null; board?: string };
}

/** A schedule or automation in a list: two boards can hold the same id, so an item is its board and its id. */
export interface BoardItem { board: string; id: string }
export type ScheduleListRow = Pick<Schedule, "id" | "name" | "summary" | "enabled" | "active" | "lastError" | "cron" | "nextRunAt" | "lastFiredAt">;
export type LoopListRow = Pick<Loop, "id" | "name" | "enabled" | "state" | "lastError" | "everyMinutes" | "lastCheckedAt" | "problems">;
/** One board in an all-boards list. error: its files can't be read (the other boards still answer). */
export interface BoardCount { slug: string; name: string; total: number; finished: number; batch: string | null; error?: string }
export interface AllBoards<T> { boards: BoardCount[]; rows: (T & { board: string })[]; offset: number; total: number; finished: number }

/** What a one-time scheduled job does when it runs (src/schedules/jobs.ts). */
export type JobAction =
  | { kind: "ticket"; title: string; body: string; mode: TicketMode }
  | { kind: "command"; command: string; timeoutSec?: number; ifLate?: "skip" | "run" }
  | { kind: "reminder"; text: string };

export type { JobState } from "../../../features/schedules/jobText";

export interface JobResult {
  ticketId?: string;
  exitCode?: number | null;
  durationMs?: number;
  output?: string;
  timedOut?: boolean;
  message?: string;
}

/** Runs once at `at`: starts a ticket, runs a command, or reminds the user in a chat of the Chat page. sourceTicketId: the ticket whose run scheduled it (null: the user). */
export interface Job {
  id: string;
  name: string;
  at: string;
  action: JobAction;
  state: JobState;
  sourceTicketId: string | null;
  /** A reminder's chat: the teammate's id, and its name when it was set. */
  chat?: { bot: string; name: string };
  /** The scheduling ticket's title (saved with the job, so it stays once that ticket is deleted). */
  sourceTicketTitle?: string;
  /** In views: the scheduling ticket was deleted since (the job still runs at its time). */
  sourceGone?: boolean;
  /** In page rows: the titles, by id, of the tickets this job names that still exist. */
  tickets?: Record<string, string>;
  /** The last change, cancel or run now, when a board run (not the user) made it. */
  changedBy?: { ticketId: string; action: "changed" | "cancelled" | "run now"; at: string };
  createdAt: string;
  updatedAt: string;
  firedAt: string | null;
  result: JobResult | null;
}

export type ScheduleInput = Pick<Schedule, "name" | "title" | "body" | "mode" | "cron" | "skipIfRunning" | "tags" | "quiet" | "model" | "partOf" | "browsers"
  | "teammate" | "provider" | "effort">;

export type ScheduleTrigger = "schedule" | "missed" | "manual";

export type ScheduleHistoryItem = { at: string } & (
  /** note (fired): why the run went somewhere else than set, e.g. its feature is gone so it got its own card. */
  | { kind: "fired" | "skipped"; trigger: ScheduleTrigger; ticketId: string | null; note?: string }
  | { kind: "error"; trigger: ScheduleTrigger; message: string }
  /** A quiet run found nothing: the board removed its ticket. */
  | { kind: "quiet"; ticketId: string; summary: string; costUsd: number }
  /** by: who changed it (a ticket = Claude in that ticket's run). previous: old title/prompt/cron. */
  | {
      kind: "edited"; action: "created" | "updated" | "paused" | "resumed"; fields: string[];
      by: "user" | { ticketId: string; board?: string }; previous?: { title?: string; body?: string; cron?: string; browsers?: string };
    }
) & { ticket: { id: string; title: string; status: Status; outcome: Outcome; running: boolean } | null };

/** One ticket a schedule or an automation made, as its list of runs shows it. */
export interface RoutineRun {
  id: string; title: string; status: Status; createdAt: string; outcome: Outcome; running: boolean;
  /** What the run last said, one plain line; null while it works or when it said nothing. An AI's words: show as text. */
  result: string | null;
}

export interface CronPreview {
  valid: boolean;
  error: string | null;
  summary: string | null;
  next: string[];
}
