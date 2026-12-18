# board

The board: columns and cards (`Board.tsx`, `Card.tsx`), new tickets and snippets, tags, Done paging and the card motion rules. `columns.ts`, `tagText.ts`, and `donePaging.ts` are pure and the server imports them too, so they must stay free of React and the DOM.

A new board (made on or after `SETUP_SINCE` in `setupSteps.ts`) shows the "Get started" checklist (`SetupChecklist.tsx`) at the top of Backlog: five steps that tick themselves, hidden per device with ✕ or once all are done. The first one is "Meet your first teammate" (`../joining/`).

New ticket (`NewTicketDialog.tsx`) splits one note into a title and details. Uploaded files are kept separately until submission. `WhoStarts.tsx` shows saved avatars and the full searchable list. `startWords.ts` picks the default and describes availability. Model and effort are behind the settings icon.

Each seated teammate has a 28px round face with a state mark, a name on hover and an accessible label. Working cards show progress and current activity (`CardDeskLine.tsx`, words from `cardDesk` in `ticket/deskView.ts`). Reduced motion keeps the ring still. Codex cards use the reported five-hour share or the weekly share, including tasks on features. The plan's thin edge sits below the line. The line fetches nothing. "Pick" opens "Who carries on?" over the board.

"N lines to review" opens its panel through `ChipPopover.tsx` (a popover on a computer, a bottom sheet on a phone). What the last run did has no chip: it is in the ticket's ⋯ menu (`ticket/RunStepsDialog.tsx`); `runSteps.ts` keeps its types and texts.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).
