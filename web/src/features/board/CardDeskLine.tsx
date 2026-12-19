// A card shows only the seated teammate. The words and progress come from cardDesk.
import { type ReactNode, useMemo } from "react";
import { useOwnerName } from "../../hooks/botNames";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate } from "../desk/desk";
import { Letter } from "../desk/DeskRoom";
import { DeskFace, EmptySeat } from "../desk/DeskFace";
import type { CardDesk } from "../ticket/deskView";

interface Props {
  ticketId: string;
  desk: CardDesk;
  ai: string;
  id?: string;
  title?: string;
  time?: ReactNode;
  onDelivered?: () => void;
  onPick?: () => void;
}

function CardSeat({ desk: d, ai }: Props) {
  const name = useOwnerName();
  const saved = useSavedAvatars();
  const mate = useMemo(() => d.who ? { ...deskMate(d.who, { ai, saved }), handle: name(d.who) } : null, [d.who, ai, saved, name]);
  return mate ? <span className="card-face" role="img" title={`@${mate.handle}`} aria-label={`@${mate.handle}`}>
    <DeskFace size={28} mate={mate} state={d.state} still={d.state !== "working"} />
  </span> : <EmptySeat size={24} />;
}

export function CardDeskLine({ time, id, title, onPick, ...props }: Props) {
  const { desk: d, onDelivered } = props;
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  const working = d.state === "working";
  return (
    <div className={`card-desk${working ? " card-working" : ""}${d.warn ? " warn" : ""}`} id={id} title={title}>
      <CardSeat {...props} />
      {working && onDelivered && (
        <svg aria-hidden="true" width="16" height="16" viewBox="144 86 50 50" className="card-delivery" onAnimationEnd={onDelivered}><Letter /></svg>
      )}
      <span className="card-desk-t"><b>{d.word}</b>{d.note && <span> · {d.note}</span>}</span>
      {time && <span className="card-time">{time}</span>}
      {onPick && (
        <button type="button" className="btn small" onClick={(e) => { e.stopPropagation(); onPick(); }} onPointerDown={stop} onMouseDown={stop} onTouchStart={stop}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") e.stopPropagation(); }}>Pick</button>
      )}
    </div>
  );
}
