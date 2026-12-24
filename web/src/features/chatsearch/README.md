# chatsearch

Search every ticket's chat from ⌘K (the "In chats" group in `app/CommandBar.tsx`) and jump to the message.

- `chatJump.ts`: the jump asked for by a click, kept until the ticket panel and its chat take it (`TicketDrawer.tsx`
  opens the Chat tab, `features/chat/Chat.tsx` loads older pages until the message is there, scrolls and rings it).
  A task found by its title uses it too, without a message, to open the task's panel over its main ticket.
- `chatHits.ts`: which letters of a snippet to highlight (the same matching as the daemon's).

Two places ask it, through one wait and cache (`useChatSearch` in `app/CommandBar.tsx`): ⌘K, and `ChatLine`, the line
under the board's search that says how many messages match and opens ⌘K with the same words.

The search itself is the daemon's: `GET /api/chat-search` (contracts/api.md), answered from a background index of
user and Claude messages (`rust/board/crates/sessions/src/sessions/chat_index.rs`).
