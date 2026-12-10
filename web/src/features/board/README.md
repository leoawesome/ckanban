# board

The board: columns and cards (`Board.tsx`, `Card.tsx`), new tickets and snippets, tags, Done paging and the card motion rules. `columns.ts`, `tagText.ts`, and `donePaging.ts` are pure and the server imports them too, so they must stay free of React and the DOM.

"N lines to review" and "N steps to check" (`RunStepsChip.tsx`: what the last run did, also shown quietly in the ticket panel) open their panels through `ChipPopover.tsx` (a popover on a computer, a bottom sheet on a phone).

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).
