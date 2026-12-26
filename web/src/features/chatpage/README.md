# chatpage

The Chat page (trial): the user talks to one main teammate for all boards and opens and answers every ticket beside the chat. It shows only while "Chat page (trial)" is on (Team, Defaults, All boards). The server's side is `rust/board/src/chatpage/`; the contract is `contracts/api.md`, section "Chat page".

- `ChatPage.tsx`: puts the parts in place, for a computer (teammates, chat, tickets) and a phone (chat, with one row on top: who is open, the tickets that need something, ⋯).
- `ChatTools.tsx`: what stands in for the top bar on a computer (`app/App.tsx` makes the parts). `row`: Inbox, plan use and ⋯ under the teammates. `corner`: Inbox and ⋯ at the bottom left of a window under 1280px, and while the page loads. `note`: the restart that waits.
- `TeammateList.tsx`: the main teammate in a tile, the others as rows under "Others", each with what it runs on (`modelWords.ts`); on a computer a row dragged onto the tile becomes the main one (dnd-kit, mouse only). Also the + that makes a new one at once, and the phone's button with its sheet. The server gives the order; `useSteady.ts` holds it still while the pointer or the keyboard is in the list, or the sheet is open.
- `ChatPane.tsx`: one chat's header, menu and windows (`ChatSearch.tsx`, `ChatRulesDialog.tsx`). "Make main" in the menu does the same as the drag. Under it either `LiveChat.tsx` (the newest messages, the reply being written, the message box) or `PastChat.tsx` (around a message the search found).
- `makeMain.ts`: the change of the main teammate, of this page only: shown at once, saved, then a message with Undo; a failed save puts the earlier one back.
- `usePageChat.ts`: one chat's entries, a page at a time, with every ticket they name as it is now.
- `chatRows.ts` (tested without a page), `ChatEntries.tsx`, `TicketRows.tsx`, `markDone.tsx`: the rows. An answer is plain text with one face on its name line. The board's news has no face: each ticket has a row with its state once; an older line says what happened then ("Asked you"), only a ticket's newest row says how it is now and has its question and button. A row with nothing to do is one line. A reply's suggested answers still come inside its text, so `splitReplies` takes them out here.
- Ticket names in messages: the teammate writes "Cake menu (t_…)"; `ChatPane.tsx` wraps the chat in its own ticket links (`names`), so `chat/ticketChips.ts` hides the id, makes the title the link and opens it beside the chat. `withoutIds` in `chatRows.ts` takes the ids out of Copy, the teammate list and search hits.
- `TicketList.tsx`: all tickets of every board in the board's tiles, with Answer and Mark done, and Done today folded; used beside the chat and in the phone's sheet.
- `ticketWords.ts`: the groups, the states in words, and who is named where: a row names a teammate only when it isn't the main one, and a model only when the ticket has its own (`MatesContext` carries the teammates from `ChatPage.tsx`).
- Scroll bars: nothing at rest, a thin line while in use, wider under the mouse. `lib/scrollLine.ts` sets the marks here and in the ticket's frame; the look is "Quiet scroll bars" in `app/styles.css`. Phones keep their own.
- `TicketsSide.tsx`: the right side on a computer. A click turns the list into the ticket; the list stays behind it, so its scroll place does too.
- `TicketFrame.tsx`: the ticket beside the chat is the board's own page in a frame (`app/ticketFrame.ts` holds the mode and what the two pages say to each other). It loads with the first ticket and then stays, so the next one opens at once. The ticket's messages (Undo) show on the page around it.
- `TicketsLine.tsx`: the phone's tickets (the most important count) and their sheet; a ticket opens there as on the board, without a frame.
- `useChatPage.ts`: the switch, chats and count. `app/App.tsx` holds it, since the dock and the phone's bar need it too.
- `useAllTickets.ts`: every board's tickets, read once for the list, the phone's line and the numbers beside the teammates.
- `place.ts`: what the page shows (teammate, ticket). `app/App.tsx` keeps it, so Back, a reload and a new version return to it.

To take the page out again: this folder, `settings/ChatPageGroup.tsx`, `rust/board/src/chatpage/`, `quickchat/service/page.rs`, and what a search for `chatPage`, `chatpage` and `chat-page` finds.
