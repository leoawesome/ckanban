// A card shows only the seated teammate. The words and progress come from cardDesk.
import { type ReactNode, useMemo } from "react";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate } from "../desk/desk";
import { DeskEdge } from "../desk/DeskEdge";
import { Letter } from "../desk/DeskRoom";
import { EmptySeat } from "../desk/DeskFace";
import { MiniDesk } from "../desk/MiniDesk";
import type { CardDesk } from "../ticket/deskView";

interface Props {
  ticketId: string;
  desk: CardDesk;
  ai: string;
  id?: string;
  title?: string;
  activity?: ReactNode;
  onDelivered?: () => void;
  onPick?: () => void;
}

function CardSeat({ ticketId, desk: d, ai, onDelivered }: Props) {
  const saved = useSavedAvatars();
  const mate = useMemo(() => d.who ? deskMate(d.who, { ai, saved }) : null, [d.who, ai, saved]);
  return mate ? <MiniDesk small onDelivered={onDelivered} ticketId={ticketId} mate={mate} state={d.state} /> : <EmptySeat size={24} />;
}

export function CardDeskLine({ activity, id, title, onPick, ...props }: Props) {
  const { desk: d, onDelivered } = props;
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  return (
    <>
      {d.state === "working" ? (
        <div className="card-desk card-working" id={id} title={title}>
          {onDelivered ? (
            <svg aria-hidden="true" width="16" height="16" viewBox="144 86 50 50" className="card-delivery" onAnimationEnd={onDelivered}><Letter /></svg>
          ) : <span className="live-dot" aria-hidden="true" />}
          <b title={d.word}>{d.word}</b>
          {(activity || d.note) && <span className="sr-only">Working</span>}
          {d.note && <span className="card-progress" title={d.note}>{d.note}</span>}
          {activity || (!d.note && <span>Working</span>)}
        </div>
      ) : (
        <div className={`card-desk${d.warn ? " warn" : ""}`} id={id} title={title}>
          <CardSeat {...props} />
          <span className="card-desk-t"><b>{d.word}</b>{d.note && <span>{d.note}</span>}</span>
          {onPick && (
            <button type="button" className="btn small" onClick={(e) => { e.stopPropagation(); onPick(); }} onPointerDown={stop} onMouseDown={stop} onTouchStart={stop}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") e.stopPropagation(); }}>Pick</button>
          )}
        </div>
      )}
      {d.edge && <DeskEdge {...d.edge} size="thin" still />}
    </>
  );
}
