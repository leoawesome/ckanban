// The opened ticket's run plan, folded to one line at the top of the chat (desktop and phone): the segmented bar,
// "Step 3 of 7", the step on now with how long it has run (ticking), and "updated N min ago" (on a phone the step's time
// takes that place while a step runs). Tapping it opens the full list as a dropdown that floats over
// the chat; tapping the line again, anywhere outside, or Escape closes it. After the run the line is greyed and says
// "5 of 7 done" with "2 left open"; on a phone, a plan with nothing left open is then one plain row without the bar.
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { Ticket } from "../../lib/api";
import { ChevronRightIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { useLayer } from "../../lib/layers";
import { PlanBar } from "../board/PlanBar";
import { PlanSteps } from "../board/PlanSteps";
import { ago, planFoot, planLive, progressLine, shortAge, stepDuration } from "../board/runPlan";

export function RunPlanLine({ ticket, working }: { ticket: Ticket; working: boolean }) {
  const phone = usePhone();
  const [open, setOpen] = useState(false);
  // The room under the line down to the screen's visible bottom (keyboard and landscape phones included), so the list
  // never runs off screen; it scrolls inside instead.
  const [room, setRoom] = useState<number | null>(null);
  const box = useRef<HTMLElement>(null);
  const head = useRef<HTMLButtonElement>(null);
  const dropId = useId();
  const plan = ticket.runPlan ?? null;
  const live = !!plan && planLive(ticket, plan, working);
  // The step on now, when the run works and the step has a start time: its time ticks by the second.
  const doing = live ? plan?.items.find((i) => i.state === "doing" && i.startedAt) ?? null : null;
  const now = useNow(doing ? "second" : !!plan);
  const line = progressLine(plan, live);

  // Escape closes the open list first (a layer above the ticket panel), then the next Escape the ticket.
  useLayer(() => { setOpen(false); head.current?.focus(); }, { active: open });
  // A tap or focus anywhere outside closes it too, so the message box never sits under it with the keyboard open.
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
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
      const r = box.current?.getBoundingClientRect();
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

  if (!plan || !line) return null;
  // After the run: when it ended, if that run wrote this plan; otherwise when the plan last changed.
  const ended = !live && ticket.runEndedAt && ticket.runEndedAt >= plan.at ? ticket.runEndedAt : null;
  const stepMs = doing?.startedAt ? now - Date.parse(doing.startedAt) : NaN;
  const stepTime = Number.isFinite(stepMs) ? stepDuration(stepMs, !phone) : "";
  const age = phone && stepTime ? "" : phone ? shortAge(ended ?? plan.at, now) : ended ? `ended ${ago(ended, now)}` : `updated ${ago(plan.at, now)}`;
  const started = plan.runStartedAt ? ago(plan.runStartedAt, now) : "";
  // Phones, a finished plan (run over, no step left open): one plain 44px row with no bar and no box, so it takes
  // little room above the chat; a tap still opens the list. A step left open keeps the full line.
  const slim = phone && !live && line.left === 0;
  return (
    <div className={`plan-strip-wrap${slim ? " slim" : ""}`}>
    <section ref={box} className={`plan-strip${live ? "" : " ended"}${open ? " open" : ""}${slim ? " slim" : ""}`} aria-label="Plan">
      <button ref={head} type="button" className="plan-strip-head" aria-expanded={open} aria-controls={dropId} onClick={() => setOpen(!open)}>
        <ChevronRightIcon size={12} className="plan-strip-chev" aria-hidden />
        <b className="plan-strip-lbl">Plan</b>
        <span className="plan-strip-cnt">{phone ? line.short : line.label}</span>
        <span className="plan-strip-cur">
          {live ? line.text : line.left > 0 && <span className="plan-tag open">{line.text}</span>}
        </span>
        {stepTime && <span className="plan-strip-time"><span className="sr-only">running for </span>{stepTime}</span>}
        {age && <span className="plan-strip-age">{age}</span>}
      </button>
      {!slim && <PlanBar line={line} className="plan-strip-bar" />}
      {open && (
        <div id={dropId} className="plan-drop" style={room ? { "--plan-drop-room": `${room}px` } as CSSProperties : undefined}>
          <PlanSteps plan={plan} live={live} tools={ticket.runTools} endedAt={ended} />
          <div className="plan-drop-foot">
            <span>{planFoot(plan)}</span>
            {started && <span>Started {started}</span>}
          </div>
        </div>
      )}
    </section>
    </div>
  );
}
