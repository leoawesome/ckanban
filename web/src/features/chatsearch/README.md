# chatsearch

Search every ticket's chat from ⌘K (the "In chats" group in `app/CommandBar.tsx`) and jump to the message.

- `chatJump.ts`: the jump asked for by a click, kept until the ticket panel and its chat take it (`TicketDrawer.tsx`
  opens the Chat tab, `features/chat/Chat.tsx` loads older pages until the message is there, scrolls to it and releases any hold on an open question form).
  A task found by its title uses it too, without a message, to open the task's panel over its main ticket.
- `chatHits.ts` and `passage.ts`: the snippet, phone excerpt and jump use the shortest stretch containing
  every query word in any order, earliest on a tie. Matches start words (Han characters anywhere).
  Only matching letters are marked. If formatting hides a word, the jump uses the first visible match
  or rings the message when none are visible.

Two places ask it, through one wait and cache (`useChatSearch` in `app/CommandBar.tsx`): ⌘K, and `ChatLine`, the line
under the board's search that says how many messages match and opens ⌘K with the same words.
While the index is building, each answer schedules another quiet request three seconds later.
The board line pauses under the bar. After More messages only the longer answer refreshes. A failure waits for Retry.

The search itself is the daemon's: `GET /api/chat-search` (contracts/api.md), answered from a background index of
user and Claude messages (`rust/board/crates/sessions/src/sessions/chat_index.rs`).
