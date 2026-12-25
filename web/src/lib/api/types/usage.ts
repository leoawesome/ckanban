/** One huddle a teammate or template took part in (src/huddle/huddle-usage.ts). */
export interface UsageHuddle {
  board: string;
  huddle: string;
  ticket: string;
  title: string | null;
  at: string;
  costUsd: number;
}

export interface TeamUsage {
  huddles: number;
  lastUsed: string | null;
  costUsd: number;
  /** Newest first. */
  recent: UsageHuddle[];
}

// ---------- plan % (rust/board/crates/sessions/src/extras/plan.rs) ----------

/** The plan's two windows: the 5-hour one and the weekly one. */
export type PlanWindowKind = "fiveHour" | "week";

/** Plan % per window, in percent of that window (0-100+); null: not known (no window history yet). */
export type PlanPct = Record<PlanWindowKind, number | null>;

/**
 * Plan % keyed by plan, so a second plan can sit next to Claude's later. Today only `claude`. Each number is the
 * ticket's (or huddle's) share of the plan, added up over every window it ran in.
 */
export type PlanUsed = { claude: PlanPct } & Partial<Record<string, PlanPct>>;

/** One window kind of a ticket's Usage tab (GET .../tickets/:id/usage → plans.claude.fiveHour / .week). */
export interface PlanShareDetail {
  /** Its share of the window going on now (null: no current window known). */
  now: number | null;
  /** Every window added up, huddle helpers and side calls included (null: ran only in windows with no numbers). */
  total: number | null;
  /** The huddle helpers' part of `total` (the "Huddle helpers" row). */
  helpers: number;
  /** The window going on now, as the plan check last saw it. */
  window: { utilization: number; resetsAt: string; seenAt: string } | null;
  /** % of this window per dollar at the recent rate (null: no history), for "about X% of your 5-hour window". */
  pctPerUsd: number | null;
}

/** GET /api/plan: the header's numbers. */
export interface PlanTotals {
  plans: {
    claude: Record<PlanWindowKind, { utilization: number | null; resetsAt: string | null; pctPerUsd: number | null }>;
  } & Partial<Record<string, Record<PlanWindowKind, { utilization: number | null; resetsAt: string | null; pctPerUsd: number | null }>>>;
  /** Tickets working now. */
  working: number;
  fetchedAt: string | null;
  /** Until when Claude tickets wait for a limit, over every account (null: they don't). Missing from an older server. */
  fullUntil?: string | null;
  /** "Use extra credit" is on: only new tickets wait, work already going goes on. */
  credit?: boolean;
  /** The plan check failed (numbers may be missing or `stale`). */
  error?: string;
  stale?: boolean;
}
