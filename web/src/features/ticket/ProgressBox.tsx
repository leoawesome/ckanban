// The opened ticket's Progress box at the top of its chat (desktop and phone), in place of the old Plan line and the
// feature chat's "Working now" panel. Its top row is this chat's Claude: its face, "Progress", the segmented bar (desktop
// only), "Step 3 of 7" ("3/7" on a phone), the step on now with how long it has run (ticking) and "updated N min ago" (on
// a phone the step's time takes that place while a step runs). Tapping it opens the full step list as a dropdown that
// floats over the chat; tapping it again, anywhere outside, or Escape closes it. After the run the row is greyed and says
// "5 of 7 done" with "2 left open"; on a phone, a plan with nothing left open and no task under it is one plain row.
// While the feature's tasks run or wait, each is an indented row under it, joined by a line on the left: the task's face,
// "Build: <title>", its plan bar (desktop only) and step, or "waiting" / "Starting…" with no plan yet. A tap unfolds that
// task's steps with "Open task" (a task with no plan opens on tap); "All tasks" goes to the Tasks tab. The task rows
// scroll inside the box, which has a height limit (lower with the phone keyboard open), and the box folds to its top row.
// Fold choices stay while the chat is open. Live state only, from the board's ticket list (no fetch).
import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { Ticket } from "../../lib/api";
import { ChevronDownIcon, ChevronRightIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { ticketProvider } from "../../hooks/useProviders";
import { useLayer } from "../../lib/layers";
import { elapsed } from "../../lib/time";
import type { NamedBot } from "../avatar/avatarLook";
import { runMood } from "../avatar/avatarMood";
import { ChatBot, ClaudeFace } from "../chat/ConvTurn";
import { PlanBar } from "../board/PlanBar";
import { PlanSteps } from "../board/PlanSteps";
import { ago, planFoot, planLive, progressLine, shortAge, stepDuration } from "../board/runPlan";
import { stepsWorking, taskName, workingHead, workingLine, workingSum } from "./stepsLive";

export function ProgressBox({ ticket, tickets, working, ai, onOpenTicket, onOpenTasks }: {
  ticket: Ticket; tickets: Ticket[]; working: boolean;
  /** This chat's AI, for its face. */
  ai: NamedBot;
  onOpenTicket: (id: string) => void;
  /** The Tasks tab, when the ticket has one. */
  onOpenTasks?: () => void;
}) {
  const phone = usePhone();
  const [open, setOpen] = useState(false);
  // Folded to the top row (task rows hidden); stays while the chat is open (this component lives as long as the chat).
  const [folded, setFolded] = useState(false);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  // The room under the top row down to the screen's visible bottom (keyboard and landscape phones included), so the list
  // never runs off screen; it scrolls inside instead.
  const [room, setRoom] = useState<number | null>(null);
  const top = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLButtonElement>(null);
  const dropId = useId();
  const listId = useId();
  const plan = ticket.runPlan ?? null;
  const live = !!plan && planLive(ticket, plan, working);
  // The step on now, when the run works and the step has a start time: its time ticks by the second.
  const doing = live ? plan?.items.find((i) => i.state === "doing" && i.startedAt) ?? null : null;
  // Only the feature's own tasks that run or wait (stepsWorking walks the feature's family).
  const tasks = useMemo(() => stepsWorking(tickets, ticket), [tickets, ticket]);
  const lines = useMemo(() => tasks.map(workingLine), [tasks]);
  const now = useNow(doing ? "second" : !!plan || tasks.length > 0);
  const line = progressLine(plan, live);

  // Escape closes the open list first (a layer above the ticket panel), then the next Escape the ticket.
  useLayer(() => { setOpen(false); head.current?.focus(); }, { active: open });
  // A tap or focus anywhere outside the top row closes it too, so the message box never sits under it with the keyboard open.
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => { if (!top.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const fit = () => {
      const r = top.current?.getBoundingClientRect();
      const vh = window.visualViewport?.height ?? window.innerHeight;
      if (r) setRoom(Math.max(120, Math.floor(vh - r.bottom - 16)));
    };
    fit();
    window.addEventListener("resize", fit);
    window.visualViewport?.addEventListener("resize", fit);
    return () => {
      window.removeEventListener("resize", fit);
      window.visualViewport?.removeEventListener("resize", fit);
    };
  }, [open]);

  if (!(plan && line) && !tasks.length) return null;
  const hasPlan = !!(plan && line);
  // After the run: when it ended, if that run wrote this plan; otherwise when the plan last changed.
  const ended = plan && !live && ticket.runEndedAt && ticket.runEndedAt >= plan.at ? ticket.runEndedAt : null;
  const stepMs = doing?.startedAt ? now - Date.parse(doing.startedAt) : NaN;
  const stepTime = Number.isFinite(stepMs) ? stepDuration(stepMs, !phone) : "";
  const age = !plan ? "" : phone && stepTime ? "" : phone ? shortAge(ended ?? plan.at, now) : ended ? `ended ${ago(ended, now)}` : `updated ${ago(plan.at, now)}`;
  const started = plan?.runStartedAt ? ago(plan.runStartedAt, now) : "";
  // Phones, a finished plan (run over, no step left open) with no task under it: one plain 44px row with no box, so it
  // takes little room above the chat; a tap still opens the list. A step left open keeps the full row.
  const slim = phone && hasPlan && !live && line!.left === 0 && !tasks.length;
  const sum = workingHead(workingSum(lines), phone);
  const rowOpen = (id: string) => !!picked[id];
  const face = (
    <span className="pg-face" aria-hidden>
      <ChatBot.Provider value={ai}><ClaudeFace mood={working ? runMood(ticket.lastActivity) : "idle"} size={24} /></ChatBot.Provider>
    </span>
  );
  return (
    <div className={`progress-wrap${slim ? " slim" : ""}`}>
    <section className={`progress${live || !hasPlan ? "" : " ended"}${open ? " open" : ""}${slim ? " slim" : ""}${tasks.length && !folded ? " has-tasks" : ""}`} aria-label="Progress">
      <div ref={top} className="pg-top">
        {hasPlan ? (
          <button ref={head} type="button" className="pg-head" aria-expanded={open} aria-controls={dropId} onClick={() => setOpen(!open)}>
            <ChevronRightIcon size={12} className="pg-chev" aria-hidden />
            {face}
            <b className="pg-lbl">Progress</b>
            {!phone && !slim && <PlanBar line={line!} compact className="pg-bar" />}
            <span className="pg-cnt">{phone ? line!.short : line!.label}</span>
            <span className="pg-cur">
              {live ? line!.text : line!.left > 0 && <span className="plan-tag open">{line!.text}</span>}
            </span>
            {stepTime && <span className="pg-time"><span className="sr-only">running for </span>{stepTime}</span>}
            {age && <span className={`pg-age${stepTime ? " with-time" : ""}`}>{age}</span>}
          </button>
        ) : (
          // No plan of its own (yet): the row still heads the tasks under it.
          <div className="pg-head static">
            <ChevronRightIcon size={12} className="pg-chev none" aria-hidden />
            {face}
            <b className="pg-lbl">Progress</b>
            <span className="pg-cur muted">{working ? "Working with its tasks" : "Tasks at work"}</span>
          </div>
        )}
        {tasks.length > 0 && (
          <button type="button" className="pg-fold" aria-expanded={!folded} aria-controls={listId} onClick={() => setFolded(!folded)}
            title={`${folded ? "Show" : "Hide"} tasks${sum.steps ? ` · ${sum.steps}` : ""}`}>
            <span className="pg-fold-n">{sum.count}</span>
            <ChevronDownIcon size={12} className="pg-fold-chev" aria-hidden />
            <span className="sr-only">{folded ? "Show tasks" : "Hide tasks"}</span>
          </button>
        )}
        {open && plan && (
          <div id={dropId} className="plan-drop" style={room ? { "--plan-drop-room": `${room}px` } as CSSProperties : undefined}>
            <PlanSteps plan={plan} live={live} tools={ticket.runTools} endedAt={ended} />
            <div className="plan-drop-foot">
              <span>{planFoot(plan)}</span>
              {started && <span>Started {started}</span>}
            </div>
          </div>
        )}
      </div>
      {tasks.length > 0 && !folded && (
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
        <ChevronRightIcon size={12} className={`pg-kid-chev${plan ? "" : " none"}`} aria-hidden />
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
