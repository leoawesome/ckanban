// The run plan's one progress line: the segmented bar, "Step 3 of 7" and the step worked on now ("5 of 7 done" and
// "N left open" once the run is over). Used on the board card and on each row of a feature's Tasks tab.
import { PlanBar } from "./PlanBar";
import type { ProgressLine } from "./runPlan";

export function PlanLine({ line, className = "" }: { line: ProgressLine; className?: string }) {
  const label = `Plan: ${line.alt}${line.text ? `, ${line.live ? "now " : ""}${line.text}` : ""}`;
  return (
    <span className={`plan-line${line.live ? "" : " ended"}${className ? ` ${className}` : ""}`} title={label}>
      <PlanBar line={line} compact />
      <b className="plan-count">{line.label}</b>
      {line.text && <span className="plan-step">{line.text}</span>}
    </span>
  );
}
