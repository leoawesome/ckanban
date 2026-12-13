// A run plan's full list: each step with its mark (check when done, blue dot for the one on now, dashed when dropped),
// "now", "added" (put in during the run) and "left open" (unticked once the run is over). The ticket's plan dropdown
// shows it; the feature chat's "Working now" panel and the unfolding Tasks rows reuse it.
import { CheckIcon } from "../../components/icons";
import { planRows, type PlanLike } from "./runPlan";

/** `live`: the run still works (planLive()); after it, unticked steps read "left open". */
export function PlanSteps({ plan, live, className = "", id }: { plan: PlanLike; live: boolean; className?: string; id?: string }) {
  return (
    <ol id={id} className={`plan-steps${live ? "" : " ended"}${className ? ` ${className}` : ""}`}>
      {planRows(plan, live).map((r, i) => (
        <li key={i} className={`plan-step-row ${r.kind}`}>
          <span className="plan-mark" aria-hidden>{r.kind === "done" && <CheckIcon size={12} />}</span>
          <span className="plan-step-text">
            <span className="sr-only">{SR[r.kind]}</span>
            {r.text}
            {r.kind === "doing" && <span className="plan-tag">now</span>}
            {r.added && <span className="plan-tag added">added</span>}
            {r.kind === "open" && <span className="plan-tag open">left open</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** What a screen reader hears before each step (the mark and strike-through say it on screen). */
const SR = { done: "Done: ", doing: "Working on: ", todo: "To do: ", dropped: "Dropped: ", open: "Not done: " } as const;
