import { api, type PageTicket, type PageTicketState, type Ticket } from "../../lib/api";
import { tapFailed } from "../../components/tapFailed";
import { toast } from "../../components/toast";
import { snoozeBody, snoozeUntil, snoozeWords, type SnoozeLength } from "../../lib/snooze";
import { noteOwnAction } from "../helper/sounds";
import { keyOf, type AllTickets } from "./useAllTickets";

/** Only what waits for the user can be put off. */
export const canSnooze = (state: PageTicketState): boolean => state === "asks" || state === "stuck" || state === "check";

/** Its state once the snooze is over, in words of this page (`state_of` in rust/board/src/chatpage/tickets.rs). */
const STUCK = new Set(["blocked", "failed", "limit", "stalled"]);
const backAs = (t: Ticket) => (x: PageTicket): PageTicket => {
  const a = t.attention;
  return { ...x, snoozedUntil: null, label: a?.label ?? null, state: !a ? "waiting" : a.kind === "review" ? "check" : STUCK.has(a.kind) ? "stuck" : "asks" };
};

/** Snooze from the list of all tickets, on any board, with the Inbox's lengths and words: the row is under Snoozed at once. */
export function snooze(all: AllTickets, t: PageTicket, len: SnoozeLength): Promise<void> {
  // One moment for the end, the request and the message, so all three name the same end.
  const now = Date.now();
  const until = snoozeUntil(len, now), body = snoozeBody(len, now), words = snoozeWords(len, now);
  noteOwnAction(keyOf(t));
  return all.change(t, (x) => ({ ...x, state: "snoozed", snoozedUntil: until, label: null, ask: null, answer: null, rests: null }), async () => {
    try {
      await api.snooze(t.board, t.id, body);
      toast(<>Snoozed {words}: <b>{t.title}</b></>, { action: { label: "Undo", run: () => void unsnooze(all, t, t) } });
      return true;
    } catch (e) {
      tapFailed(e, "snooze", t.title);
      return false;
    }
  });
}

/** `before`: the row as it was, when that is known (Undo). Else it is back as soon as the board says what the ticket needs. */
export function unsnooze(all: AllTickets, t: PageTicket, before?: PageTicket): Promise<void> {
  noteOwnAction(keyOf(t));
  return all.change(t, (x) => before ?? { ...x, state: "waiting", snoozedUntil: null }, async () => {
    try {
      const now = await api.unsnooze(t.board, t.id);
      return before ? true : backAs(now);
    } catch (e) {
      tapFailed(e, "unsnooze", t.title);
      return false;
    }
  });
}
