import { canResume, deskLocked } from "./deskLock";
// "At this desk": whoever sits here with its state, the steps of its plan (the whole list on a tap), and the bench with
// whoever worked or visited here: a tap asks that one again. Its buttons open the other sheets.
import { useState } from "react";
import type { Ticket } from "../../lib/api";
import type { DeskOptions } from "../../lib/api/types/desk";
import { Modal } from "../../components/Modal";
import { CheckIcon, DoorIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { ticketProvider } from "../../hooks/useProviders";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { PlanSteps } from "../board/PlanSteps";
import { planLive, planRows, type PlanLike } from "../board/runPlan";
import { deskMate } from "../desk/desk";
import { DeskFace, EmptySeat } from "../desk/DeskFace";
import { Bench, BenchSeat } from "../desk/rows";
import { overPage } from "./CarrySheet";
import { allRest, at, backFirst, benchSeats, type DeskView } from "./deskView";

/** Steps shown before "All steps": the one on now and the next two. */
const NEXT_SHOWN = 2;

export function DeskSheet({ ticket, view, options, boardAi, model, onAsk, onCarry, onMeeting, onLook, onClose }: {
  ticket: Ticket; view: DeskView; options: DeskOptions | null; boardAi?: Ticket["provider"];
  /** The model it runs on ("Opus"), when known. */
  model?: string | null;
  /** Ask someone to visit: puts @them in the message box ("" opens the list). */
  onAsk: (handle: string) => void;
  onCarry: () => void; onMeeting: () => void; onLook: () => void; onClose: () => void;
}) {
  const now = useNow(true);
  const saved = useSavedAvatars();
  const who = view.who!;
  const d = ticket.desk;
  const ai = ticketProvider(ticket, { provider: boardAi });
  const back = at(d?.restsTill, now);
  const state = view.state === "working" ? `Working${model ? `, ${model}` : ""}`
    : view.state === "resting" ? (back ? `Resting till ${back}` : "Resting")
    : view.state === "choose" ? `Rests${back ? ` till ${back}` : ""}. Pick who carries on`
    : view.state === "meeting" ? "Waits for the meeting" : view.state === "needs" ? "Needs your answer"
    : canResume(ticket) ? "Paused" : view.state === "done" ? "Finished" : ticket.status === "backlog" ? "Starts here" : "Here, nothing running";
  const aiOf = (h: string) => options?.options.find((x) => x.who === h)?.ai ?? null;
  const nobody = allRest(options);
  const first = nobody ? backFirst(options, who, now) : null;
  const seats = benchSeats(d, now);
  const go = (f: () => void) => () => { onClose(); f(); };
  const working = view.state === "working";
  return overPage(
    <Modal title="At this desk" className="dk-sheet" focusDialog onClose={onClose}>
      <div className="dk-sheet-body">
        <div className="dk-here"><DeskFace mate={deskMate(who, { ai, saved })} state={view.state} size={48} /><div><b>@{who}</b><span className={view.state === "choose" || view.state === "needs" ? "dk-needs" : "muted"}>{state}</span></div></div>
        {ticket.runPlan && <Steps plan={ticket.runPlan} live={view.state !== "done" && (planLive(ticket, ticket.runPlan, working) || !!d?.step)} mark={view.state === "resting" ? "rest" : view.state === "choose" || view.state === "needs" ? "ask" : ""} ticket={ticket} />}
        <h4>On the bench{!nobody && seats.length > 0 && <span className="muted">. Tap to ask again</span>}</h4>
        <Bench label="Who was here or visited">
          {seats.map((s) => (
            <BenchSeat key={s.who} mate={deskMate(s.who, { ai: aiOf(s.who), saved })} state={s.here ? "working" : s.rests ? "resting" : "plain"} note={s.note}
              onClick={nobody || s.rests ? undefined : go(() => onAsk(s.who))} />
          ))}
          {!nobody && <BenchSeat mate={null} title="Ask someone" note="to visit" onClick={go(() => onAsk(""))} />}
          {nobody && !seats.length && <div className="dk-bench-seat"><EmptySeat size={48} /><b>Nobody yet</b></div>}
        </Bench>
        {nobody && <p className="dk-note">Nobody can carry on or come to a meeting now.{first ? ` ${first}` : ""}</p>}
      </div>
      {!nobody && (
        <div className="dk-foot">
          {view.act === "look" ? <button type="button" className="btn" onClick={go(onLook)}><DoorIcon size={16} />Look in</button>
            : view.state === "choose" ? <button type="button" className="btn primary" disabled={deskLocked(ticket)} onClick={go(onCarry)}>Pick who carries on</button>
            : <>
              <button type="button" className="btn" onClick={go(onMeeting)}><DoorIcon size={16} />Call a meeting</button>
              <button type="button" className="btn" disabled={deskLocked(ticket)} onClick={go(onCarry)}>Let someone else carry on</button>
            </>}
        </div>
      )}
    </Modal>,
  );
}

/** "2 of 7 steps done", the step on now and the next two; "All steps" opens the whole list with times. */
function Steps({ plan, live, mark, ticket }: { plan: PlanLike; live: boolean; /** The step on now: grey while it rests, amber when the user must act. */ mark: "rest" | "ask" | ""; ticket: Ticket }) {
  const [all, setAll] = useState(false);
  const kept = plan.items.filter((i) => i.state !== "dropped");
  if (!kept.length) return null;
  const done = kept.filter((i) => i.state === "done").length;
  const rows = planRows({ ...plan, items: kept }, live).filter((r) => r.kind !== "done");
  const short = rows.slice(0, 1 + NEXT_SHOWN);
  return (
    <div className="dk-steps">
      {all ? <PlanSteps plan={plan} live={live} tools={ticket.runTools} endedAt={live ? null : ticket.runEndedAt} /> : (
        <ol>
          {done > 0 && <li><i className="ok" aria-hidden><CheckIcon size={12} /></i>{done} of {kept.length} steps done</li>}
          {short.map((r, i) => <li key={i} className={i === 0 && live ? "now" : ""}><i aria-hidden className={i === 0 && live ? `on ${mark}`.trim() : ""} /><span>{i === 0 && live && <span className="sr-only">Working on: </span>}{r.text}</span></li>)}
        </ol>
      )}
      {(done > 0 || rows.length > short.length) && <button type="button" className="link-btn dk-steps-all" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Fewer steps" : `All ${kept.length} steps`}</button>}
    </div>
  );
}
