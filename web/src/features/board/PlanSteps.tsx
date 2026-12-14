// A run plan's full list: each step with its mark (check when done, blue dot for the one on now, dashed when dropped),
// "now", "added" (put in during the run) and "left open" (unticked once the run is over), and how long each step took
// (ticking on the step on now), with "slowest" on the longest one and, for a step of a minute or more, where its time
// went: the model thinking and writing or its tools (builds, tests, commands...), biggest first. The ticket's plan
// dropdown shows it; the feature chat's "Working now" panel and the unfolding Tasks rows reuse it.
import { CheckIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { planRows, SPLIT_MIN_MS, stepDuration, stepTimes, type PlanLike, type RunToolsLike, type StepTime } from "./runPlan";

/** `live`: the run still works (planLive()); after it, unticked steps read "left open". `tools`: the ticket's
 *  runTools (the live step's split); `endedAt`: when the run ended, for a step left on. */
export function PlanSteps({ plan, live, className = "", id, tools, endedAt }: {
  plan: PlanLike; live: boolean; className?: string; id?: string; tools?: RunToolsLike | null; endedAt?: string | null;
}) {
  const ticking = live && plan.items.some((i) => i.state === "doing" && i.startedAt);
  const now = useNow(ticking ? "second" : false);
  const times = stepTimes(plan, live, ticking ? now : Date.now(), tools, endedAt);
  return (
    <ol id={id} className={`plan-steps${live ? "" : " ended"}${className ? ` ${className}` : ""}`}>
      {planRows(plan, live).map((r, i) => {
        const t = times[i];
        return (
          <li key={i} className={`plan-step-row ${r.kind}`}>
            <span className="plan-mark" aria-hidden>{r.kind === "done" && <CheckIcon size={12} />}</span>
            <span className="plan-step-body">
              <span className="plan-step-text">
                <span className="sr-only">{SR[r.kind]}</span>
                {r.text}
                {r.kind === "doing" && <span className="plan-tag">now</span>}
                {r.added && <span className="plan-tag added">added</span>}
                {r.kind === "open" && <span className="plan-tag open">left open</span>}
                {t?.slowest && <span className="plan-tag slow">slowest</span>}
              </span>
              {t && <Split t={t} />}
            </span>
            {t && <span className="plan-step-time">{t.live && <span className="sr-only">running for </span>}{stepDuration(t.ms, t.live)}</span>}
          </li>
        );
      })}
    </ol>
  );
}

/** Where a step's time went, biggest first (at most 3 parts), the biggest in bold; none for short steps. */
function Split({ t }: { t: StepTime }) {
  if (t.ms < SPLIT_MIN_MS || !t.parts.length) return null;
  const parts = t.parts.slice(0, 3);
  return (
    <span className="plan-step-split">
      {parts.map((p, i) => (
        <span key={p.kind}>
          {i > 0 && <span aria-hidden> · </span>}
          {i === 0 ? <b>{p.label} {stepDuration(p.ms)}</b> : `${p.label} ${stepDuration(p.ms)}`}
        </span>
      ))}
    </span>
  );
}

/** What a screen reader hears before each step (the mark and strike-through say it on screen). */
const SR = { done: "Done: ", doing: "Working on: ", todo: "To do: ", dropped: "Dropped: ", open: "Not done: " } as const;
