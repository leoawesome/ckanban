// Dreaming: the nightly run that improves what the teammates know, one day at a time (contracts/api.md, "Dreaming").
import type { Status } from "../../../features/board/columns";

export interface DreamingState {
  settings: { at: string; boards: { slug: string; name: string; on: boolean; suggest?: boolean }[] };
  running: { at: string; step: DreamStep } | null;
  /** Null while no board is on. */
  nextAt: string | null;
  /** Why a night that is due isn't running; null when none is due or one runs. */
  waiting: "restart" | "soon" | "failed" | null;
  /** The newest date with a day, null when there is none. */
  latest: string | null;
  /** The nights of the last `days` days. `ai` null: no night used one; `weekPercent` null: that AI's share isn't known. */
  used: { days: number; nights: number; ai: string | null; weekPercent: number | null; costUsd: number | null };
}
export type DreamStep = "reading" | "reviewing" | "changing" | "suggesting";
export type DreamNightState = "running" | "done" | "nothing" | "idle" | "failed";

export interface DreamNight {
  at: string;
  endedAt: string | null;
  state: DreamNightState;
  error: { code: "limit" | "stopped" | "no_ai" | "failed"; text: string } | null;
  messages: number;
  boardsRead: number;
  weekPercent: number | null;
  costUsd: number | null;
  /** What it did for Suggested work, with a cost of its own; missing when that is off everywhere. */
  suggestions?: { boards: number; offered: number; error: { code: string; text: string } | null; ai: string | null; weekPercent: number | null; costUsd: number | null };
}

/** An idea a run left alone, checked by the night and offered on the board. */
export interface Suggestion {
  id: string;
  title: string;
  why: string;
  size: "Small" | "Medium" | "Large";
  at: string;
  from: { ticketId: string; title: string };
}
/** `started` of `offered` since `since` (null: none was offered yet). */
export interface Suggestions {
  on: boolean;
  items: Suggestion[];
  started: number;
  offered: number;
  since: string | null;
}

export interface DreamChange {
  id: string;
  kind: "rule" | "fact" | "file" | "teammate" | "snippet" | "squad" | "skill" | "schedule" | "automation" | "alert";
  action: "added" | "edited" | "removed" | "paused" | "hidden";
  target: string | null;
  title: string;
  before: string | null;
  after: string | null;
  why: string;
  /** `ticketId` null: that ticket is gone. */
  sources: { slug: string; ticketId: string | null; title: string }[];
  /** Whether Undo (or, once undone, Redo) can be used now; when not, `stuck` says why. */
  undo: boolean;
  undoneAt: string | null;
  stuck: string | null;
}

export interface DreamBoard {
  /** Null: what all boards share. */
  slug: string | null;
  name: string;
  /** Colleagues share the project, so its files were left alone. */
  shared: boolean;
  changes: DreamChange[];
  tickets: { slug: string; ticketId: string; title: string; why: string; status: Status | null }[];
  noticed: { id: string; text: string; times: number; days: number }[];
  turnedDown: { id: string; title: string; why: string; by: "proof" | "help" | "both" | "board" }[];
}

export interface DreamDay {
  date: string;
  older: string | null;
  newer: string | null;
  state: DreamNightState;
  nights: DreamNight[];
  boards: DreamBoard[];
  quietBoards: number;
}
