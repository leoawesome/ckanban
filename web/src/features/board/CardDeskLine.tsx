// A card shows only the seated teammate. The words and progress come from cardDesk.
import { useMemo } from "react";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate } from "../desk/desk";
import { DeskEdge } from "../desk/DeskEdge";
import { EmptySeat } from "../desk/DeskFace";
import { MiniDesk } from "../desk/MiniDesk";
import type { CardDesk } from "../ticket/deskView";

export function CardDeskLine({ ticketId, desk: d, ai, id, title, onDelivered, onPick }: { onDelivered?: () => void; ticketId: string; desk: CardDesk; ai: string; id?: string; title?: string; onPick?: () => void }) {
  const saved = useSavedAvatars();
  const mate = useMemo(() => d.who ? deskMate(d.who, { ai, saved }) : null, [d.who, ai, saved]);
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  return (
    <>
      <div className={`card-desk${d.warn ? " warn" : ""}`} id={id} title={title}>
        {mate ? <MiniDesk small onDelivered={onDelivered} ticketId={ticketId} mate={mate} state={d.state} /> : <EmptySeat size={24} />}
        <span className="card-desk-t"><b>{d.word}</b>{d.note && <span>{d.note}</span>}</span>
        {onPick && (
          <button type="button" className="btn small" onClick={(e) => { e.stopPropagation(); onPick(); }} onPointerDown={stop} onMouseDown={stop} onTouchStart={stop}
            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") e.stopPropagation(); }}>Pick</button>
        )}
      </div>
      {d.edge && <DeskEdge {...d.edge} size="thin" still />}
    </>
  );
}
