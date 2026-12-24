// The board's one note when a run takes longer than usual (runloop's finish_time.rs): what is known, the new guess,
// and that there is nothing to do. It alerts nobody and the AI never reads it.
import type { Ticket } from "../../lib/api";
import { ClockIcon } from "../../components/icons";
import { fullTime } from "../../lib/time";
import { clockTime } from "../usage/limitText";

/**
 * Whether a board note still holds. A late one does while the run it is about (the one that started at `late`) goes on:
 * the server takes `finishTime` away when a run ends and keeps it over a restart. Other notes always do.
 * `tickets`: the board's, since a task's note stands in its main ticket's chat.
 */
export function stillLate(note: { ticketId: string; late?: string }, ticket: Ticket, tickets: Ticket[]): boolean {
  if (!note.late) return true;
  const about = note.ticketId === ticket.id ? ticket : tickets.find((t) => t.id === note.ticketId);
  return about?.finishTime?.from === note.late;
}

export function LateNote({ note }: { note: { at: string; text: string; guess?: string | null } }) {
  return (
    <div className="late-note" role="note">
      <ClockIcon size={20} aria-hidden />
      <div>
        <p>{note.text}{note.guess && ` New guess: ${clockTime(note.guess, Date.parse(note.at))}.`}</p>
        <p className="late-note-from" title={fullTime(note.at)}>From the board, {clockTime(note.at)}. Nothing for you to do.</p>
      </div>
    </div>
  );
}
