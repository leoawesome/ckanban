// Keep this rule usable without the browser API in board tests.
type Note = { ticketId: string; huddleId?: string; file?: string };
type Round = { hostTicket: string; id: string; status: string; summary?: string | null; cancelledAt?: string | null };
export type Update = { note?: Note } | { round: Round };

// The close line names the intended file even on cancellation. Only the huddle
// update confirms it exists. Either message may arrive first.
export function cardResult(ticket: string, id: string, initial?: Note) {
  let consumed = initial?.huddleId === id;
  let file: string | null | undefined;
  let note: Note | undefined;
  return (update: Update) => {
    if (consumed) return false;
    if ("round" in update) {
      const h = update.round;
      if (h.hostTicket !== ticket || h.id !== id || h.status !== "closed") return false;
      if (h.cancelledAt) { consumed = true; return false; }
      file = h.summary;
    } else note = update.note;
    if (!file || note?.ticketId !== ticket || note.huddleId !== id || note.file !== file) return false;
    consumed = true;
    return true;
  };
}
