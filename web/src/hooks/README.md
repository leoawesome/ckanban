# hooks

Before finishing, walk [both lists](../../screen-checklists.md).

React `use*` hooks shared by more than one feature (`usePhone`, `useNow`, `usePersistentState`, `useDiscardAsk`, ...), plus `shrinkStep.ts`, the pure step logic behind `useShrinkHeader`.
`useTeammates` is the board's list of teammates, kept fresh by the board's events and asked for again by itself while it couldn't be loaded; `useProviders` the AIs on this Mac (`noListYet`: why nobody can say yet what is installed; `unpickedAi`: the one a ticket runs on when nobody picked).
`useLoadAgain`: a view with "Couldn't load ..." loads by itself once the board answers again, one new try for each error. Keep the error's text while the new try runs: if it goes and comes back, that counts as a new error, and a request that keeps failing is asked for ever.
`useSafeClear.ts`: the Inbox's pause after a cleared row, and `doneClick` / `clickAfterDone`, the same pause after a click on Mark done on the board or in a ticket.
`useKeptActive.ts`: a list with a lit row (`Select`, the board switcher) keeps the same row lit when its rows change places, and scrolls to it only when another one is lit.
`useDragEdge.ts`: an edge between two columns that the mouse, a finger or the arrow keys move and a double-click resets (a ticket's side panels, the Chat page). It holds the width while dragged; the caller gives the limits and saves.
`useCovered.ts`: how much of a chat the floating message box covers (`--under`), for the log's padding and `useChatFollow`'s `under`, so the newest message ends above the box. The Chat page and ticket chats use it. On these logs `useChatFollow` marks the real bottom with `data-at-bottom` so the box blurs only while scrolled away, even when following stops at a form.
A hook only one feature uses lives in that feature's folder.
