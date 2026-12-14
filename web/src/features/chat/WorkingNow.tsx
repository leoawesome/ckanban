// A main ticket's "Working now" panel, just above the message box while tasks of its feature work: one row per task with
// its face, name, the plan's segmented bar, "Step 2 of 6", the step on now and how long ago the plan changed. Tapping a
// row unfolds its full plan with "Open task"; the panel's head folds it all to one line ("Working now · 2 tasks · 3 of
// 13 steps done"). Fold choices stay while the chat is open. Live state only, from the board's ticket list (no fetch).
import { useContext, useId, useMemo, useState } from "react";
import type { Ticket } from "../../lib/api";
import { ChevronRightIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { ticketProvider } from "../../hooks/useProviders";
import { elapsed } from "../../lib/time";
import { liveLine, runMood } from "../avatar/avatarMood";
import { useBotName } from "../avatar/AvatarFace";
import { PlanBar } from "../board/PlanBar";
import { PlanSteps } from "../board/PlanSteps";
import { ago, shortAge } from "../board/runPlan";
import { stepsLineText, stepsWorking, workingHead, workingLine, workingSum } from "../ticket/stepsLive";
import { ChatBot, ClaudeFace } from "./ConvTurn";

const KIND_WORDS: Record<string, string> = { explore: "Explore", build: "Build", test: "Test", review: "Review", fix: "Fix", with_you: "With you" };

export function WorkingNow({ ticket, tickets, onOpenTicket }: { ticket: Ticket; tickets: Ticket[]; onOpenTicket: (id: string) => void }) {
  const phone = usePhone();
  // Only the feature's own tasks (stepsWorking walks the feature's family, as the old one-line list did).
  const steps = useMemo(() => stepsWorking(tickets, ticket), [tickets, ticket]);
  const lines = useMemo(() => steps.map(workingLine), [steps]);
  // Panel open by default; rows folded on a phone, the first task with a plan unfolded on a desktop (mockup c), until
  // the user picks for themselves. Both stay while the chat is open (this component lives as long as the chat).
  const [open, setOpen] = useState(true);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const firstPlan = phone ? null : steps.find((_, i) => lines[i])?.id ?? null;
  const rowOpen = (id: string) => picked[id] ?? id === firstPlan;
  const listId = useId();
  const now = useNow(steps.length > 0);
  if (!steps.length) return null;
  const head = workingHead(workingSum(lines), phone);
  return (
    <section className={`working-now${open ? " open" : ""}`} aria-label="Working now">
      <button type="button" className="wn-head" aria-expanded={open} aria-controls={listId} onClick={() => setOpen(!open)}
        title={stepsLineText(steps.map((t) => t.title), steps.length)}>
        <ChevronRightIcon size={12} className="wn-chev" aria-hidden />
        <b>Working now</b>
        <span className="wn-count">{head.count}</span>
        {head.steps && <span className="wn-sum">{head.steps}</span>}
      </button>
      {open && (
        <div id={listId} className="wn-list" role="list">
          {steps.map((t, i) => (
            <WorkingRow key={t.id} t={t} line={lines[i]} open={rowOpen(t.id)} now={now} phone={phone}
              onToggle={() => setPicked((p) => ({ ...p, [t.id]: !rowOpen(t.id) }))} onOpenTicket={onOpenTicket} />
          ))}
        </div>
      )}
    </section>
  );
}

function WorkingRow({ t, line, open, now, phone, onToggle, onOpenTicket }: {
  t: Ticket; line: ReturnType<typeof workingLine>; open: boolean; now: number; phone: boolean; onToggle: () => void; onOpenTicket: (id: string) => void;
}) {
  const bot = useContext(ChatBot);
  const ai = ticketProvider(t) ?? bot;
  const claude = useBotName(ai);
  const bodyId = useId();
  const plan = line ? t.runPlan ?? null : null;
  // No plan for this run (yet): what the old line said, its live step and how long it has run, or that it waits.
  const activity = t.running ? liveLine(t.lastActivity, claude) : null;
  const age = plan ? (phone ? shortAge(plan.at, now) : ago(plan.at, now)) : "";
  return (
    <div className={`wn-row${open ? " open" : ""}`} role="listitem">
      <button type="button" className="wn-btn" aria-expanded={plan ? open : undefined} aria-controls={plan ? bodyId : undefined}
        onClick={() => plan ? onToggle() : onOpenTicket(t.id)} title={plan ? t.title : `Open ${t.title}`}>
        <ChevronRightIcon size={12} className={`wn-chev${plan ? "" : " none"}`} aria-hidden />
        <span className="wn-face" aria-hidden><ChatBot.Provider value={ai}><ClaudeFace mood={t.running ? runMood(t.lastActivity) : "idle"} size={24} /></ChatBot.Provider></span>
        <span className="wn-name">{t.title}</span>
        <span className="wn-line">
          {line ? (
            <>
              <PlanBar line={line} compact className="wn-bar" />
              <b className="wn-step-no">{phone ? line.short : line.label}</b>
              <span className="wn-cur">{line.text}</span>
              {age && <span className="wn-age">{age}</span>}
            </>
          ) : (
            <>
              <span className="wn-cur muted">{t.running ? (activity ?? "Starting…") : "Waiting to start"}</span>
              {t.running && t.runStartedAt && <span className="wn-age">{elapsed(t.runStartedAt, now)}</span>}
            </>
          )}
        </span>
      </button>
      {plan && open && (
        <div id={bodyId} className="wn-body">
          <PlanSteps plan={plan} live tools={t.runTools} />
          <div className="wn-foot">
            <button type="button" className="link-btn wn-open" onClick={() => onOpenTicket(t.id)}>Open task<ChevronRightIcon size={12} aria-hidden /></button>
            <span>{[t.kind ? KIND_WORDS[t.kind] : null, `updated ${ago(plan.at, now)}`].filter(Boolean).join(" · ")}</span>
          </div>
        </div>
      )}
    </div>
  );
}
