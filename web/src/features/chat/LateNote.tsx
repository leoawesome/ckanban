// The board's one note when a run takes longer than usual (runloop's finish_time.rs): what is known, the new guess,
// and that there is nothing to do. It alerts nobody and the AI never reads it.
import { ClockIcon } from "../../components/icons";
import { fullTime } from "../../lib/time";
import { clockTime } from "../usage/limitText";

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
