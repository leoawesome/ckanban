// A run's live plan (the `set_plan` tool): the progress line on the card and the Tasks tab, and the list on the ticket.
// No imports from ./api (plain types only), so tests run without the browser.
interface PlanItemLike { text: string; state: string; added?: boolean }
export interface PlanLike { items: PlanItemLike[]; at: string; runStartedAt?: string | null }

/**
 * The plan belongs to a run that works now: the ticket's own run works (the card note's test) and the plan was written
 * in this run, not left by an earlier one before the new run made its own.
 */
export function planLive(t: { runStartedAt?: string | null }, plan: PlanLike, ownWorking: boolean): boolean {
  if (!ownWorking) return false;
  if (!t.runStartedAt) return true;
  const from = plan.runStartedAt ?? plan.at;
  return from >= t.runStartedAt;
}

export interface ProgressLine {
  done: number;
  /** Steps not dropped. */
  total: number;
  /** 0-100, for the bar. */
  pct: number;
  /** "3 of 6". */
  count: string;
  /** While live: the step being worked on (the doing one, else the first to-do), "All done" when none is left.
   *  After the run: "N left open", or "" when every step got done. */
  text: string;
  live: boolean;
  /** Steps not ticked (to-do and doing) once the run is over; 0 while live. */
  left: number;
}

/** The one-line summary of a plan, or null with no plan (or only dropped steps). */
export function progressLine(plan: PlanLike | null | undefined, live: boolean): ProgressLine | null {
  if (!plan) return null;
  const kept = plan.items.filter((i) => i.state !== "dropped");
  if (!kept.length) return null;
  const done = kept.filter((i) => i.state === "done").length;
  const total = kept.length;
  const open = total - done;
  const current = kept.find((i) => i.state === "doing") ?? kept.find((i) => i.state === "todo");
  const text = live ? (current?.text ?? "All done") : open > 0 ? `${open} left open` : "";
  return { done, total, pct: Math.round((done / total) * 100), count: `${done} of ${total}`, text, live, left: live ? 0 : open };
}

/** How the opened ticket draws a step: done, the one worked on now, dropped, or still to do ("left open" once over). */
export type PlanRowKind = "done" | "doing" | "dropped" | "todo" | "open";
export function planRows(plan: PlanLike, live: boolean): { text: string; kind: PlanRowKind; added: boolean }[] {
  return plan.items.map((i) => {
    const kind: PlanRowKind = i.state === "done" ? "done" : i.state === "dropped" ? "dropped"
      : !live ? "open" : i.state === "doing" ? "doing" : "todo";
    return { text: i.text, kind, added: !!i.added };
  });
}

/** "updated just now", "updated 2 min ago", "updated 3 h ago", "updated 2 d ago". */
export function planAge(at: string, now: number): string {
  const ms = now - Date.parse(at);
  if (!Number.isFinite(ms)) return "";
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return "updated just now";
  if (m < 60) return `updated ${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `updated ${h} h ago` : `updated ${Math.floor(h / 24)} d ago`;
}
