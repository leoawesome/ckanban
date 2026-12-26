# chatpage

The Chat page (trial): the user talks to one main teammate for all boards, it hands the work to tickets, and the board writes in the chat when one of them needs the user or is done, and wakes the teammate for the ones that finished or got stuck. API: `contracts/api.md` "Chat page"; files: `contracts/data-files.md` (`chat-page/...`). Off until the user switches it on; then nothing here writes, sends, wakes or runs, but for reminders set before (`remind.rs`).

A chat is the teammate's home chat (`crates/runloop/src/quickchat/service/home.rs`) on one board, the chats' home. This folder adds what is around the messages. `Place` (home board, teammate's id) names a chat everywhere.

- `mod.rs`: `ChatPage`, its services (`Deps`) and `write_line`, the one way a line gets into a chat.
- `settings.rs`: the switch, the home board and the page's own main teammate (`main_of`: the picked one, else the default one). `ChatPage::home()` is None while the page is off: ask it first in anything that acts by itself.
- `chats.rs`: the list of chats, one chat's entries and sending. The turn itself (the line of waiting messages, the page's rule, the start of a new session when the chat is long) is in `quickchat/service/page.rs`. Messages (rows of the home chat) and lines come from two places and are put together by time; a page is read from the newest back, and `older` names the place where the next one starts.
- `lines.rs`: the board's lines, one file per chat and month, only ever added to. A line's `key` says what it stands for, so the same event is never written twice. A line keeps what happened; how the ticket is now is asked fresh (`tickets.rs`).
- `tickets.rs`: a ticket's state in the page's words, and the list of all tickets. Both use the Inbox's own rules from the index in memory. `answer` is the open question with all its choices, so the page can answer it in place, and its `buttons` the quick buttons its chat shows now (`index/reply_here.rs` in the data crate); the ticket's `POST .../chat` refuses an answer to an older one.
- `handed.rs`: which chat handed out which ticket, and what the chat was last told of it; the last chat gets its news. `Ear` hears of hand-outs from the ticket writes and the run loop (`tickets/chat_page.rs` in the data crate), by the pass of whoever asked; it also says which teammate writes (`writer`), so a ticket reads `Message from @pip on the Chat page: ...` and leaves Backlog. A new way for an AI to make, start or write to a ticket must call `tickets.handed_out`.
- `news.rs`: watches those tickets and writes their lines, without an AI; and tells the teammate at the next message what happened meanwhile, with every part of an open question and its choices. Its head says how a line is written exactly once. It also removes a deleted board's chats.
- `others.rs`: the tickets no chat handed out: their "Needs you" line in the main teammate's chat, what counts as that, and which are taken as told (the first start, a new board, the page off and on). They are in `others.json`, never in `handed.json`, so nothing here takes them for a chat's own. `news.rs` calls it from the same look.
- `wake.rs`: when a ticket finished or got stuck, wakes its chat's teammate to deal with it: which news wake, how those that come close together share one wake, what the teammate is told, and when a ticket has woken it often enough. The reply itself is `quickchat/service/wake.rs`; it is never the user's turn.
- `answers.rs`: a ticket's question answered in the chat (`answer_ticket`), with the user's own words copied by the board from the message of this turn (`page_turn` in `quickchat/service/page.rs`), never from the caller; `runloop/chat_answer.rs` puts them in the ticket.
- `rules.rs`: what the user told a teammate to keep for this page. `search.rs`: older messages. `remind.rs`: a reminder that is due.
- `routes.rs`: the web API. Who may do what is decided before it, in `answer_chatpage` (`rust/src/board_mode.rs`).

Crates below this one (`runloop`, `schedules`, `helper`, `data`) can't call in here: they get hooks, set in `rust/src/board_mode.rs`, as `PageHooks` in `quickchat/service/page.rs`.

Tests: `test/contract/chatpage*.test.ts`, `cargo test -p ckanban-board --lib chatpage`. To look at the page: `bun run practice-board chat`.
