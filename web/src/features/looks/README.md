# looks

Looks: other ways to draw the board area (contracts/looks.md is the guide and the look kit's written contract). The
header, ticket window, chats, Inbox and settings stay the board's own; a look can only read what the kit sends and ask
to open a ticket, its chat or the Inbox.

- `kit.ts`: the kit, version 5 (pure, tested in `kit.test.ts`): the message types, `buildSnapshot` (from the tickets
  and Inbox the page already holds plus Done's first page, every list capped by `LIMITS`), `diffEvents` (runs and questions), `shipEvent`,
  and `readRequest`, the only door back in (ready, open ticket / chat / inbox for ids the board holds).
- `frame.ts`: how a look runs locked down: two nested `sandbox="allow-scripts"` srcdoc frames, a content security
  policy that blocks every network request, and the host frame whose frame-src stops the look loading another
  address. Chrome still looks up that address and connects to it first, so a look can send data out in the host name;
  a look that tries is switched off. Kit 4: a look's `drag` note (kept in the host frame, `DRAG_MS`) lets a long mouse
  drag still give its one move; `frame.test.ts` runs the host's script on its own.
- `LookView.tsx`: the board area for a look: loads its page, sends `board`, `pictures` and `event` messages, opens
  what it asks for (one open per tap), answers every `move` with `moved` (kit 4: ok, or a short why) and every `page` with `paged` (kit 5, built-in
  looks only: one Done page from the server per ask via App's `donePage`, one at a time; the last `PAGED_IDS` paged ids
  open like held ones), and falls back to the plain board with a note when it isn't ready in
  `READY_MS`, fails or needs a newer kit. A look that tries to leave its page is switched off (`switchOffLook` in
  lookChoice.ts) until the user picks it again. `LookArea` picks the plain board or the look, and shows that note.
- `useNewestDone.ts`: the newest shipped for every look's `done.recent`: Done's first page from the server (App's
  `donePage`), asked when a look runs and when Done changes, one at a time; a failed ask keeps the last list.
  `newestShipped` in kit.ts puts the page's live changes over it.
- `lookTrust.ts` (tested in `lookTrust.test.ts`): looks this device allowed. A look that isn't built in (`user:<id>`)
  runs only after Use it in a note over the plain board, and only for the exact page allowed: localStorage
  `ckanban.lookAllowed`, a list of { key, hash } with a SHA-256 of the page's html, at most `MAX_ALLOWED` (20; the
  oldest drops and just asks again). The hash is the browser's `crypto.subtle` on https and localhost, and
  `sha256.ts` (the same SHA-256 in plain code) on plain http, as on a phone opening the Mac's address. The check sits
  in LookView's load, the one place a look's frame is made, so the switch, Use in the Looks list, the remembered
  choice on load, the phone row and Try again all go through it. Not now picks Board; the switch keeps the look on
  its other side, and picking it there asks again. Touch points, to take it out: LookView.tsx (the `ask` state, its
  note, the check in the load effect), lookChoice.ts (`switchOffLook` calls `disallowLook`), the guide's paragraph in
  contracts/looks.md, and the tests in `LookView.dom.test.tsx`.
- `useLookPictures.ts`: Claude's animal in every mood (flat SVG and the baked 3D loops, as data: URLs).
- `LookSwitch.tsx`: the Board / look switch and the Looks button (top bar on a computer; a row over the board and
  the More sheet on a phone), and `useLooksList` for the dialog. `LooksDialog.tsx`: the Looks list; `top` and
  `actions` are the places for the "New in this update" notice and the New look button.
- `lookChoice.ts`: the look in use, kept per device in localStorage (`ckanban.look`, `ckanban.lookOther`,
  `ckanban.lookOtherName`); Board is the default. It also knows when the plain board is showing (`useBoardShowing`:
  Board chosen, or the look fell back, so the phone header shows the board's own search), and keeps a starting mark
  (`ckanban.lookStarting`) so a look that hung the page isn't started again on the next load until Try again.
- `LookView.dom.test.tsx`: LookView and the choice in a happy-dom page (fallbacks, the hang mark, the phone search).
- `builtin.ts`: looks that ship with the app: a folder `builtin/<id>/` with `look.json` and `index.html`, written
  only against the kit like a user's look. `looksApi.ts`: the server's `GET /api/looks` and `GET /api/looks/:id`
  (`rust/src/looks/`), which read the user's looks in `<data>/looks/`.
- `builtin/office/`: Office, the first built-in look (kit 2): one table per feature in progress with its lead Claude
  and open tasks (role ring, badge and A/B account), a planning corner, a backlog shelf and your desk (letters that
  need you, the Review tray, the Done shelf). A tap opens a small card, then the ticket's chat; the letters open the
  Inbox. "shipped" flies a box to the Done shelf; "landed" makes the table's crew jump, then frees the table. To take
  it out, delete the folder.
- Making looks: `NewLookDialog.tsx` (New look and "Ask Claude to change it": a small job on this board, tagged `look`)
  and `lookTicket.ts` (pure, tested in `lookTicket.test.ts`: the job's text, which tells the run to write
  `<outputs>/look/` and call `install_look`; the look id from the words; the "Look folder" line that ties a ticket to
  its look). The Looks list shows open look tickets as "Claude is making it" rows, offers "Make a copy to change" on
  built-in looks (`POST /api/looks`, `addLook` in looksApi.ts) and the "New in this update" notice when the board's kit
  (`boardKit`, `whatsNew` from the guide) is newer than a look's. The install and its checks: `rust/src/looks/install.rs`
  (`ckanban look install`, `rust/src/cli/look.rs`; the MCP tool `install_look`, `rust/src/mcp/looks.rs`).
- Delete (LooksDialog.tsx, tested in `LooksDialog.dom.test.tsx`): your own looks only, not while Claude works on one.
  It asks first; `deleteLook` (`DELETE /api/looks/:id`, the user only) moves the folder to the looks folder's `.old/`;
  the look in use here goes back to Board (`forgetLook`) and loses its allowed mark (`disallowLook`); the toast's Undo
  (`restoreLook`, `POST /api/looks/:id/restore`) puts the newest kept copy back. Another device with it chosen shows
  the plain board with a note once the look is gone (LookView).
- `lookTicketsKept.ts` (tested in `lookTicketsKept.test.ts`): the look tickets this browser started (localStorage
  `ckanban.lookTickets`, at most 10), so the Looks list shows them on every board with the board's name and "Open its
  ticket". While the list is open it checks each one on another board with one `GET` of that ticket, and drops it
  once it is in Review or Done, gone, or its new look is in the folder.
- Test looks: `test/fixtures/looks/` (a sample and a probe that tries every way out).

To take looks out: delete this folder and `rust/src/looks/`, and undo the few lines that use them (the report of
ticket t_20261214_4itj lists them). Nothing else reads their files or keys.
