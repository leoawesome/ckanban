// The strip on top of a ticket: who sits at the desk, what is going on, who visits, what you can do, and the desk's
// edge as its bottom line. One row on desktop and phone; only `more` and `warn` make it taller, and those
// are for when the user must act. Every text and button comes from the caller.
import type { ReactNode } from "react";
import { ChevronDownIcon, WarnIcon } from "../../components/icons";
import { DeskEdge, type DeskEdgeProps } from "./DeskEdge";
import { MiniDesk, type MiniDeskProps } from "./MiniDesk";
import { EmptySeat, FaceStack } from "./DeskFace";
import { handleList, type DeskMate, type DeskState } from "./desk";

/** --seat and --seat-visit (styles.css), in px: faces draw themselves by size. */
const SEAT = 44, SEAT_VISIT = 28;

export interface DeskStripProps extends Pick<MiniDeskProps, "ticketId" | "eventId" | "scene"> {
  seated?: boolean;
  reviewing?: DeskMate[];
  /** Who sits here; null shows an empty seat. */
  mate: DeskMate | null;
  state?: DeskState;
  /** "@claude is working". A short fact, never "I". */
  title: string;
  /** "Step 3 of 7, 12 min" */
  sub?: ReactNode;
  edge?: Pick<DeskEdgeProps, "steps" | "done" | "kind">;
  /** Teammates answering here right now. */
  visitors?: DeskMate[];
  /** Who is in the meeting this desk waits for. */
  meeting?: DeskMate[];
  /** Buttons at the right end (`.btn`). */
  actions?: ReactNode;
  /** Full-width buttons under the edge, only when the user must act. */
  more?: ReactNode;
  /** The warning line under it ("This ticket used your Chrome…"). */
  warn?: ReactNode;
  /** A tap on the face and title ("At this desk"). Without it they are plain text. */
  onOpen?: () => void;
}

export function DeskStrip({ ticketId, eventId, scene, seated, reviewing = [], mate, state = "plain", title, sub, edge, visitors = [], meeting = [], actions, more, warn, onOpen }: DeskStripProps) {
  const who = (
    <>
      {/* key: someone else sitting down plays the small sit-down motion again. */}
      <span className={seated ? "dk-sit arrives" : "dk-sit"} key={mate?.handle ?? ""}>{mate ? <MiniDesk ticketId={ticketId} mate={mate} state={state} scene={scene} eventId={eventId} /> : <EmptySeat size={SEAT} />}</span>
      <span className="dk-strip-t">
        <b>{title}{onOpen && mate && <ChevronDownIcon size={12} />}</b>
        {visitors.length > 0 && <People mates={visitors} action="visiting" />}
        {meeting.length > 0 && <People mates={reviewing.length ? reviewing : meeting} action={reviewing.length ? "reviewing" : "in the meeting"} />}
        {sub != null && <small>{sub}</small>}
      </span>
    </>
  );
  return (
    <section className="dk-strip" aria-label="Desk">
      <div className="dk-strip-in">
        {onOpen ? <button type="button" className="dk-who" aria-haspopup="dialog" onClick={onOpen}>{who}</button> : <div className="dk-who">{who}</div>}
        {meeting.length > 0 ? (
          <div className="dk-crowd meeting"><FaceStack mates={meeting} size={SEAT_VISIT} max={6} label={`In the meeting: ${handleList(meeting)}`} /></div>
        ) : visitors.length > 0 && <div className="dk-crowd"><FaceStack mates={visitors.map(m => ({ ...m, state: "working" as const }))} size={SEAT_VISIT} max={3} label={`${handleList(visitors)} visiting`} /></div>}
        {actions && <div className="dk-acts">{actions}</div>}
      </div>
      <DeskEdge {...edge} />
      {(more || warn) && (
        <div className="dk-strip-more">
          {more && <div className="dk-two">{more}</div>}
          {warn && <p className="dk-warn"><WarnIcon size={16} /><span>{warn}</span></p>}
        </div>
      )}
    </section>
  );
}

function People({ mates, action }: { mates: DeskMate[]; action: string }) {
  const names = handleList(mates);
  const verb = mates.length === 1 ? "is" : "are";
  return <small className="dk-people" title={`${names} ${verb} ${action}`}>
    <span>{mates.length > 2 ? handleList(mates.slice(0, 1)) : names}</span>
    {mates.length > 2 ? ` +${mates.length - 1} ` : ` ${verb} `}{action}
    {mates.length > 2 && <span className="sr-only"> including {handleList(mates.slice(1))}</span>}
  </small>;
}
