// A run plan's segmented bar: one piece per step (dropped steps left out), green when done, blue for the step on now,
// grey to do; done pieces turn grey once the run is over. Shared by the board card, the Tasks tab rows, the ticket's
// Progress box at the top of its chat (its own row and its task rows).
import type { CSSProperties } from "react";
import type { ProgressLine } from "./runPlan";

/**
 * `line` comes from progressLine(). `compact` is the short bar of a one-line row (card, Tasks row): it grows with the
 * number of steps up to a share of the row, and its pieces shrink past that so it never overflows. Without it the bar
 * fills its container's width.
 */
export function PlanBar({ line, compact = false, className = "" }: { line: ProgressLine; compact?: boolean; className?: string }) {
  return (
    <span
      className={`plan-bar${compact ? " compact" : ""}${line.live ? "" : " ended"}${className ? ` ${className}` : ""}`}
      role="progressbar" aria-label="Plan progress" aria-valuemin={0} aria-valuemax={line.total} aria-valuenow={line.done} aria-valuetext={line.alt}
      style={{ "--plan-n": line.segs.length } as CSSProperties}
    >
      {line.segs.map((s, i) => <i key={i} className={s} />)}
    </span>
  );
}
