// A board card's desk: the small still face of whoever sits at the ticket, one word, a note, and the desk's thin edge
// when the plan has steps. Only amber asks for the user; "Pick" opens "Who carries on?" over the board. Visitors never
// show, nothing here moves, and it fetches nothing: the words come from cardDesk (ticket/deskView.ts).
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate } from "../desk/desk";
import { DeskEdge } from "../desk/DeskEdge";
import { DeskFace, EmptySeat } from "../desk/DeskFace";
import type { CardDesk } from "../ticket/deskView";

const FACE = 24;

export function CardDeskLine({ desk: d, ai, id, title, onPick }: { desk: CardDesk; ai: string; id?: string; title?: string; onPick?: () => void }) {
  const saved = useSavedAvatars();
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  return (
    <>
      <div className={`card-desk${d.warn ? " warn" : ""}`} id={id} title={title}>
        {d.who ? <DeskFace mate={deskMate(d.who, { ai, saved })} state={d.state} size={FACE} still /> : <EmptySeat size={FACE} />}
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
