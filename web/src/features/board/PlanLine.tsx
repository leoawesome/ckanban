// The run plan's one progress line: a short bar, "3 of 6" and the step worked on now ("N left open" once the run is
// over). Used on the board card and on each row of a feature's Tasks tab.
import type { ProgressLine } from "./runPlan";

export function PlanLine({ line, className = "" }: { line: ProgressLine; className?: string }) {
  const label = `Plan: ${line.count} done${line.text ? `, ${line.text}` : ""}`;
  return (
    <span className={`plan-line${line.live ? "" : " ended"}${className ? ` ${className}` : ""}`} title={label}>
      <span className="plan-bar" role="progressbar" aria-label="Plan progress" aria-valuemin={0} aria-valuemax={line.total} aria-valuenow={line.done}>
        <i style={{ transform: `scaleX(${line.pct / 100})` }} />
      </span>
      <b className="plan-count">{line.count}</b>
      {line.text && <span className="plan-step">{line.text}</span>}
    </span>
  );
}
