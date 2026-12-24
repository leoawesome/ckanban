# recap

The "Since you left" window: after more than an hour away from the board on this device, one window lists what
changed on every board meanwhile, in three groups (Needs you, Still working, Finished). Each row opens its ticket. Needs
you and Still working show every ticket; Finished shows the newest 5, then up to 30, then how many more are in Done.
Tickets that only kept working don't open it.

- `recap.ts`: no React. When this device was away (`checkRecap`: the last-seen time in localStorage, `ckanban.recap.seenAt`),
  the on/off setting (`ckanban.recap.on`, on by default), and the window's texts. Tests in `recap.test.ts`.
- `useRecap.ts`: checks on opening the page, on showing it again and once a minute while it is shown (a Mac that slept
  with the page open), saves the time when the page is hidden, and loads `GET /api/tickets?scope=since` (the server
  picks and groups the cards: `rust/board/crates/data/src/index/recap.rs`, see `contracts/api.md`). A ticket or message
  opened by a tapped alert (`ALERT_OPENS`, or a page loaded with `?from=notif`) comes first: the window waits, or closes
  when it was up, until the user is back on the board. The last-seen time stays meanwhile, so nothing is missed.
  A ticket left open that is in the list itself under Needs you or Finished holds the window the same way (`hasNews`), and
  so does typing in any open ticket or message (words in the focused field, or a key in the last 5 seconds). Typing on the
  board only delays it. A request without an answer is tried again every 3 seconds, 5 times, and when the live connection
  is back.
- `RecapDialog.tsx`: the window (`Modal.tsx`: centred on a computer, a bottom sheet on a phone). Back from a ticket it loads
  the list again and returns to the same row, or the next one when that ticket has left its group (`returnRow`).
- `RecapSection.tsx`: the "When I come back" switch in Notifications.
