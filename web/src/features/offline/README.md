# offline

The strip under the header while the board (the daemon) doesn't answer this page, over the faded board:
amber "The board is restarting itself. This page comes back on its own." after a few seconds down, then after about
5 minutes red "The board couldn't restart itself after 3 tries" with `ckanban fix` and Try again (asks at once).
The page keeps asking quietly and the strip goes when the board answers; the live connection's reconnect refetches.

Whether the board answers is `lib/boardDown.ts` (timings and the check, tested with a fake clock): a request with no
answer (`lib/api/request.ts`) or the live connection dropping (`onLost` in `app/liveEvents.ts`) starts it. While it
isn't "up", error toasts are held (`components/toast.tsx`) and App hides the update banner, so only one line shows.
