# board

The board: columns and cards (`Board.tsx`, `Card.tsx`), new tickets and snippets, tags, Done paging and the card motion rules. `columns.ts`, `tagText.ts`, and `donePaging.ts` are pure and the server imports them too, so they must stay free of React and the DOM.

A new board (made on or after `SETUP_SINCE` in `setupSteps.ts`) shows the "Get started" checklist (`SetupChecklist.tsx`) at the top of Backlog: five steps that tick themselves, hidden per device with ✕ or once all are done.

"N lines to review" opens its panel through `ChipPopover.tsx` (a popover on a computer, a bottom sheet on a phone). What the last run did has no chip: it is in the ticket's ⋯ menu (`ticket/RunStepsDialog.tsx`); `runSteps.ts` keeps its types and texts.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).
