# app

The shell of the web UI: the entry point (`main.tsx`), `App.tsx`, the header, phone navigation, command bar, keyboard shortcuts, panel state, live events, theme, and the global `styles.css` (design tokens at the top; the style checks in `scripts/style-scale.test.ts` read it here). Code here may import from every other folder.
`App.tsx` keeps the layout and wiring; its logic is split into `hash.ts` (URL and card focus), `appState.ts` (constants and saved state), and the hooks `useBoardData.ts`, `useInbox.ts`, `useInboxActions.tsx`, `useCardMoves.tsx` and `useAppKeys.ts`.

Keys: `useAppKeys.ts` hears the window-wide ones, `keynav.ts` holds their rules and the pages G then a letter opens (`GO_PAGES`), `GoTo.tsx` draws the "Go to…" list, `Shortcuts.tsx` lists every key. A new key goes in the `?` list, on its ⌘K entry and in its button's tip.

`PhoneNav.tsx`: the phone's bottom bar (Board, Inbox, Team, Menu), the Menu (`PhoneMenu`: plan usage, tiles, settings) and the plain action sheet other features use (`MoreSheet`). `App.tsx` makes one list of menu items; the Menu and the desktop ⋯ (`HeaderMenu.tsx`) each show part of it, and the command bar has everything (on a phone: the board search's All boards button).

Team and Memory are pages in the board's place (`openTeam`, `openMemory` in `App.tsx`; `phoneTab` says which page shows, on every width). Every way in goes through those two: dock, T, command bar, phone bar and Menu, notifications, chat cards, huddles, Board settings. `cameFrom` keeps where the user came from, so Back (one history entry for both pages) returns there, and an unsaved edit asks first. Only Terminal and Files are side panels (`panelState.ts`).

`liveEvents.ts`: one live connection per browser. The tab holding the "ckanban-events" Web Lock opens `/api/events`, relays every event on a BroadcastChannel and sends a heartbeat each second; a visible tab that hears nothing for 5 s takes the lock over (`steal`), the leader lets go when the page freezes or is put away, reopens a connection that gave up, and every take-over makes each tab refetch once.

`Shortcuts.tsx` also holds the B / ⌘B board switcher: main boards first, then a folded "Less used" group (the board's `lessUsed` flag, set from each row's ⋯ menu through `PATCH /api/profiles/:slug`). The order comes from `lib/boardOrder.ts`, which the header menu, ⌘K and the 1…9 and `[` `]` keys share.

`CommandBar.tsx` (⌘K) names each ticket's place as the board does (`placeOf` in `features/board/columns.ts`), except that a running one outside In Progress says Running. Other boards' rows bring `tracking` and `familyWorks`; Need me comes from the Inbox list. It also lists "In chats": messages from every board's ticket chats that have every typed word (the daemon's `GET /api/chat-search`); picking one opens that chat at the message (`features/chatsearch/`). With chat messages the tickets stop at five (two on a phone), then a "More tickets" row; titles that only hold the letters scattered show when nothing else matches.
