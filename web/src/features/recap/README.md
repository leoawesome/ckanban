# recap

The "Since you left" window: after more than an hour away from the board on this device, one window lists what
changed on every board meanwhile, in three groups (Needs you, Finished, Still working). Each row opens its ticket.

- `recap.ts`: no React. When this device was away (`checkRecap`: the last-seen time in localStorage, `ckanban.recap.seenAt`),
  the on/off setting (`ckanban.recap.on`, on by default), and the window's texts. Tests in `recap.test.ts`.
- `useRecap.ts`: checks on opening the page, on showing it again and once a minute while it is shown (a Mac that slept
  with the page open), saves the time when the page is hidden, and loads `GET /api/tickets?scope=since` (the server
  picks and groups the cards: `rust/board/crates/data/src/index/recap.rs`, see `contracts/api.md`).
- `RecapDialog.tsx`: the window (`Modal.tsx`: centred on a computer, a bottom sheet on a phone).
- `RecapSection.tsx`: the "When I come back" switch in Notifications.
