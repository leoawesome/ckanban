/** What the Chat page shows: a teammate's chat (null: the main one's) and, on a computer, the ticket beside it (null: the list). */
export interface ChatPlace {
  bot: string | null;
  ticket: { board: string; id: string } | null;
  /** The chat opens at this ticket's question; gone once it stands there. */
  asks?: { board: string; id: string };
}
export const NO_PLACE: ChatPlace = { bot: null, ticket: null };
/** A ticket to open. `asked`: with its Answer, so at the card, form or box that waits. */
export interface TicketToOpen { board: string; id: string; asked?: boolean }
