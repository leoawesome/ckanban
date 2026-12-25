import { createContext, useContext } from "react";

/**
 * Set on the page of someone a ticket was shared with, to the name of the ticket's owner: the parts it reuses (changes,
 * outputs, steps, huddle) then show what they show on the board, without the owner's buttons, without asking for
 * anything the shared address doesn't answer, and with the owner's name where the board says "You". Null on the board.
 */
export const LookOnly = createContext<string | null>(null);
export const useViewedOwner = () => useContext(LookOnly);
export const useLookOnly = () => useContext(LookOnly) !== null;
