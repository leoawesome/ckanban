// A card shows only the seated teammate. The words and progress come from cardDesk.
import { type ReactNode, useMemo } from "react";
import { useOwnerName } from "../../hooks/botNames";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate } from "../desk/desk";
import { Letter } from "../desk/DeskRoom";
import { DeskFace, EmptySeat } from "../desk/DeskFace";
import type { CardDesk } from "../ticket/deskView";
import type { TimeBar as Bar } from "./finishTime";
import { TimeBar, TimeWords } from "./TimeBar";

interface Props {
  ticketId: string;
  desk: CardDesk;
  ai: string;
  id?: string;
  title?: string;
  time?: ReactNode;
  /** When it is probably finished: a time bar in place of the step bar. */
  bar?: Bar | null;
  onDelivered?: () => void;
  onPick?: () => void;
}

export function CardByline({ desk: d, ai, time, onDelivered }: Props) {
  const name = useOwnerName();
  const saved = useSavedAvatars();
  const mate = useMemo(() => d.who ? { ...deskMate(d.who, { ai, saved }), handle: name(d.who) } : null, [d.who, ai, saved, name]);
  return <div className="card-byline">
    {mate ? <><span className="card-face" role="img" title={`@${mate.handle}`} aria-label={`@${mate.handle}`}>
      <DeskFace size={28} mate={mate} state={d.state} still={d.state !== "working"} />
    </span><span aria-hidden className="card-handle">@{mate.handle}</span></> : <EmptySeat size={24} />}
    {d.state === "working" && onDelivered && (
      <svg aria-hidden="true" width="16" height="16" viewBox="144 86 50 50" className="card-delivery" onAnimationEnd={onDelivered}><Letter /></svg>
    )}
    {time && <span className="card-time">{time}</span>}
  </div>;
}

export function CardDeskLine({ id, title, onPick, desk: d, bar }: Props) {
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  const working = d.state === "working";
  return (
    <>
      <div className={`card-desk${working ? " card-working" : ""}${d.warn ? " warn" : ""}`} id={id} title={title}>
        {d.state === "needs" && <span className="card-ask-mark" aria-hidden>?</span>}
        <span className="card-desk-t"><b>{d.word}</b>{d.note && <span> · {d.note}</span>}</span>
        {onPick && (
          <button type="button" className="btn small" onClick={(e) => { e.stopPropagation(); onPick(); }} onPointerDown={stop} onMouseDown={stop} onTouchStart={stop}
            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") e.stopPropagation(); }}>Pick</button>
        )}
      </div>
      {working && bar ? <>
        <TimeBar bar={bar} />
        <div className="time-ends"><span>{bar.from}</span><TimeWords bar={bar} id={id && `${id}-time`} /></div>
      </> : working && d.edge && d.edge.steps > 0 && (
        <progress className="card-progress" value={d.edge.done} max={d.edge.steps} aria-label="Completed steps" />
      )}
    </>
  );
}
