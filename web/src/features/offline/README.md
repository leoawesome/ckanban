# offline

The strip under the header while the board (the daemon) doesn't answer this page, over the faded board:
an amber connection warning after a few seconds, then after about 5 minutes a red reminder to check the
connection and the board computer. Try again checks immediately. Suggest `ckanban fix` only if the board
also fails to open on that computer. Silence alone doesn't tell the page whether the board restarted.
The page keeps asking quietly and the strip goes when the board answers; the live connection's reconnect refetches.

Whether the board answers is `lib/boardDown.ts` (timings and the check, tested with a fake clock): a request with no
answer (`lib/api/request.ts`) or the live connection dropping (`onLost` in `app/liveEvents.ts`), or the page coming back after a while away (`onReturn` there), starts it. While it
isn't "up", the errors of loading in the background are held (`quiet` in `components/toast.tsx`) and App hides the update
banner, so only one line shows. A tap that failed still says so. A view that shows "Couldn't load ..." loads by itself once
the board answers again (`hooks/useLoadAgain.ts`).
