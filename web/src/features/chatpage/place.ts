import type { ChatSearchHit } from "../../lib/api";

/** What the Chat page shows: a teammate's chat (null: the phone list or the computer's main teammate) and, on a computer, the ticket beside it (null: the list). */
export interface ChatPlace {
  bot: string | null;
  ticket: { board: string; id: string } | null;
  /** The chat opens at this ticket's question; gone once it stands there. */
  asks?: { board: string; id: string };
}
/** The message in a teammate's chat where it asked a saved question; `hit` null: it is still being written. A new object for each press. */
export interface AskedAt { bot: string; hit: ChatSearchHit | null; /** It is a form: that is what shows. */ form?: boolean }
export const NO_PLACE: ChatPlace = { bot: null, ticket: null };
/** A ticket to open. `asked`: with its Answer, so at the card, form or box that waits. */
export interface TicketToOpen { board: string; id: string; asked?: boolean }
