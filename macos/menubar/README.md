# macos/menubar: the menu bar app "ckanban status"

A small native Mac app (AppKit, one Swift file, no Xcode project) that shows from the menu bar whether any run on any
board needs the user or looks stuck. It is separate from the board's server so the server gets no UI loop.

- `Sources/main.swift`: the whole app. Every 5 seconds (timer tolerance 2 s, so macOS can group wake-ups) it asks the
  board's `GET /api/activity` (contracts/api.md, "Activity for the menu bar") on `localhost`, at the port the board
  uses (the launchd plist's `CKANBAN_PORT` / `CKANBAN_HOME`, then `config.json`'s `port`, else 7777). Read only.
- The icon is the ckanban mark as a template image (macOS tints it for a light or dark menu bar) with a dot: red when
  any run looks stuck, orange when any needs the user, none otherwise; dimmed while the board doesn't answer.
- The menu: a summary line, then Needs you (board name), Looks stuck ("quiet N min") and Working (run time); a click
  opens `<board>/#/<board>/<ticket>` in the default browser. Then Open board, Open at login and Quit.
- Open at login: `SMAppService.mainApp` on macOS 13 and later, a LaunchAgent (`io.ckanban.status`) on 11 and 12. The
  app's first start turns it on (the installer starts it once); after that it is the user's choice.
  `ckanban-status --login off` turns it off and quits (used by `ckanban uninstall`).
- `Info.plist`: `LSUIElement` (no Dock icon), macOS 11 or later, local network only.

## Build and run from source

```bash
scripts/build-menubar.sh dev "$TMPDIR/mb"        # both chips, ad-hoc signed
CKANBAN_STATUS_NO_LOGIN=1 open "$TMPDIR/mb/ckanban status.app"
```

For development: `CKANBAN_STATUS_URL=http://localhost:7790` points it at another board, `CKANBAN_STATUS_NO_LOGIN=1`
leaves Open at login alone, `CKANBAN_STATUS_DUMP=1` prints the icon's dot and the menu after the first answer and quits
(a check without a screen), `CKANBAN_STATUS_OPEN_MENU=1` opens the menu once (screenshots),
`CKANBAN_STATUS_APPEARANCE=dark|light` forces the menu's look. The daemon's `CKANBAN_STUCK_MS` shortens the stuck time.

## Release and install

`release.yml` builds it with `scripts/build-menubar.sh`, signs it with the Developer ID (hardened runtime, identifier
`io.ckanban.status`), notarizes and staples it, and publishes `ckanban-status.zip` with a line in `SHA256SUMS`.
`install.sh` and `npx ckanban` (`npm/lib/install.js`) check the zip against `SHA256SUMS`, put the app in
`~/Applications` and start it (`CKANBAN_NO_MENUBAR=1` skips it; a release without the zip is skipped quietly).
`ckanban uninstall` turns Open at login off, quits it and removes it. `ckanban update` doesn't replace it yet: running
the installer again does.
