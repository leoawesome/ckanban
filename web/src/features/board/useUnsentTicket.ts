import { useEffect, useReducer, useRef, useState } from "react";
import { api, onReconnect } from "../../lib/api";
import { ALERT_OPENS } from "../helper/push";
import { changed, dropUnsent, dueIn, isUnsent, unsentTickets, type Unsent } from "./unsentTicket";

/** `made`: the ticket the board made from it (null: gone since); undefined: it made none. */
export type Reopened = { unsent: Unsent; made?: string | null };

/**
 * A new ticket the app was closed on, or an alert opened over, while it was being saved: once the page is `ready` (a board
 * is shown with nothing over it) the board is asked quietly whether it made it. If so nothing shows; if not, `open` shows
 * New ticket on that board with `found` filled in. A board that can't tell (away, or an older one) is asked again when the
 * live connection comes back.
 */
export function useUnsentTicket(ready: boolean, open: (board: string) => void) {
  const [found, setFound] = useState<Reopened | null>(null);
  const [turn, again] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onReconnect(again), []);
  // An alert closes the form a moment before its own page is there: not in between, or the form would open over it.
  const alert = useRef(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => { alert.current = false; again(); }, ms);
    };
    // The page it opens may be the one already shown, which moves nothing.
    const opens = () => { alert.current = true; release(2000); };
    const moved = () => release(50);
    window.addEventListener(ALERT_OPENS, opens);
    window.addEventListener("hashchange", moved);
    return () => {
      clearTimeout(timer);
      window.removeEventListener(ALERT_OPENS, opens);
      window.removeEventListener("hashchange", moved);
    };
  }, []);
  useEffect(() => {
    if (!ready || alert.current) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      let next = Infinity;
      for (const unsent of unsentTickets()) {
        const wait = dueIn(unsent);
        if (wait) {
          next = Math.min(next, wait);
          continue;
        }
        const answer = await api.newTicketMade(unsent.profile, unsent.id).catch(() => null);
        if (stop) return;
        // Meanwhile another tab may have settled it.
        if (typeof answer?.made !== "boolean" || !isUnsent(unsent)) continue;
        if (answer.made && !changed(unsent)) {
          dropUnsent(unsent);
          continue;
        }
        setFound({ unsent, made: answer.made ? answer.ticket ?? null : undefined });
        return open(unsent.profile);
      }
      if (next < Infinity) timer = setTimeout(again, next);
    })();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [ready, turn]);
  return { found, done: () => setFound(null) };
}
