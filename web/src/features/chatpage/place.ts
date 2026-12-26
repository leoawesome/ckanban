/** What the Chat page shows: a teammate's chat (null: the main one's) and, on a computer, the ticket beside it (null: the list). */
export interface ChatPlace { bot: string | null; ticket: { board: string; id: string } | null }
export const NO_PLACE: ChatPlace = { bot: null, ticket: null };
