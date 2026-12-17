import { useEffect, useState, type RefObject } from "react";
import { onReconnect, subscribe, type Ticket } from "../../lib/api";
import { reducedMotion } from "../../lib/motion";
import { cardResult, type Update } from "./cardResult";

// Route only the changed huddle. Keep at most one round per mounted card.
// The ticket can lose its meeting before either the note or the summary arrives.
const waiting = new Map<string, (update: Update) => void>();
let disconnect: (() => void) | undefined;
function forget(key: string) {
  waiting.delete(key);
  if (!waiting.size) disconnect?.();
}

function listen() {
  if (disconnect) return;
  const off = subscribe(e => {
    if (e.type === "huddle.updated" && e.huddle.status === "closed") {
      waiting.get(e.profile + "/" + e.huddle.hostTicket)?.({ round: e.huddle });
    }
  });
  const reset = onReconnect(() => {
    waiting.clear();
    disconnect?.();
  });
  disconnect = () => { off(); reset(); disconnect = undefined; };
}

export function useCardResult(ticket: Ticket, slug: string | undefined, ref: RefObject<HTMLElement | null>) {
  const [show, setShow] = useState(false);
  const key = slug && slug + "/" + ticket.id;
  const id = ticket.desk?.meeting?.id;
  const note = ticket.boardNotes?.at(-1);

  useEffect(() => () => { if (key) forget(key); }, [key]);
  useEffect(() => {
    if (!key || !id) return;
    setShow(false);
    const matches = cardResult(ticket.id, id, note);
    waiting.set(key, update => {
      if ("round" in update && update.round.id === id && update.round.cancelledAt) return forget(key);
      if (!matches(update)) return;
      forget(key);
      const el = ref.current;
      if (el && !el.closest("[data-still], .ck-board-covered, .md-hidden") && !reducedMotion()) setShow(true);
    });
    listen();
  }, [key, id]);
  useEffect(() => { if (key) waiting.get(key)?.({ note }); }, [key, note]);
  return show ? () => setShow(false) : undefined;
}
