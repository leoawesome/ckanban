import { useState } from "react";
import { api, type Ticket } from "../../lib/api";
import { checkInsText, complete, planDone, waitPhrase } from "./planText";

export { planDone };

const STATE_LABEL: Record<string, [string, string]> = {
  running: ["Running", "running"],
  finishing: ["Final check", "running"],
  paused: ["Paused", "stopped"],
  stuck: ["Stuck", "blocked"],
  done: ["Done", "ok"],
};

const stateOf = (plan: Ticket["plan"]): [string, string] => plan ? STATE_LABEL[plan.state] ?? [plan.state, "stopped"] : ["Not started", "stopped"];

/** What "Your teammate checked in 3 times" counts. */
export const CHECK_INS = "Times the plan asked your teammate to decide something";

/** Every task of a main ticket is done: a muted "Plan finished · 5 of 5" (no count under the status, which has it) and an Add more tasks link. The board moves a
 * finished plan's ticket to Review, so it ends like every ticket, with Mark done: the ticket panel shows its own Mark
 * done button; the Tasks tab passes onMarkDone for the same button there (shown only while the ticket is in Review). */
export function PlanFinished({ ticket, total, onMarkDone, onAddMore }: {
  ticket: Ticket;
  total?: number;
  onMarkDone?: () => void;
  onAddMore: () => void;
}) {
  return (
    <div className="plan-finished" role="status">
      <span className="plan-finished-line">Plan finished{total !== undefined && ` · ${total} of ${total}`}</span>
      {onMarkDone && ticket.status === "review" && <button className="btn primary small" onClick={onMarkDone}>Mark done</button>}
      <button className="link-btn plan-add-more" onClick={onAddMore} title="Ask your teammate in the chat for more tasks">Add more tasks</button>
    </div>
  );
}

/** Start, Pause, or Resume with Mark plan done: what the plan can do now. */
export function PlanActions({ slug, ticket, onError }: { slug: string; ticket: Ticket; onError: (m: string) => void }) {
  const [busy, setBusy] = useState(false);
  const plan = ticket.plan ?? null;
  const act = async (action: "start" | "pause" | "resume" | "done") => {
    setBusy(true);
    try {
      await api.plan(slug, ticket.id, action);
    } catch (e: any) {
      onError(e.message);
    } finally {
      setBusy(false);
    }
  };
  if (!plan || plan.state === "done") {
    return (
      <button className="btn primary small" disabled={busy}
        title="Its tasks run in order on their own; your teammate is woken only when one needs a decision"
        onClick={() => act("start")}>Start plan</button>
    );
  }
  if (!planHeld(plan)) return <button className="btn small" disabled={busy} onClick={() => act("pause")}>Pause</button>;
  return (
    <>
      <button className="btn primary small" disabled={busy} onClick={() => act("resume")}>Resume plan</button>
      <button className="btn small" disabled={busy} title="Close the plan as it is, without waking your teammate"
        onClick={() => act("done")}>Mark plan done</button>
    </>
  );
}

/** Paused or stuck: two buttons instead of one. */
export const planHeld = (plan: Ticket["plan"]) => plan?.state === "paused" || plan?.state === "stuck";

/** The plan's state as a coloured word. */
export function PlanState({ plan }: { plan: Ticket["plan"] }) {
  const [label, tone] = stateOf(plan);
  return <span className={`plan-state ${tone}`}>{label}</span>;
}

/** Why a plan is stuck: the tasks only the user can move on, each with Open, and the reason. */
export function PlanStuck({ plan, tasks, onOpenTicket }: { plan: Ticket["plan"]; tasks: Ticket[]; onOpenTicket: (id: string) => void }) {
  if (plan?.state !== "stuck") return null;
  // Tasks only the user can move on (questions, a proposal, Planning): what a stuck plan waits for.
  const waiting = tasks.filter((c) => c.userWait && !complete(c) && !c.running && c.status !== "in_progress");
  return (
    <>
      {waiting.length > 0 && (
        <div className="plan-waiting" role="status">
          {waiting.map((c) => (
            <div key={c.id} className="plan-waiting-row">
              <span>Waiting on you: <b>{c.title}</b> {waitPhrase(c.userWait!)}</span>
              <button className="btn primary small" onClick={() => onOpenTicket(c.id)}>Open</button>
            </div>
          ))}
        </div>
      )}
      {plan.reason && <p className="field-help plan-reason">{plan.reason}</p>}
    </>
  );
}

/** A plan's state and buttons on their own, where no feature status stands above the task list (a group's Tasks tab, or
 *  a status that didn't load). With one, StatusBlock.tsx puts the same parts around its count and bar. */
export function PlanControls({ slug, ticket, tasks, onOpenTicket, onError, onMarkDone, onAddMore }: {
  slug: string;
  ticket: Ticket;
  /** The tasks under it (tasksUnder): nested groups' tasks counted once, the groups themselves not. */
  tasks: Ticket[];
  onOpenTicket: (id: string) => void;
  onError: (m: string) => void;
  onMarkDone?: () => void;
  onAddMore: () => void;
}) {
  const plan = ticket.plan ?? null;
  const { finished, done, total } = planDone(tasks);
  return (
    <section className="plan-panel">
      {finished ? (
        <PlanFinished ticket={ticket} total={total} onMarkDone={onMarkDone} onAddMore={onAddMore} />
      ) : (
        <>
          <div className="plan-head"><b>Plan</b> · <PlanState plan={plan} /> · <span>{done} of {total} done</span></div>
          <PlanStuck plan={plan} tasks={tasks} onOpenTicket={onOpenTicket} />
          <div className="plan-actions">
            <PlanActions slug={slug} ticket={ticket} onError={onError} />
            {plan && <span className="muted small" title={CHECK_INS}>{checkInsText(plan.wakeups)}</span>}
          </div>
        </>
      )}
    </section>
  );
}
