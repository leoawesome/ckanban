# sharepage

The page of someone a ticket was shared with: `web/share.html`, opened at `/t/<share id>#<secret>` on the share's own web address. It has its own entry (`main.tsx`), without `App.tsx` and without the service worker, and its first bytes say nothing about the ticket.

- `SharePage.tsx`: the way in (name, waiting, not let in, in, ended). The secret is in memory only and leaves the address once they are in: never in storage or a log.
- `TicketPage.tsx`: the ticket with its tabs, their name, `here` every minute while on screen, the count in the tab's title, and the line when the owner's computer is asleep. The box that says where they are (`hello`) stands above the message box until they write or close it (`ckanban.share-hello:<share id>` in localStorage), then at the top of the chat. `SharedChat.tsx`, `SharedTasks.tsx`, `SharedHuddle.tsx` and `TicketDetails.tsx` are its parts; `useConversation.ts` and `useShareTickets.ts` load.
- `SharedKeys.tsx`: a key box the AI asked for, which the reader can fill in (`POST keys/:uuid`). Typed values live only in its state. A name the board has, one that can't be saved from here and a task's box stay the owner's.
- `later.ts`: loads the ticket's part; gone after a board update, the page loads itself again once.
- `pageText.ts`: the words and small rules, pure and tested.

Only addresses on the contract's list answer here (contracts/api.md "The colleague's page" and "What a person may read"). Parts of the board are reused inside `LookOnly` (`lib/lookOnly.ts`), which hides what only the owner can do; shared hooks that ask for more stay silent when `shareSid()` is set (`lib/shareMode.ts`). `SharePage.dom.test.tsx` opens every tab and fails on any other address: a new call goes in the contract and the server's list first, then in the test.
