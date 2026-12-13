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

/** One piece of the segmented bar: done (green), the step on now (blue) or still to do (grey). */
export type PlanSeg = "done" | "doing" | "todo";

export interface ProgressLine {
  done: number;
  /** Steps not dropped. */
  total: number;
  /** 0-100, for the bar. */
  pct: number;
  /** "3 of 6": steps done out of all. */
  count: string;
  /** The step on now, counted from 1 (the last step once all are done). */
  step: number;
  /** "Step 3 of 7" while the run works, "5 of 7 done" after it. */
  label: string;
  /** "3 of 7": the label's short form for a phone ("5 of 7 done" after the run). */
  short: string;
  /** The bar's pieces, one per step not dropped; no piece is "doing" once the run is over. */
  segs: PlanSeg[];
  /** The bar's text alternative: "3 of 7 steps done". */
  alt: string;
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
  const step = current ? kept.indexOf(current) + 1 : total;
  const segs: PlanSeg[] = kept.map((i) => i.state === "done" ? "done" : live && i === current ? "doing" : "todo");
  return {
    done, total, pct: Math.round((done / total) * 100), count: `${done} of ${total}`,
    step, label: live ? `Step ${step} of ${total}` : `${done} of ${total} done`, short: live ? `${step} of ${total}` : `${done} of ${total} done`,
    segs, alt: `${done} of ${total} steps done`, text, live, left: live ? 0 : open,
  };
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

/** The dropdown's footer: "2 of 7 done · 1 step added during the run". */
export function planFoot(plan: PlanLike): string {
  const kept = plan.items.filter((i) => i.state !== "dropped");
  const done = kept.filter((i) => i.state === "done").length;
  const added = plan.items.filter((i) => i.added).length;
  return `${done} of ${kept.length} done${added ? ` · ${added} step${added === 1 ? "" : "s"} added during the run` : ""}`;
}

/** "just now", "2 min ago", "3 h ago", "2 d ago" ("" for a bad time). */
export function ago(at: string, now: number): string {
  const ms = now - Date.parse(at);
  if (!Number.isFinite(ms)) return "";
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}

/** "updated just now", "updated 2 min ago", "updated 3 h ago", "updated 2 d ago". */
export function planAge(at: string, now: number): string {
  const a = ago(at, now);
  return a && `updated ${a}`;
}

/** The phone's short age: "now", "2m", "3h", "2d". */
export function shortAge(at: string, now: number): string {
  const a = ago(at, now);
  return a === "just now" ? "now" : a.replace(/ (min|h|d) ago$/, (_, u: string) => u === "min" ? "m" : u);
}
