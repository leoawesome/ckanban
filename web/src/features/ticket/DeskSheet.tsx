import { canResume, deskLocked } from "./deskLock";
// "At this desk": whoever sits here with its state, the steps of its plan (the whole list on a tap), and the bench with
// whoever worked or visited here: a tap asks that one again. Its buttons open the other sheets.
import type { Ticket } from "../../lib/api";
import type { DeskOptions } from "../../lib/api/types/desk";
import { Modal } from "../../components/Modal";
import { DoorIcon, SlidersIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { ticketProvider } from "../../hooks/useProviders";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { PlanSteps } from "../board/PlanSteps";
import { planLive, type PlanLike } from "../board/runPlan";
import { deskMate } from "../desk/desk";
import { DeskFace, EmptySeat } from "../desk/DeskFace";
import { Bench, BenchSeat } from "../desk/rows";
import { overPage } from "./CarrySheet";
import { allRest, at, backFirst, benchSeats, type DeskView } from "./deskView";

export function DeskSheet({ ticket, view, options, boardAi, model, onSwitch, onSignIn, onAsk, onCarry, onMeeting, onLook, onClose }: {
  ticket: Ticket; view: DeskView; options: DeskOptions | null; boardAi?: Ticket["provider"];
  onSwitch: () => void; onSignIn: () => void;
  model?: string | null;
  /** Ask someone to visit: puts @them in the message box ("" opens the list). */
  onAsk: (handle: string) => void;
  onCarry: () => void; onMeeting: () => void; onLook: () => void; onClose: () => void;
}) {
  const now = useNow(true);
  const saved = useSavedAvatars();
  const who = view.who;
  if (!who) return overPage(
    <Modal title="At this desk" className="dk-sheet" focusDialog onClose={onClose}>
      <div className="dk-sheet-body">
        <div className="dk-here"><EmptySeat size={48} /><div><b>{view.title}</b>{view.sub}</div></div>
        <button type="button" className="btn primary" onClick={onSignIn}>Sign in</button>
      </div>
    </Modal>,
  );
  const d = ticket.desk;
  const ai = ticketProvider(ticket, { provider: boardAi });
  const back = at(d?.restsTill, now);
  const state = view.state === "working" ? "Working"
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
        <div className="dk-here"><DeskFace mate={deskMate(who, { ai, saved })} state={view.state} size={48} /><div><b>@{who}</b><span className={view.state === "choose" || view.state === "needs" ? "dk-needs" : "muted"}>{state}</span></div>
          <button type="button" className="btn" onClick={onSwitch}>Switch</button>
        </div>
        <button type="button" className="btn dk-model" onClick={onSwitch}>
          <SlidersIcon size={16} aria-hidden /> Model and effort <span className="muted">{model}</span>
        </button>
        {view.warn && <p className="dk-warn">{view.warn}</p>}
        {ticket.runPlan && <Steps plan={ticket.runPlan} live={view.state !== "done" && (planLive(ticket, ticket.runPlan, working) || !!d?.step)} ticket={ticket} />}
        <h4>On the bench{!nobody && seats.length > 0 && <span className="muted">. Tap to ask again</span>}</h4>
        <Bench label="Who was here or visited">
          {seats.map((s) => (
            <BenchSeat key={s.who} mate={deskMate(s.who, { ai: aiOf(s.who), saved })} state={s.here ? "working" : s.rests ? "resting" : "plain"} note={s.note}
              onClick={nobody || s.rests ? undefined : go(() => onAsk(s.who))} />
          ))}
          {!nobody && <BenchSeat mate={null} title="Invite" note="to visit" onClick={go(() => onAsk(""))} />}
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


function Steps({ plan, live, ticket }: { plan: PlanLike; live: boolean; ticket: Ticket }) {
  const kept = plan.items.filter((i) => i.state !== "dropped");
  if (!kept.length) return null;
  const done = kept.filter((i) => i.state === "done").length;
  return (
    <details className="dk-steps">
      <summary>Current steps <span className="muted">{done} of {kept.length} done</span></summary>
      <PlanSteps plan={plan} live={live} tools={ticket.runTools} endedAt={live ? null : ticket.runEndedAt} />
    </details>
  );
}
