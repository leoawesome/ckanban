# helper

The helper and the Inbox: its status and messages (`helper.ts`, `Needs.tsx`, `Inbox.tsx`: the desktop pill and the list it shares), the phone's Inbox tab with urgent alerts above the tickets (`InboxPage.tsx`), the desktop Alerts bell in the top bar (`AlertsBell.tsx`), helper rule cards, notification settings and phone push (`push.ts`, `PushSection.tsx`, and `PushHint.tsx`, the "Get told on this phone" offer on the phone's Alerts page), Inbox row swipes on touch screens (`SwipeRow.tsx`, numbers in `swipe.ts`) and the installed app's icon badge (`appBadge.ts`; the service worker `web/public/sw.js` sets it too when a push carries a `badge` number), and the sounds on this device (`sounds.ts` the choices and the rules as plain functions, `soundPlayer.ts` the Web Audio, `useBoardSounds.ts` when App plays them, `SoundsSection.tsx` the Notifications pane).

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).
