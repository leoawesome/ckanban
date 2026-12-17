// Live task rows at the end of the conversation. The meter counts tasks, while each row
// shows its own plan steps. Opening a plan grows the conversation itself.
import { useContext, useId, useMemo, useState } from "react";
import type { Ticket } from "../../lib/api";
import { ChevronDownIcon, ChevronRightIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { ticketProvider } from "../../hooks/useProviders";
import { elapsed } from "../../lib/time";
import { runMood } from "../avatar/avatarMood";
import { ChatBot, ClaudeFace } from "../chat/ConvTurn";
import { PlanBar } from "../board/PlanBar";
import { PlanSteps } from "../board/PlanSteps";
import { ago } from "../board/runPlan";
import { stepsWorking, taskName, workingLine } from "./stepsLive";

export function ProgressBox({ ticket, tickets, tally, onOpenTicket, onOpenTasks }: {
  ticket: Ticket; tickets: Ticket[]; tally: { done: number; total: number };
  onOpenTicket: (id: string) => void;
  /** The Tasks tab, when the ticket has one. */
  onOpenTasks?: () => void;
}) {
  const phone = usePhone();
  // Folded to its head; stays while the chat is open (this component lives as long as the chat).
  const [folded, setFolded] = useState(false);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const listId = useId();
  // Only the feature's own tasks that run or wait (stepsWorking walks the feature's family).
  const tasks = useMemo(() => stepsWorking(tickets, ticket), [tickets, ticket]);
  const lines = useMemo(() => tasks.map(workingLine), [tasks]);
  const now = useNow(tasks.length > 0);
  if (!tasks.length) return null;
  const { done, total } = tally;
  const rowOpen = (id: string) => !!picked[id];
  return (
    <div className="progress-wrap">
      <section className={`progress${folded ? "" : " has-tasks"}`} aria-label="Tasks at work">
        <button type="button" className="pg-head" aria-expanded={!folded} aria-controls={listId} onClick={() => setFolded(!folded)}>
          <b className="pg-lbl">In progress</b>
          <span className="pg-total">{total ? `${done} of ${total} tasks done` : "Tasks at work"}</span>
          <ChevronDownIcon size={12} className="pg-fold-chev" aria-hidden />
        </button>
        {total > 0 && <div className="pg-meter" aria-hidden style={{ "--task-width": `${100 / total}%` } as React.CSSProperties}>
          <span style={{ width: `${100 * done / total}%` }} />
        </div>}
        {!folded && (
          <div id={listId} className="pg-tasks">
            <div className="pg-kids" role="list">
              {tasks.map((t, i) => (
                <TaskRow key={t.id} t={t} line={lines[i]} open={rowOpen(t.id)} now={now} phone={phone}
                  onToggle={() => setPicked((p) => ({ ...p, [t.id]: !rowOpen(t.id) }))} onOpenTicket={onOpenTicket} />
              ))}
            </div>
            {onOpenTasks && (
              <button type="button" className="link-btn pg-all" onClick={onOpenTasks}>All tasks<ChevronRightIcon size={12} aria-hidden /></button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

function TaskRow({ t, line, open, now, phone, onToggle, onOpenTicket }: {
  t: Ticket; line: ReturnType<typeof workingLine>; open: boolean; now: number; phone: boolean; onToggle: () => void; onOpenTicket: (id: string) => void;
}) {
  const bot = useContext(ChatBot);
  const ai = ticketProvider(t) ?? bot;
  const bodyId = useId();
  const plan = line ? t.runPlan ?? null : null;
  const name = taskName(t);
  return (
    <div className={`pg-kid${open ? " open" : ""}`} role="listitem">
      <button type="button" className="pg-kid-btn" aria-expanded={plan ? open : undefined} aria-controls={plan ? bodyId : undefined}
        onClick={() => plan ? onToggle() : onOpenTicket(t.id)} title={plan ? `${name} · ${line!.text}` : `Open ${name}`}>
        <span className="pg-kid-face" aria-hidden><ChatBot.Provider value={ai}><ClaudeFace mood={t.running ? runMood(t.lastActivity) : "idle"} size={20} /></ChatBot.Provider></span>
        <span className="pg-kid-name">{name}</span>
        {line ? (
          <>
            {!phone && <PlanBar line={line} compact className="pg-kid-bar" />}
            <b className="pg-cnt">{phone ? line.short : line.label}</b>
          </>
        ) : (
          <span className="pg-kid-wait">{t.running ? "Starting…" : "waiting"}</span>
        )}
        {!line && t.running && t.runStartedAt && !phone && <span className="pg-age">{elapsed(t.runStartedAt, now)}</span>}
        <ChevronRightIcon size={12} className="pg-kid-chev" aria-hidden />
      </button>
      {plan && open && (
        <div id={bodyId} className="pg-kid-body">
          <PlanSteps plan={plan} live tools={t.runTools} />
          <div className="pg-kid-foot">
            <button type="button" className="link-btn pg-open" onClick={() => onOpenTicket(t.id)}>Open task<ChevronRightIcon size={12} aria-hidden /></button>
            <span>{`updated ${ago(plan.at, now)}`}</span>
          </div>
        </div>
      )}
    </div>
  );
}
