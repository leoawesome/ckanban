import { deskLocked } from "../ticket/deskLock";
// What happened at the desk, as small centred lines in the chat: someone's credit ran out, the ticket changed hands (with
// Undo while that is still possible), teammates went into a meeting. The chat of whoever sat here before opens from its
// line, read only.
import { useState, type ReactNode } from "react";
import { api, showTicket, type Huddle, type SessionEntry, type Ticket } from "../../lib/api";
import { toast } from "../../components/toast";
import { fullTime } from "../../lib/time";
import { DeletedMark } from "../../components/DeletedMark";
import { authorName, useOwnerName } from "../../hooks/botNames";
import { AI_NAMES } from "../../lib/models";
import { seatsIn } from "../huddle/meetingPeople";
import { at } from "../ticket/deskView";
import { EarlierChat } from "./EarlierChat";

/** One line: the words, its time in the tooltip, and at most one button. */
export function DeskEvent({ time, old, children }: { time?: string | null; old?: boolean; children: ReactNode }) {
  return <div className={`dk-event${old ? " inherited" : ""}`} title={time ? fullTime(time) : undefined}>{children}</div>;
}

/** "Handed to @codex [Undo]", under "@claude ran out of credit at 14:12" when that was why. */
export function CarriedOn({ slug, ticket, entry, old, tries, onError }: {
  slug: string; ticket: Ticket; entry: SessionEntry; old: boolean;
  /** The earlier chat's own "Try this" cards: they show at its end, not loose in this one. */
  tries?: ReactNode[];
  onError: (m: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const h = entry.handoff!;
  // A handoff can stay paused. Only the event records both sides of the transfer.
  const name = useOwnerName();
  const said = (id?: string | null) => id && name(id, true) && authorName(name, id);
  const from = said(h.fromTeammate), to = said(h.toTeammate);
  const title = from ? `Earlier chat with ${from}` : "Earlier chat";
  // What an AI left behind comes back with the AI, not ticket by ticket.
  const canUndo = !old && h.reason !== "removed" && ticket.desk?.undo?.at === h.at;
  const undo = async () => {
    setBusy(true);
    try {
      const r = await api.deskUndo(slug, ticket.id);
      showTicket(slug, r.ticket);
      toast(r.undone.message);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {h.reason === "limit" && <DeskEvent time={h.at} old={old}>{from ? <>{from}<DeletedMark who={h.fromTeammate} /></> : "The teammate"} ran out of credit</DeskEvent>}
      <DeskEvent time={h.at} old={old}>
        {h.reason === "removed" ? <span>{AI_NAMES[h.from]} was removed. {to ? <>{to}<DeletedMark who={h.toTeammate} /> carries on here</> : "Its work goes on here"}</span> :
        <span>{to ? <>Handed to {to}<DeletedMark who={h.toTeammate} /></> : "Ticket handed over"}</span>}
        {canUndo && <button type="button" className="link-btn" disabled={busy || deskLocked(ticket)} onClick={() => void undo()}>Undo</button>}
        <button type="button" className="link-btn quiet" aria-haspopup="dialog" onClick={() => setOpen(true)}>{title}</button>
        {h.reason !== "removed" && <DeletedMark who={h.fromTeammate} />}
      </DeskEvent>
      {open && <EarlierChat slug={slug} ticketId={ticket.id} earlier={h.earlier} title={title} summary={h.summary} author={from} by={h.fromTeammate} tries={tries} onClose={() => setOpen(false)} />}
    </>
  );
}

/** "@codex's turn was undone", with its chat to look back at. */
export function UndoneTurn({ slug, ticketId, entry, old }: { slug: string; ticketId: string; entry: SessionEntry; old: boolean }) {
  const [open, setOpen] = useState(false);
  const u = entry.undone!;
  const name = useOwnerName();
  const who = u.who && name(u.who, true) && authorName(name, u.who);
  return (
    <>
      <DeskEvent time={entry.at} old={old}>
        <span>{who ? <>{who}'s turn was undone<DeletedMark who={u.who} /></> : "The turn was undone"}</span>
        <button type="button" className="link-btn quiet" aria-haspopup="dialog" onClick={() => setOpen(true)}>Its chat</button>
      </DeskEvent>
      {open && <EarlierChat slug={slug} ticketId={ticketId} earlier={u.earlier} title={who ? `Chat with ${who}` : "Earlier chat"} undone author={who} by={u.who} onClose={() => setOpen(false)} />}
    </>
  );
}

/** "4 teammates went into the meeting room", or when it will start. */
export function MeetingEvent({ huddle: h }: { huddle: Huddle }) {
  const n = seatsIn(h).length;
  return (
    <DeskEvent time={h.createdAt}>{h.cancelledAt ? "The meeting was called off"
      : h.waitUntil ? `The meeting starts at ${at(h.waitUntil)}, when ${n === 1 ? "it" : n === 2 ? "both" : `all ${n}`} can come`
      : `${n} ${n === 1 ? "teammate" : "teammates"} went into the meeting room`}</DeskEvent>
  );
}
