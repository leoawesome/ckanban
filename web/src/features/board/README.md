# board

The board: columns and cards (`Board.tsx`, `Card.tsx`), new tickets and snippets, tags, Done paging and the card motion rules. `columns.ts`, `tagText.ts`, and `donePaging.ts` are pure and the server imports them too, so they must stay free of React and the DOM.

A new board (made on or after `SETUP_SINCE` in `setupSteps.ts`) shows the "Get started" checklist (`SetupChecklist.tsx`) at the top of Backlog: five steps that tick themselves, hidden per device with ✕ or once all are done. The first one is "Meet your first teammate" (`../joining/`).

New ticket (`NewTicketDialog.tsx`) asks who starts at the desk: `WhoStarts.tsx` is the row of faces, the "All" list with its search and the sentence under it; `startWords.ts` has the words and who is picked first. Only a teammate other than the one who would start anyway is sent with the ticket. Questions first or just do it, model, effort and "Continue a Claude Code chat" are under More options.

A card shows its desk in one line (`CardDeskLine.tsx`, words from `cardDesk` in `ticket/deskView.ts`): a small desk with the seated teammate, one word, a note, and the plan's thin edge. Only amber asks for the user, visitors never show, and only visible working desks move. The ticket id staggers the gestures. The line fetches nothing. "Pick" opens "Who carries on?" over the board.

"N lines to review" opens its panel through `ChipPopover.tsx` (a popover on a computer, a bottom sheet on a phone). What the last run did has no chip: it is in the ticket's ⋯ menu (`ticket/RunStepsDialog.tsx`); `runSteps.ts` keeps its types and texts.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).
