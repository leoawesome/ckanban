# looks

Looks: other ways to draw the board area (contracts/looks.md is the guide and the look kit's written contract). The
header, ticket window, chats, Inbox and settings stay the board's own; a look can only read what the kit sends and ask
to open a ticket, its chat or the Inbox.

- `kit.ts`: the kit, version 1 (pure, tested in `kit.test.ts`): the message types, `buildSnapshot` (from the tickets
  and Inbox the page already holds, every list capped by `LIMITS`), `diffEvents` (runs and questions), `shipEvent`,
  and `readRequest`, the only door back in (ready, open ticket / chat / inbox for ids the board holds).
- `frame.ts`: how a look runs locked down: two nested `sandbox="allow-scripts"` srcdoc frames, a content security
  policy that blocks every network request, and the host frame whose frame-src stops the look navigating away.
- `LookView.tsx`: the board area for a look: loads its page, sends `board`, `pictures` and `event` messages, opens
  what it asks for, and falls back to the plain board with a note when it isn't ready in `READY_MS`, fails, navigates
  or needs a newer kit. `LookArea` picks the plain board or the look.
- `useLookPictures.ts`: Claude's animal in every mood (flat SVG and the baked 3D loops, as data: URLs).
- `LookSwitch.tsx`: the Board / look switch and the Looks button (top bar on a computer; a row over the board and
  the More sheet on a phone), and `useLooksList` for the dialog. `LooksDialog.tsx`: the Looks list; `top` and
  `actions` are the places for the "New in this update" notice and the New look button.
- `lookChoice.ts`: the look in use, kept per device in localStorage (`ckanban.look`, `ckanban.lookOther`,
  `ckanban.lookOtherName`); Board is the default.
- `builtin.ts`: looks that ship with the app: a folder `builtin/<id>/` with `look.json` and `index.html`, written
  only against the kit like a user's look. `looksApi.ts`: the server's `GET /api/looks` and `GET /api/looks/:id`
  (`rust/src/looks/`), which read the user's looks in `<data>/looks/`.
- Making looks: `NewLookDialog.tsx` (New look and "Ask Claude to change it": a small job on this board, tagged `look`)
  and `lookTicket.ts` (pure, tested in `lookTicket.test.ts`: the job's text, which tells the run to write
  `<outputs>/look/` and call `install_look`; the look id from the words; the "Look folder" line that ties a ticket to
  its look). The Looks list shows open look tickets as "Claude is making it" rows, offers "Make a copy to change" on
  built-in looks (`POST /api/looks`, `addLook` in looksApi.ts) and the "New in this update" notice when the board's kit
  (`boardKit`, `whatsNew` from the guide) is newer than a look's. The install and its checks: `rust/src/looks/install.rs`
  (`ckanban look install`, `rust/src/cli/look.rs`; the MCP tool `install_look`, `rust/src/mcp/looks.rs`).
- Test looks: `test/fixtures/looks/` (a sample and a probe that tries every way out).

To take looks out: delete this folder and `rust/src/looks/`, and undo the few lines that use them (the report of
ticket t_20261214_4itj lists them). Nothing else reads their files or keys.
