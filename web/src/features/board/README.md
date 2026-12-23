# board

The board: a bento of five tiles and their cards (`Board.tsx`, `Card.tsx`). Need me (status `review`'s tile) is a view of every card that waits on the user (`columns.ts needsMe`), with one button per card (`needMe.ts`); Tracking (`TrackingRow.tsx`, below) is a row for the cards on Tracking only; Done peeks at 5 cards and pages 20 at a time once opened. Also, new tickets and snippets, tags, Done paging and the card motion rules. `columns.ts`, `tagText.ts`, and `donePaging.ts` are pure and the server imports them too, so they must stay free of React and the DOM.

A new board (made on or after `SETUP_SINCE` in `setupSteps.ts`) shows the "Get started" checklist (`SetupChecklist.tsx`) at the top of Backlog: five steps that tick themselves, hidden per device with ✕ or once all are done. The first one is "Meet your first teammate" (`../joining/`).

New ticket (`NewTicketDialog.tsx`) requires a title (or a picture) and accepts an optional description. A title that is only a web link (`linkOnly` in `newTicketText.ts`) makes a link ticket (`fromLink`): a temporary name, the link in the description, and the teammate reads it in Planning before anything else. A picture without a title (`picturesOnly`, sent as `fromPicture`) works the same way: the server names it "Picture" until the teammate has looked; a typed title or a link wins. Words of the user beside the link or picture (`ownWords`) are the go-ahead, and the form says so. Uploaded files are kept separately until submission. `WhoStarts.tsx` shows saved avatars and the full searchable list. `startWords.ts` picks the default and describes availability. Model and effort are behind the settings icon.

Tracking: an open card on Tracking only sits in a place of its own, `"tracking"` in `columns.ts` (`Place`, `placeOf`), whatever its status. It shows in In progress while it or its tasks work or it is queued, and in Need me while the server sends `attention` for it (a follow-up came due). The row is folded until opened (`useTrackingOpen`, kept in the browser), lists the soonest check first (`nextCheck`) and has Bring back on its cards. `web/src/app/useTracking.tsx` switches it on and off for the row, the ticket's menu and the Inbox, with the message and Undo; `leavesTracking` says when a move by hand also turns it off (one save, `useCardMoves.tsx`).

On a computer: Planning over Backlog, Need me over In progress over Tracking, Done alone. `Card.tsx` draws two layouts. Planning, In progress and Need me share one card: title and time, one update or question, a bottom line (`CardFoot.tsx`) with the teammate, one status and the button. Backlog and Done are simple rows (`row`): title, tags, time; Backlog adds a face (`RowFace`) only when the teammate isn't the board's usual one. Facts that need attention still show in every tile and may add a line.

Each seated teammate has a 22px round face with a state mark, a visible handle and an accessible label. Working cards show progress and current activity (`CardFoot.tsx`, words from `cardDesk` in `ticket/deskView.ts`). When the server sent a finish time (`finishTime`, a feature: `familyCard.finishAll`, else `familyCard.finish`), a time bar takes the step bar's place: `finishTime.ts` picks the state and the words (pure and tested), `TimeBar.tsx` draws it, also for the open ticket's header. Reduced motion keeps the ring still. Codex cards use the reported five-hour share or the weekly share, including tasks on features. The time is beside the title. The bottom line shows the current step and the bar counts completed steps. Waiting cards preview the first question from the session summary. The line fetches nothing. "Pick" opens "Who carries on?" over the board.

"N lines to review" opens its panel through `ChipPopover.tsx` (a popover on a computer, a bottom sheet on a phone).

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

Dragging keeps the drop on the tile the user aimed at (`steadyDrop.ts`): a tile the board scrolled under a still finger doesn't take it until the finger moves (the tile it last moved onto always does), and on phones edge scrolling pauses while the finger is on the small tiles. A list's cards that are scrolled out of sight never take a drop meant for the tile the user sees there (`dropTarget.ts`).

On phones, tapping a small tile scrolls the row of tiles to the top, so the list that opens under it starts in view (`Board.tsx`, `opening`).

While a card is held on a phone, `Board.tsx` stops the page from scrolling under the finger (a `touchmove` listener that is there before the touch starts); otherwise the phone would scroll and end the drag.

`SentMessagesDialog.tsx` (Menu, Sent messages): what goes out without asking, each with Remove, and the messages that went out on every board, a page at a time.
