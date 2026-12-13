// The opened ticket's run plan, above the chat: every step with its state (done, worked on now, added later, dropped),
// "updated N min ago" and the progress bar. Open on desktop, folded on phone behind a "Plan" row; after the run it
// stays, greyed, with unticked steps marked "left open".
import { useState } from "react";
import type { Ticket } from "../../lib/api";
import { CheckIcon, ChevronRightIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { planAge, planLive, planRows, progressLine } from "../board/runPlan";

export function RunPlanList({ ticket, working }: { ticket: Ticket; working: boolean }) {
  const phone = usePhone();
  // Desktop opens it, a phone folds it; the user's tap wins until the ticket changes (the caller keys it on the id).
  const [choice, setChoice] = useState<boolean | null>(null);
  const plan = ticket.runPlan ?? null;
  const live = !!plan && planLive(ticket, plan, working);
  const now = useNow(!!plan);
  const line = progressLine(plan, live);
  if (!plan || !line) return null;
  const open = choice ?? !phone;
  const rows = planRows(plan, live);
  return (
    <section className={`run-plan${live ? "" : " ended"}${open ? " open" : ""}`} aria-label="Plan">
      <button type="button" className="run-plan-head" aria-expanded={open} onClick={() => setChoice(!open)}>
        <ChevronRightIcon size={12} className="run-plan-chev" aria-hidden />
        <b>Plan</b>
        <span className="plan-bar" aria-hidden><i style={{ transform: `scaleX(${line.pct / 100})` }} /></span>
        <span className="run-plan-count">{phone ? line.count : `${line.count} done`}{!live && line.left > 0 ? ` · ${line.left} left open` : ""}</span>
        <span className="run-plan-when">{phone ? planAge(plan.at, now).replace(/^updated /, "") : planAge(plan.at, now)}</span>
      </button>
      {open && (
        <ul className="run-plan-items">
          {rows.map((r, i) => (
            <li key={i} className={`run-plan-item ${r.kind}`}>
              <span className="run-plan-mark" aria-hidden>{r.kind === "done" && <CheckIcon size={12} />}</span>
              <span className="run-plan-text">
                <span className="sr-only">{SR[r.kind]}</span>
                {r.text}
                {r.added && <span className="run-plan-tag">added</span>}
                {r.kind === "open" && <span className="run-plan-tag open">left open</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** What a screen reader hears before each step (the mark and strike-through say it on screen). */
const SR = { done: "Done: ", doing: "Working on: ", todo: "To do: ", dropped: "Dropped: ", open: "" } as const;
