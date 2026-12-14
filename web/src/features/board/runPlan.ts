// A run's live plan (the `set_plan` tool): the progress line on the card and the Tasks tab, and the list on the ticket.
// No imports from ./api (plain types only), so tests run without the browser.
/** Tool time by kind, in ms (see rust/board/crates/runloop/src/runloop/tool_time.rs). */
export type ToolMs = Partial<Record<string, number>>;
interface PlanItemLike {
  text: string; state: string; added?: boolean;
  /** When the step first turned doing (or the previous step ended), and when it was ticked done or dropped. */
  startedAt?: string; endedAt?: string;
  /** The run's tool time when the step started; what its tools took once it ended. */
  toolsAt?: ToolMs; tools?: ToolMs;
}
export interface PlanLike { items: PlanItemLike[]; at: string; runStartedAt?: string | null }
/** The ticket's `runTools`: the run's tool time so far, and the call on now. */
export interface RunToolsLike { run: string | null; ms: ToolMs; open: { kind: string; since: string } | null }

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

/** What each kind of tool time is called on screen. */
export const TOOL_WORDS: Record<string, string> = {
  thinking: "Thinking", build: "Builds", tests: "Tests", shell: "Commands", browser: "Browser",
  device: "Waiting for a device", helpers: "Helpers", other: "Other tools",
};

/** One part of a step's time: the model ("thinking") or one kind of tool. */
export interface TimePart { kind: string; label: string; ms: number }

/** A step's time: how long it took (still ticking when live), the biggest parts of it, and whether it was the slowest. */
export interface StepTime { ms: number; live: boolean; parts: TimePart[]; slowest: boolean }

/** A split is shown only for steps at least this long: a short step's parts say little. */
export const SPLIT_MIN_MS = 60_000;

/**
 * Each step's time, in list order (null for a step with none: not started, dropped before it started, or ticked done
 * together with the step before it). A step on
 * now ticks up to `now` while live; after the run, a step left on counts to `endedAt` (when the run ended) if known.
 * The split takes the step's tool time by kind and gives the rest to the model; `tools` (the ticket's runTools) adds
 * the live step's calls so far. "slowest" marks the longest step when two or more have a time.
 */
export function stepTimes(plan: PlanLike, live: boolean, now: number, tools?: RunToolsLike | null, endedAt?: string | null): (StepTime | null)[] {
  const ownTools = tools && (tools.run ?? null) === (plan.runStartedAt ?? null) ? tools : null;
  const out = plan.items.map((i): StepTime | null => {
    if (!i.startedAt) return null;
    const start = Date.parse(i.startedAt);
    let end: number;
    let used: ToolMs | undefined;
    const on = !i.endedAt;
    if (i.endedAt) {
      // Ticked done in the same call as the step before it: its time can't be told apart, it is in that step's.
      if (i.endedAt === i.startedAt) return null;
      end = Date.parse(i.endedAt);
      used = i.tools;
    } else if (i.state === "doing" && live) {
      end = now;
      if (i.toolsAt && ownTools) {
        used = {};
        for (const [k, v] of Object.entries(ownTools.ms)) used[k] = (v ?? 0) - (i.toolsAt[k] ?? 0);
        if (ownTools.open) {
          const since = Math.max(Date.parse(ownTools.open.since), start);
          if (Number.isFinite(since)) used[ownTools.open.kind] = (used[ownTools.open.kind] ?? 0) + Math.max(0, now - since);
        }
      }
    } else if (endedAt && i.state === "doing") {
      end = Date.parse(endedAt);
    } else return null;
    const ms = end - start;
    if (!Number.isFinite(ms) || ms < 0) return null;
    return { ms, live: on && live, parts: used ? split(ms, used) : [], slowest: false };
  });
  const timed = out.filter((t): t is StepTime => !!t);
  if (timed.length >= 2) {
    const top = timed.reduce((a, b) => (b.ms > a.ms ? b : a));
    if (top.ms >= 1000) top.slowest = true;
  }
  return out;
}

/** A step of `ms` split into its tool kinds and the rest (the model), biggest first, parts under a second left out. */
function split(ms: number, used: ToolMs): TimePart[] {
  const parts: TimePart[] = [];
  let toolMs = 0;
  for (const [k, v] of Object.entries(used)) {
    const n = Math.min(Math.max(0, v ?? 0), ms);
    toolMs += n;
    parts.push({ kind: k, label: TOOL_WORDS[k] ?? TOOL_WORDS.other, ms: n });
  }
  parts.push({ kind: "thinking", label: TOOL_WORDS.thinking, ms: Math.max(0, ms - toolMs) });
  return parts.filter((p) => p.ms >= 1000).sort((a, b) => b.ms - a.ms);
}

/** A step's time in short words: "42s", "12m", "1h 5m"; `fine` adds the seconds under an hour ("12m 05s"), for the
 *  step that is still ticking. */
export function stepDuration(ms: number, fine = false): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return fine ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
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
