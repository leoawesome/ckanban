# helper

The alerts job and the Inbox (the code still says "helper"; on screen it is the teammate that does the job): its status and messages (`helper.ts`, `AlertsMate.tsx` and `alertsMateText.ts` for that teammate's name and face, `Needs.tsx`, `Inbox.tsx`: the desktop pill and the list it shares), the Inbox page of both layouts with urgent alerts above the tickets (`InboxPage.tsx`; `inboxRows.ts` gives each ticket one row and the badge its number), alert rule cards, notification settings and phone push (`push.ts`, `PushSection.tsx`, and `PushHint.tsx`, the "Get told on this phone" offer on the phone's Alerts page), Inbox row swipes on touch screens (`SwipeRow.tsx`, numbers in `swipe.ts`) and the installed app's icon badge (`appBadge.ts`; the service worker `web/public/sw.js` sets it too when a push carries a `badge` number), and the sounds on this device (`sounds.ts` the choices and the rules as plain functions, `soundPlayer.ts` the Web Audio, `useBoardSounds.ts` when App plays them, `SoundsSection.tsx` the Notifications pane).

The one-time notice about alerts (`HelperNotice` in `../chat/Messages.tsx`) waits until the board has a ticket that finished or needs the user (`noticeDue` in `helper.ts`), so a new board starts without it.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).
