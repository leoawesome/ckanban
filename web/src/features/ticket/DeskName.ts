// Who a ticket's screens talk about: the teammate at its desk by name ("@rex"). The ticket panel provides it; a screen
// outside a ticket says "your teammate", because any AI can sit at any desk.
import { createContext, useContext } from "react";

/** The handle of whoever sits at the desk of the ticket shown (no @); null outside a ticket. */
export const DeskName = createContext<string | null>(null);

/** The name of the teammate whose own chat is shown (the Chat page): its cards say "Pip", as the chat does. */
export const ChatName = createContext<string | null>(null);

/** In place of the handle while the list of teammates isn't here yet. No handle has a space. */
export const UNNAMED = "the teammate";

/** Outside a ticket, inside a sentence and at its start. */
export const SOMEONE = { who: "your teammate", Who: "Your teammate" };

/** The name in a sentence (`who`) and at its start (`Who`): "@rex", a chat's "Pip", or "your teammate" / "Your teammate". */
export function useDeskName(): { who: string; Who: string } {
  const at = useContext(DeskName), chat = useContext(ChatName);
  if (at === UNNAMED) return { who: UNNAMED, Who: "The teammate" };
  if (at) return { who: `@${at}`, Who: `@${at}` };
  return chat ? { who: chat, Who: chat } : SOMEONE;
}
