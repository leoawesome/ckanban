# dreaming

The Dreaming page: every night an AI reads what happened on the boards that are switched on and improves what the AIs know. The page shows one day at a time: what it saw, changed and turned down, each change with Undo. The server's side is `rust/board/src/dreaming/`; the contract is `contracts/api.md`, section "Dreaming".

- `DreamingPage.tsx`: the page. The arrows follow the day's own `older` and `newer`; there is no list of days. `app/App.tsx` keeps the date (`dreamDay`, null: the newest), so Back and the reload for a new version show it again. Once the newest day is loaded its date is fixed, so a night that starts doesn't take away the day being read: only the arrow to it comes on. `dreaming.updated` reads the day and the settings again without drawing the page anew, so folds and scroll stay. First use (no day, every board off) offers the switch for the open board.
- `DreamDayView.tsx`: a day's boards (All boards first). A change flips to Redo only once the board did it; a refused Undo says why in its own row. The filter hides the other boards and keeps them mounted.
- `SuggestedWork.tsx`, `useSuggestions.ts`: "Suggested" on top of Backlog (the board draws it through `backlogTop`; a phone's closed Backlog tile says how many), at most three checked ideas with Start and Not now, both with Undo. Nothing to suggest draws nothing.
- `DreamSettings.tsx`: behind the gear, a switch per board for Dreaming and one for Suggested work, the time and what the nights used. Each saves by itself, the time also when the window closes with the field still in use.
- `dreamText.ts`: the words, tested in `dreamText.test.ts`.

One night covers every board, so nothing here takes a board except the tickets it links to, which may be on another board; closing such a ticket returns here.

Reused: `Modal`, `EmptyState`, `LoadState`, `FormError`, `SavedNote`, `SwitchRow` and `Row` (Board settings), `useBoardRead` (Memory), `useEdgeFade`, `.chip`, `.btn` and the pages' `.tp-` parts. Own styles start with `.drm`.
