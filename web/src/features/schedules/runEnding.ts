// How a schedule's or automation's run ended, in the list of its runs. Pure: no React, no api.ts.
import type { RoutineRun } from "../../lib/api";

export type RunTone = "ok" | "ask" | "bad" | "work" | "calm";

/**
 * The word on the row. A run that didn't get through keeps its ending after its card was moved to Done, so the list
 * still tells: "Blocked, now Done".
 */
export function runEnding(run: Pick<RoutineRun, "status" | "outcome" | "running">): { text: string; tone: RunTone } {
  if (run.running) return { text: "Working", tone: "work" };
  const now = run.status === "done";
  const bad = { blocked: "Blocked", failed: "Failed", stopped: "Stopped" }[run.outcome as string];
  if (bad) return now ? { text: `${bad}, now Done`, tone: "calm" } : { text: bad, tone: "bad" };
  if (run.outcome === "needs_input") return now ? { text: "Needed you, now Done", tone: "calm" } : { text: "Needs you", tone: "ask" };
  // The card still waits for the user: the same words as in History (ticketBadge).
  if (run.outcome === "done" && run.status === "review") return { text: "Ready for review", tone: "ok" };
  if (now || run.outcome === "done") return { text: "Done", tone: "ok" };
  // It waits for a place to run or for a usage limit to reset.
  if (run.outcome === "limit" || run.status === "in_progress") return { text: "Waiting", tone: "calm" };
  return run.status === "review" ? { text: "Review", tone: "ask" } : { text: "Not started", tone: "calm" };
}

/** When it ran, in the reader's own time: "Thu, Dec 24, 09:30", with the year when it isn't this one. */
export function runTime(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const year = d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" as const };
  return d.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", ...year });
}
