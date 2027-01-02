# ckanban CLI contract

What the `ckanban` command does today (Bun + TypeScript), written so a Rust port can match it. Sources: `src/cli/cli.ts` (dispatch, daemon management, artifact, remote, call), `src/cli/ticket-cli.ts` (profiles, ticket, mcp subcommands), `src/cli/client.ts` (HTTP client and text formatters), `src/mcp/server.ts` (stdio MCP server), `src/browser/browser-mcp.ts`.

Where something can't be told from the code, this file says so.

## 1. Basics

### Invocation and dispatch

`process.argv[2]` is the command. Unknown or missing command: prints the usage text (section 1.6) to **stdout**; exit 0 when no command was given, exit 1 for an unknown one (this includes `--help` and `-h`, which are not recognized).

| Command | Handler |
|---|---|
| `dev`, `start` | run the daemon in the foreground (`startDaemon()` in `src/cli/daemon.ts`) |
| `install` | write the launchd plist and start it |
| `restart [--now]` | graceful or forced daemon restart |
| `uninstall` | remove phone access, MCP registrations and launchd jobs |
| `fix` | check the daemon and reload its launchd job at once when it isn't running (section 2) |
| `watchdog` | one check by the watchdog launchd job (section 2); on Linux it does nothing and exits 0 |
| `stop` | Linux only: stop the board (section "Linux") |
| `open` | open the board in the browser |
| `update` | self-update the release binary |
| `remote on\|off\|status` | phone access over Tailscale |
| `artifact publish\|read ...` | claude.ai artifacts via a local Claude Code session |
| `profiles` | list boards |
| `ticket ...`, `tickets ...` | ticket subcommands (both spellings are identical) |
| `call <service> <tool> [json]` | automation check scripts only |
| `mcp` (no further args) | stdio MCP server |
| `mcp install\|uninstall\|status` | register the MCP server with Claude Code / Codex |
| `browser-mcp --id ... --dir ...` | internal: one run's browser MCP server (not in usage text) |
| `connection-mcp --id ... --claim ...` | internal: one run's tool server for one ckanban connection (not in usage text) |
| `--version`, `-v`, `version` | print the version |

### How the CLI finds the daemon

- Port: `Number(process.env.CKANBAN_PORT) || config.port`, where `config` is `<root>/config.json` merged over the default `{ "port": 7777, "prPollMinutes": 5 }`. A missing or unparsable `config.json` gives the default. `CKANBAN_PORT=0` or a non-number falls through to the config.
- Data root `<root>`: `process.env.CKANBAN_HOME ?? ~/.claude-kanban`.
- `CKANBAN_PARENT_PID` (test copies only): when it holds a pid, the daemon checks that process every 5s and, once it is gone (or, if it was the daemon's own parent, once the daemon is handed to another parent), stops as on SIGTERM. The contract tests and the speed check set it to their own pid. Unset, nothing is watched.
- Base URL for `BoardClient` (profiles, ticket, call, mcp tools): `http://127.0.0.1:<port>` (IPv4 literal, because the daemon only listens on 127.0.0.1 and checks the Host header).
- `restart`, `update`, `open`, `install` output and `browser-mcp` use `http://localhost:<port>` instead.
- The daemon accepts a local request only when `Host` is `localhost:<port>` or `127.0.0.1:<port>`, and, for non GET/HEAD requests, when `Origin` is absent or is `http://localhost:<port>` / `http://127.0.0.1:<port>`. The CLI never sends `Origin`.

### Auth and identity headers

The user's own terminal needs no token. The client adds these headers when the matching env var is set (all optional):

| Header | Value from | Sent on |
|---|---|---|
| `content-type: application/json` | always when there is a body | every request with a body |
| `x-ckanban-quick-chat` | env `CKANBAN_QUICK_CHAT` | every request |
| `x-ckanban-team-pass` | env `CKANBAN_TEAM_TOKEN`, the live pass the board gives each run, chat reply, visiting teammate, huddle seat and quick chat (api.md "Who is calling"); left out when `CKANBAN_ASK` is set | every request |
| `x-ckanban-ask` | env `CKANBAN_ASK` | every request of an ask_ticket answer, instead of the ones above and below |
| `x-ckanban-run` | env `CKANBAN_TICKET` (`<slug>/<ticket id>`) | every request from the CLI; the changing calls and chat reads of the MCP tools |
| `x-ckanban-source: mcp` | constant | huddle, huddle preset, schedule run and job calls (`as()` in client.ts) |
| `x-ckanban-huddle-agent` | env `CKANBAN_HUDDLE_AGENT` | every request from the CLI; the MCP calls that send `x-ckanban-source` |

`ckanban call` sends its secret in the JSON body (`token`), not a header.

### HTTP error handling (BoardClient.req)

- `fetch` throws (daemon down, refused): error text `ckanban daemon not running, run \`ckanban install\` or \`ckanban dev\`` (constant `DAEMON_DOWN`).
- Status 204: result is `undefined`.
- Non-2xx: error text is the JSON body's `error` field, else `<METHOD> <path> failed: <status>`.
- "Long" calls (setup, take-device, merge-into-main, land, automation-call, loops/test) pass `timeout: false` to Bun's fetch so they can wait minutes.

### Errors and exit codes

- `profiles`, `ticket`, `tickets`, `call` and `mcp <sub>` run inside `board()`: a `ClientError` or `AgentError` prints its message alone (no stack) to **stderr** and exits **1**.
- Any other exception is uncaught: Bun prints it with a stack trace and exits non-zero (1 in practice; not pinned by code).
- Success exits 0 (implicit).
- Other per-command exit codes are listed with each command.

### Usage text (exact, printed for an unknown or missing command)

The first line contains an em dash in the source. `${TICKET_USAGE}` is the block in section 3.

```
ckanban — kanban board for your AI teammates

Usage:
  ckanban dev          Run the server in the foreground
  ckanban start        Same as dev (used by launchd)
  ckanban install      Install and start the launchd background daemon (macOS)
  ckanban restart      Restart the daemon once no run is active (after pulling or building changes)
                       --now: restart at once (cut-off replies resume after the restart)
  ckanban uninstall    Stop and remove the launchd daemon, turn off phone access and remove the MCP
                       from Claude Code and Codex (your boards stay)
  ckanban fix          The board isn't opening? Checks it and starts it again if macOS couldn't
  ckanban watchdog     One check by the watchdog launchd runs every minute (used by launchd)
  ckanban open         Open the board in your browser
  ckanban update       Update to the latest release; the board restarts once nothing is running
  ckanban remote on|off|status
                       Phone access over Tailscale (tailnet only, your login only)
  ckanban remote cloudflare status|key|setup|emails|off
                       Phone access through Cloudflare at your own address, with an email login
  ckanban artifact publish <file> [--url <artifact url>] [--title <title>]
                       Publish a page to claude.ai (works from headless board runs)
  ckanban artifact read <url> [--out <file>]
                       Save an artifact's page source to a local file
  ckanban call <service> <tool> ['<json arguments>']
                       From an automation's check script: call a tool of a service connected for automations
${TICKET_USAGE}
  ckanban --version    Print the version

```

(`console.log` adds one more newline after the template's trailing newline.)

## 2. Daemon management commands (src/cli/cli.ts)

### Linux

On Linux (`rust/src/cli/systemd.rs`) the service commands use a systemd user service instead of launchd; the rest of
this file describes the Mac. The usage text's service lines say so (`start` "used by the systemd service", `install` "a
systemd user service", and a `stop` line; no `watchdog` line).

- `install`: when `systemctl --user show-environment` fails (no systemd user session), prints one line saying so and
  how to start the board by hand (`ckanban start` in a terminal) and exits 0, writing nothing. Otherwise writes
  `$XDG_CONFIG_HOME/systemd/user/ckanban.service` (default `~/.config/...`; tests: `CKANBAN_SYSTEMD_DIR`,
  `CKANBAN_SYSTEMD_UNIT`): `ExecStart=<exe> start`, `Restart=always`, the same PATH as the plist, `HOME`,
  `CKANBAN_SERVICE=systemd`, output appended to `<root>/daemon.log`; then `daemon-reload`, `enable`, `restart`. Stdout
  as on the Mac (`Installed <unit file>`, `Board: ...`, `Logs: ...`), plus a line about `loginctl enable-linger` when
  the user's services stop at logout.
- `restart [--now]`: with the service, as on the Mac with `systemctl --user restart` in place of `kickstart`. Without
  it, a board started by hand gets the quiet restart (it starts itself again in its terminal, `main.rs`); `--now`
  stops it. Not running: exit 1.
- `stop`: `systemctl --user stop`, or SIGTERM to the ckanban process holding `<root>/board.lock` (from /proc/locks),
  waiting up to 40 s.
- `uninstall`: as on the Mac, then `disable --now`, the unit file removed, `daemon-reload`; the same two last lines.
- `fix`: another program has the port → the Mac's sentence, exit 1; the board answers → nothing to fix; the service is installed → `systemctl --user restart` and up to 30 s for
  it to answer; else how to start it.
- `open`: `xdg-open`, else prints the address. No unit file and no board that answers: as on the Mac.

### `ckanban dev` / `ckanban start`

Runs `startDaemon()` in the foreground. No args. Port as in section 1, listens on 127.0.0.1. launchd runs `start` (via the plist's program args). Output: daemon logs on stdout/stderr (under launchd they go to `<root>/daemon.log`).

### `ckanban install`

1. `mkdir -p <root>` and the plist's folder.
2. Writes `~/Library/LaunchAgents/io.ckanban.daemon.plist` (label `io.ckanban.daemon`). Program args: `[execPath]` for the release binary, `[execPath, <src>/cli.ts]` from source, and `plistXml` (`src/cli/launchd.ts`) appends `start`. `PATH` in the plist is the current `PATH` entries plus `~/.local/bin`, `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`, de-duplicated, in that order. Log file `<root>/daemon.log`. `HOME` = home dir.
3. `launchctl bootout gui/<uid>/io.ckanban.daemon` (silent), waits up to 5 s (50 x 100 ms) for `launchctl print` to fail, then `launchctl bootstrap gui/<uid> <plist>` up to 5 tries, 500 ms apart. Once bootstrap works: `launchctl kickstart gui/<uid>/io.ckanban.daemon` (no `-k`; its exit code is ignored), since launchd can hold back RunAtLoad and KeepAlive starts (`pended nondemand spawn = speculative`, `runs = 0`) but not a kickstart.
4. On failure: stderr `launchctl bootstrap failed`, exit with bootstrap's exit code.
5. On success, stdout:

```
Installed /Users/<you>/Library/LaunchAgents/io.ckanban.daemon.plist
Board: http://localhost:<port>
Logs: <root>/daemon.log
```

The plist (`plistXml` in `src/cli/launchd.ts`), exact. `{ARG}` stands for one line per program argument; `{PATH}`, `{HOME}` and `{LOG}` (used twice) for the values above. Every value is XML-escaped: `&` → `&amp;`, `<` → `&lt;`, `>` → `&gt;` (quotes are left as they are). The file ends with one newline after `</plist>`.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.ckanban.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>{ARG}</string>
    <string>start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>{PATH}</string>
    <key>HOME</key>
    <string>{HOME}</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>{LOG}</string>
  <key>StandardErrorPath</key>
  <string>{LOG}</string>
</dict>
</plist>
```

The plist is written before `launchctl` runs, so it stays in place when bootstrap fails.

6. Then the watchdog job: writes `~/Library/LaunchAgents/io.ckanban.watchdog.plist` (`watchdog_plist_xml` in `rust/src/cli/launchd.rs`: program args `[execPath, "watchdog"]`, the same `PATH`, `HOME` and `LANG`, `StartInterval` 60, `RunAtLoad` false, no `KeepAlive`, output to `<root>/daemon.log`) and loads it the same way as step 3 (bootout, wait, bootstrap). Failure only warns on stderr: `Couldn't set up the watchdog that restarts the board when macOS can't (<reason>); the board works without it.`; the exit stays 0.

Tests may set `CKANBAN_LAUNCHD_LABEL` (the daemon's label; the watchdog's becomes `<label>.watchdog`) and `CKANBAN_LAUNCHAGENTS` (the plists' folder) for `install`, `restart`, `uninstall`, `fix` and `watchdog`.

### `ckanban restart [--now]`

`--now` is detected anywhere in argv.

1. `launchctl print gui/<uid>/io.ckanban.daemon`; if non-zero: stderr `daemon not installed; run: ckanban install`, exit 1.
2. Without `--now`: `POST http://localhost:<port>/api/restart`, body `{}`, `content-type: application/json` and the identity headers, 5 s timeout. Reply JSON `{ running: number }`. A network error or non-2xx means "can't ask" (null).
3. Result:
   - null (or `--now`): `launchctl kickstart -k gui/<uid>/io.ckanban.daemon` (output inherited); non-zero exit is passed through as the exit code. Then stdout `Restarted. Board: http://localhost:<port>`.
   - `running == 0`: stdout `Restarting. Board: http://localhost:<port>`.
   - `running == N > 0`: stdout (one line):

```
Restart waiting: N runs are active. New work keeps starting; the board restarts as soon as nothing is running (after 6 hours it holds new work and restarts within 2 minutes). Use `ckanban restart --now` to restart at once.
```

  ("1 run is" when N is 1, "N runs are" otherwise; 6 is `RESTART_QUIET_MAX_MS / 3600000`, 2 is `RESTART_MAX_WAIT_MS / 60000`.)

The board starting again when launchd holds that back (`pended nondemand spawn`; `rust/src/cli/start_again.rs`): the daemon, at start and only when launchd runs it (`launchctl print` of its job shows its pid or its parent's), starts one `/bin/sh` helper in its own process group that sleeps on a pipe the daemon holds open, until the daemon is gone. Then it waits up to 60 s for the daemon's pid to be gone and runs `launchctl kickstart gui/<uid>/io.ckanban.daemon` (no `-k`: nothing happens when launchd already started it; it fails when the job was unloaded).

- After `POST /api/restart`: without a further wait. After a crash, a force-kill or a failed start: without one when the daemon had run for 5 minutes, else after 10 s, then 20, 40, 80, 160 and at most 240 s for each further one started within 5 minutes of the one before.
- After SIGTERM or SIGINT (`bootout`, `kickstart -k`, a logout, `kill`): the helper ends and starts nothing.
- `<root>/start-again`: one line, `<helper pid> <its start, epoch seconds> <count, 0 to 5>`, written by each helper as it starts. A waiting helper ends when it finds another pid there.
- A board started by hand gets no helper.

### `ckanban uninstall`

1. If phone access is on: turns it off (15 s limit). Failure: stderr `Couldn't turn off phone access (<reason>); run "ckanban remote off" later.`
2. Checks Claude Code and Codex registrations (15 s limit); failure: stderr `Couldn't check Claude Code and Codex (<reason>); run "ckanban mcp uninstall" later.` For each registered agent (skipping Claude when its CLI isn't found) removes it; failure: stderr `Couldn't remove ckanban from <Claude Code|Codex> (<reason>); run "ckanban mcp uninstall --<claude|codex>" later.`
3. `launchctl bootout gui/<uid>/io.ckanban.watchdog` (silent) and deletes its plist; then `launchctl bootout gui/<uid>/io.ckanban.daemon` (output inherited, exit code ignored), deletes the plist, and deletes the watchdog's files in `<root>` (`watchdog.json`, `watchdog-notices.json`, `daemon-restarting`, `watchdog.lock`) and `start-again`.
4. If `~/Applications/ckanban status.app` (the menu bar app) exists: runs its `ckanban-status --login off` (10 s limit; turns Open at login off), `pkill -x ckanban-status`, removes the app and prints `Removed the ckanban status menu bar app` (failure: stderr `Couldn't remove <path> (<reason>); drag it to the Bin to remove it.`).
5. stdout `Uninstalled ckanban daemon` and `Your boards stay in <root> and the program in <path of this program>.`, exit 0. Board data and the program are kept.

### `ckanban watchdog` and `ckanban fix`

`rust/src/cli/watchdog.rs`. launchd runs `watchdog` every 60 s; it checks once and exits 0, printing nothing. The port and `<root>` are read as the daemon reads them, the daemon plist's `EnvironmentVariables` first (`plutil -convert json`), then this process's env: `CKANBAN_HOME` (else `HOME/.claude-kanban`), `CKANBAN_PORT` (else `port` in `<root>/config.json`, else 7777). Every `launchctl`, `plutil` and `osascript` call is killed after 10 s (`CKANBAN_CHILD_LIMIT_MS` in tests; `bootout` 30 s). Files in `<root>`: `watchdog.json` (state: `downSince`, `reloads`, `lastReloadAt`, `gaveUp`, `unloadedByWatchdog`, `healthySince`, `lastCheckAt`; removed when empty), `watchdog-notices.json` (queued notices `[{at, kind: "reload"|"reload-failed"|"gave-up", text}]`, at most 20), `daemon-restarting` (restart marker: epoch ms; written by `restart` before `kickstart -k` and by the daemon as it stops, removed when the daemon is listening again), `watchdog.lock` (flock: `watchdog` exits when another run holds it; `fix` waits up to 30 s, then prints `Another check of the board is running right now. Run ckanban fix again in a minute.`, exit 1).

1. TCP connect to `127.0.0.1:<port>` (2 s). Accepted: healthy, `fix` prints `The board is running fine at http://localhost:<port>. Nothing to fix.` Before that `fix` (never `watchdog`) asks `GET /api/health` (3 s): only when an answer comes without `"claude":` in it, it prints `Another program uses port <port>, so the board can't start. Close it, or set another port in <root>/config.json, for example "port": 7790, then run: ckanban restart` (7791 when 7790 is the taken one) and exits 1. No answer in time or a closed connection: running fine, since a slow board looks the same. The state resets at once, or after reloads only once the board has answered for 5 minutes (`healthySince`), so a daemon that dies soon after each start is still capped at 3 reloads.
2. `launchctl print gui/<uid>/io.ckanban.daemon` fails: the job isn't loaded (the user stopped it): `watchdog` does nothing, unless `unloadedByWatchdog` (its own reload booted it out and bootstrap failed): then it counts as down, as in 3. `fix` loads it from its plist (bootout, wait, bootstrap as in install) and prints `The board was stopped. Starting it again...`; no plist: `The board isn't set up to run in the background. Run: ckanban install`, exit 1. No answer from `launchctl print` within its limit (a very busy Mac) says nothing about the job: `watchdog` does nothing and keeps its state for the next check; `fix` reloads as in 3.
3. `watchdog` only: gave up earlier, or the restart marker is under 2 minutes old: nothing. Otherwise it reloads once the board has been down for 3 minutes across runs (and 3 minutes after the last reload), at most 3 reloads in a row. A gap of over 3 minutes since the last run that found it down (the Mac slept) restarts the 3 minutes. Still down 3 minutes after the third: it gives up (`gaveUp`), shows one macOS notification (`osascript`, title `ckanban`: `The board couldn't restart itself after 3 tries. Run ckanban fix or restart your Mac.`) and waits for the board to answer for 5 minutes or for `fix`.
   A reload uses the plist in `launchctl print`'s `path = ...` (else `~/Library/LaunchAgents/<label>.plist`); a missing file is a failed reload with no bootout. Otherwise `bootout`, a wait of up to 42 s for the job to be gone (`launchctl kill SIGKILL` after 36 s: the daemon's shutdown may take 35 s), then `bootstrap` up to 5 times and, once it works, `kickstart` as in install. Then it removes the restart marker (the daemon wrote it as the bootout stopped it). Bootstrap failing with the job not loaded sets `unloadedByWatchdog`.
4. `fix` reloads at once (no wait, no marker check), resets the give-up, prints `The board isn't answering: <why>. Reloading it...`, then waits up to 20 s: `Done: the board is back at http://localhost:<port>.` (exit 0), or `Reloaded, but the board isn't answering yet. Check again in a minute; if it stays down, restart your Mac. Log: <root>/daemon.log` (exit 1). Reload failing: `macOS refused to start the board (<launchctl bootstrap exit N | its launchd file <path> is missing>). Restart your Mac, then run ckanban fix again. Log: <log>` (exit 1).
5. Every reload and giving up appends a line `ckanban watchdog <local time>: ...` to `<root>/daemon.log` and queues a notice (with date and time, e.g. `Sat 5 Dec at 14:05`): `reload` only when bootstrap worked, else `reload-failed`. When the daemon starts it sends the queued notices as one helper message (the helper's channels: this Mac, phones, the web address) and deletes the file; after a `gave-up` only it and later notices are told.
6. Setting up the watchdog job (`ensure_watchdog` in `launchd.rs`): `fix` (after its check) and the daemon at start (only when `launchctl print` of its own job shows its pid or its parent's, i.e. launchd runs it; off the async threads) write `io.ckanban.watchdog.plist` when it is missing or differs (program: the daemon plist's `ProgramArguments[0]` when it is a `ckanban-rs`, else this binary; the daemon's `PATH` and `HOME`; output to the daemon's `<root>/daemon.log`) and load it (bootout, wait, bootstrap) when it was written or isn't loaded. The daemon's own plist is only read, never written. No daemon plist: nothing. Failure: `fix` warns on stderr `Couldn't set up the watchdog that restarts the board when macOS can't (<reason>); the board works without it.`; the daemon logs it.

### `ckanban open`

Runs `open http://localhost:<port>`, exit 0 (the `open` exit code is not used). Without the background service (no daemon plist and its job isn't loaded) it does so only when `GET /api/health` (3 s) is answered by a board, for example one started by hand; else it prints `The board isn't set up to run in the background. Run: ckanban install` and exits 1. Plain `npx ckanban` then runs `install` itself.

### `ckanban update`

- From source (version `dev`, no `CKANBAN_VERSION` at build time): stdout ``Running from source: use `git pull && bun run build:web && scripts/build-rust.sh && ckanban restart`.``, exit 0. A release binary (`scripts/build-bin.ts`) does the rest below (`rust/src/cli/update.rs`).
- The same steps as the board's Update now (`POST /api/update`), shared in `rust/src/self_update.rs`. Every failure exits 1 with one stderr line ending `Nothing was changed.`, and nothing is replaced.
- Gets the latest release from `https://api.github.com/repos/leoawesome/ckanban/releases/latest`. Unreachable: stderr `Couldn't reach GitHub to check for updates. Nothing was changed.`
- Not newer than this version (dotted numbers, as `/api/version`'s `updateAvailable`): stdout `Already on the latest version (v<VERSION>).`, exit 0.
- Needs assets `ckanban-darwin-<arch>` and `SHA256SUMS`; missing: stderr `Release v<ver> has no version for this Mac's chip (<arch>). Nothing was changed.` or `Release v<ver> has no checksum list, so the download can't be checked. Nothing was changed.`
- stdout `Updating v<old> → v<new>…` (arrow and ellipsis characters in the source).
- Download error: stderr `The download failed (<status> <statusText>). Nothing was changed.` Checksum mismatch: stderr `The download didn't match its checksum, so it may be damaged or tampered with. Nothing was changed.`; no entry: `The release's checksum list has no entry for <asset>, so the download can't be checked. Nothing was changed.`
- Holds an flock on `<execPath>.update.lock` for the swap (held by another update: stderr `Another update is running right now. Nothing was changed.`). Writes its own `<execPath>.new-<pid>-<nanos>` (a fresh file, never through a link), chmod 755. `codesign` and `--version` each get 30 seconds (then killed; a hanging `--version` is `doesn't start`). Before the swap: on macOS `codesign --verify --strict` must accept it, from the same Apple team as the running binary when that has a Developer ID (stderr `The downloaded app's signature doesn't check out. Nothing was changed.`), and `<new> --version` must print the release's version (stderr `The downloaded app says it is version <v>, not v<new>. Nothing was changed.` or `The downloaded app doesn't start. Nothing was changed.`), with `.new` removed. Then renames over `execPath` and writes `last-update.json` (`{from, to, at}`) in the data folder. If the launchd job exists: quiet restart as in `restart` (falls back to `kickstart -k`).
- stdout `Updated to v<new>.` plus one of: nothing (daemon not installed), ` The board restarts as soon as nothing is running (N runs are active now; new work keeps starting meanwhile); then refresh the board.` ("1 run is" when N is 1), or ` The board restarts now; refresh it in a moment.`

### `ckanban --version` / `-v` / `version`

stdout: `VERSION` alone, e.g. `0.18.1`. From source it prints `dev` (the build defines `CKANBAN_VERSION`; unset means `dev`).

## 3. Board commands (src/cli/ticket-cli.ts)

### Ticket usage block (`TICKET_USAGE`, exact)

```
  ckanban profiles     List boards (profiles) and their folders
  ckanban ticket list [--status <s>] [--query <words>] [--limit <n>] [--after <id>] [--include-tool]
                       Open work (not Done) newest first, 100 at a time; --status done pages
                       through Done, --query finds tickets by words in any column (at most 100)
  ckanban ticket show <id> [--comments-before <n>]
  ckanban ticket routines ID [JSON]   View or manage a teammate’s Look around
  ckanban ticket bots   List saved teammate IDs and availability
  ckanban ticket create --title <t> [--kind <kind>] [--body <md> | --body-file <f>] [--status <s>] [--mode interview|auto] [--needs <r1,r2>] [--tags <t1,t2>] [--teammate <teammate-id>] [--provider claude|codex|gemini|grok]
  ckanban ticket update <id> [--title <t>] [--body <md> | --body-file <f>] [--status <s>] [--mode <m>] [--needs <r1,r2>] [--tags <t1,t2>] [--show-on-board true|false] [--tracking true|false] [--provider claude|codex|gemini|grok|default]
  ckanban ticket move <id> <status>
  ckanban ticket chat <id> <message>
  ckanban ticket comment <id> <text>
  ckanban ticket stop <id>
  ckanban ticket delete <id> [--force]
  ckanban ticket setup [<board>/]<id>
                       Install a ticket's project dependencies (the board's setup command)
                       in its copy of the folder; waits until done. Runs ask for this.
  ckanban ticket take-device <name> [<name>...]
                       Inside a board run: take shared devices for this ticket just before
                       using them (all at once; waits up to 4 minutes, then call again).
  ckanban ticket release-device [<name>...]
                       Let go of them (all of this run's devices when no name is given).
  ckanban ticket report-bug [<id>] --title <t> [--body <md> | --body-file <f>] [--with-ticket] [--with-log] [--preview]
                       File a ckanban bug as a public GitHub issue. Needs gh, else prints a
                       link. Nothing of ticket <id> goes along unless named: --with-ticket
                       (title, description, last result), --with-log (its last run's log).
                       --preview sends nothing and prints the exact text.
                       Ticket commands act on the board whose folder contains the current
                       directory; --profile <slug> picks another. --json prints raw JSON.
                       --body - / --body-file - read the description from stdin.
  ckanban mcp          Run the board's MCP server on stdio (for Claude Code, Codex, ...)
  ckanban mcp install [--claude] [--codex]
                       Register the MCP server with Claude Code and/or Codex (default: both)
  ckanban mcp uninstall [--claude] [--codex]
  ckanban mcp status   Show where the MCP server is registered
```

### Argument parsing (`parseArgs`)

- `--name value` and `--name=value` set a flag. `--` ends flags (the rest is positional). A lone `--` or any arg not starting with `--` is positional. Single-dash args (`-x`) are positional.
- Boolean flags (take no value): `json`, `claude`, `codex`, `no-logs`, `include-tool`, `with-ticket`, `with-log`, `preview`.
- Any other `--name` as the last arg: error `--<name> needs a value` (exit 1).
- The value after a non-boolean flag is taken even if it starts with `--`.
- Unknown flags are accepted and ignored.
- A flag given twice: the last one wins.
- `--body` / `--body-file`: both given: error `use --body or --body-file, not both`. Value `-` reads all of stdin (UTF-8). `--body-file <path>` reads that file.
- `--needs a,b`: split on commas, trimmed, lowercased, empty dropped. `--needs ""` gives an empty list.
- `--tags a,b`: split on commas, then `normalizeTags` (`src/board/tags.ts`).
- Status values (`parseStatus`): trimmed, lowercased, runs of spaces/dashes become `_`; must be one of `backlog, planning, ready, in_progress, review, done`. Else error `invalid status "<s>"; use one of: backlog, planning, ready, in_progress, review, done`.
- Mode values (`parseMode`): `interview` or `auto` (case-insensitive). Else error `invalid mode "<s>"; use interview or auto`.
- A missing required positional: error `usage: ckanban <usage>` with the usage shown per command below.

### Picking the board (profile)

For every ticket subcommand except `report-bug` without an id, `take-device` and `release-device`:

1. `GET /api/profiles` (one call per command).
2. Explicit name: `--profile <slug>`, else the profile part of `CKANBAN_TICKET` (`<slug>/<id>`). Matched by exact slug, then by name case-insensitively. No match: error `no profile "<x>". <profile list text>`.
3. Else the profile whose `path` (realpath) is the deepest folder containing the realpath of the current directory.
4. Else, if the cwd is inside a git worktree, the same lookup on the main checkout (`git rev-parse --path-format=absolute --git-common-dir`, then its parent).
5. Else error `no profile matches <cwd>; pass a profile. <profile list text>`.

### Inside board runs

Every ticket subcommand works inside a run, a chat reply, a huddle seat and a quick chat, as it does for the user: the
request carries the run's identity and its live pass, and the daemon answers 403 when the run has ended. An ask_ticket
answer (`CKANBAN_ASK` set) only reads the ticket it is asked about: every command but `ticket show` and the version
fails before any HTTP call with

```
an ask_ticket answer can only read its own ticket (ckanban ticket show <id>).
```

### `--json`

Every board command accepts `--json`: it prints `JSON.stringify(data, null, 2)` of the daemon's answer (shape noted per command) instead of the text.

### `ckanban profiles [--json]`

- Route: `GET /api/profiles`. Answer: `[{ name, slug, path, baseBranch, running? }]`.
- Text (`profileList`):

```ts
if (!profiles.length) return "No profiles yet; add one on the board first.";
return "Profiles:\n" + profiles.map((p) => `  ${p.slug}  (${p.name}, ${p.path})`).join("\n");
```

Example:

```
Profiles:
  kanban  (kanban, /Users/leo/dev/github/leoawesome/kanban)
  notes  (Notes, /Users/leo/Documents/notes)
```

### `ckanban ticket list [--status <s>] [--query <words>] [--limit <n>] [--after <id>] [--include-tool] [--profile <slug>] [--json]`

- Route: `GET /api/profiles/<slug>/tickets?scope=list[&status=<s>][&tool=1][&q=<trimmed query>][&limit=<n>][&after=<id>]` (`URLSearchParams` order: scope, status, tool, q, tags, limit, after; the CLI never sends `tags`). `--limit` is sent only when it is a number > 0 (floored).
- Daemon side (`listScope` in `src/board/ticket-scope.ts`): newest first by id. Default page 100; max 500 without a query, 100 with a query. No status and no query: every column except Done, with `doneLeft` counting the skipped Done tickets. A query matches lowercase substring of `id\ntitle\nbody` in every column (or only `status`), capped to the newest 100 (no further pages). Tool tickets are skipped unless `tool=1`.
- Answer (`TicketListPage`): `{ tickets: TicketInfo[], total, matched?, doneLeft, next: string | null }`. `--json` prints this.
- Text (`ticketListText`, exact code):

```ts
const what = q.query?.trim() || q.tags?.length
  ? `matching ${[q.query?.trim() ? `"${q.query.trim()}"` : "", ...(q.tags ?? []).map((g) => `#${g}`)].filter(Boolean).join(" ")}${q.status ? ` in ${q.status}` : " in any column"}`
  : q.status ? `in ${q.status}` : "open work (not Done)";
const lines: string[] = [];
if (!page.tickets.length) lines.push(`Board ${slug}: no ${what === "open work (not Done)" ? "open tickets (not Done)" : `tickets ${what}`}${q.after ? ` after ${q.after}` : ""}.`);
else {
  const shown = page.tickets.length < page.total ? `${page.tickets.length} of ${page.total}` : `${page.total}`;
  lines.push(`Board ${slug}, ${what}, newest first: ${shown}${q.after ? ` (after ${q.after})` : ""}.`, ...page.tickets.map(listedLine));
}
if (page.next) lines.push(`More: ${more(page.next)}.`);
if (page.matched && page.matched > page.total) lines.push(`${page.matched} tickets match; only the newest ${page.total} are listed: narrow the query or add a status.`);
if (page.doneLeft) lines.push(`${page.doneLeft} Done ticket${page.doneLeft === 1 ? "" : "s"} not listed: ${doneHint}.`);
return lines.join("\n");
```

  For the CLI, `doneHint` is `use --status done, or --query`, and `more(after)` is:

```ts
`ckanban ticket list ${again ? `${again} ` : ""}--after ${after}`
// again = ["--status <raw status as typed>", "--query <JSON-quoted query>", "--limit <n>", "--include-tool"] (those given), joined by spaces
```

- One ticket line (`ticketLine`, shared with `ticket update` and `ticket move`):

```ts
function state(t) {
  const bits = [t.status];
  if (t.running) bits.push("running");
  else if (t.outcome) bits.push(t.outcome);           // done | blocked | failed | stopped | needs_input | limit
  if (t.attention?.kind && !t.running) bits.push(`waiting: ${t.attention.kind}`);
  return bits.join(", ");
}
const extra = [
  t.feature ? "open feature" : null, t.kind ? t.kind : null,
  t.parentId ? `in plan ${t.parentId}` : null, t.needs?.length ? `needs ${t.needs.join(", ")}` : null,
  t.tags?.length ? t.tags.map((g) => `#${g}`).join(" ") : null,
].filter(Boolean);
return `${t.id}  [${state(t)}]  ${t.title}${extra.length ? `  (${extra.join("; ")})` : ""}`;
```

  Separators are two spaces. In a list a Done ticket's line ends with when it was finished, in local time (`listedLine`; `update`, `move` and groups don't have it):

```ts
const listedLine = (t) => ticketLine(t) + (t.status === "done" && t.doneAt ? `  done ${localTime(t.doneAt)}` : ""); // "  done 2026-12-26 17:20"
```

Example (`ckanban ticket list --limit 3` on a board with more open work):

```
Board kanban, open work (not Done), newest first: 3 of 41.
t_20261115_cot1  [in_progress, running]  Write the API and data contract  (open feature; build; #rust)
t_20261114_k2m9  [review, needs_input]  Phone Move to opens the next card  (needs emulator; #ui)
t_20261114_a7qz  [backlog]  Explore a Rust port of the daemon
More: ckanban ticket list --limit 3 --after t_20261114_a7qz.
1204 Done tickets not listed: use --status done, or --query.
```

Empty example: `Board kanban: no open tickets (not Done).` With a query: `Board kanban: no tickets matching "rust" in any column.`

### `ckanban ticket show <id> [--comments-before <n>] [--profile <slug>] [--json]`

- Routes (in parallel): `GET /api/profiles/<slug>/tickets/<id>` and `GET /api/profiles/<slug>/tickets/<id>/comments?last=50[&before=<n>]`. `before` is sent only when `--comments-before` is a number >= 0 (floored).
- Comments answer: `{ comments: [{ id, author, text, at }], earlier, total }`.
- `--json` prints `{ ...ticket, comments, earlierComments: earlier }`.
- Text (`ticketText`, exact code):

```ts
const lines = [
  `${t.title}`,
  `id: ${t.id}`,
  `status: ${state(t)}`,
  ...(t.status === "done" && t.doneAt ? [`done: ${localTime(t.doneAt)}`] : []),   // "done: 2026-12-26 17:20", local time
  `mode: ${t.mode ?? "auto"}`,
];
if (t.jobId) lines.push(`job: ${t.jobId} (created by this one-time job; see list_jobs)`);
if (t.scheduleId) lines.push(`schedule: ${t.scheduleId} (created by this schedule; see list_schedules)`);
if (t.parentId) lines.push(`plan: child of ${t.parentId}${t.planKey ? ` (key ${t.planKey})` : ""}`);
if (t.partOf) lines.push(`part of: ${t.partOf} (get_family lists its whole family)`);
if (t.madeFrom) lines.push(`asked for in the chat of: ${t.madeFrom}`);
if (t.dependsOn?.length) lines.push(`depends on: ${t.dependsOn.join(", ")}`);
if (t.needs?.length) {
  const r = t.resources;
  const now = r?.holding ? " (in use by this ticket)" : r?.waitingFor.length ? ` (waiting for ${r.waitingFor.join(", ")})` : "";
  lines.push(`needs: ${t.needs.join(", ")}${now}`);
}
if (t.tags?.length) lines.push(`tags: ${t.tags.join(", ")}`);
if (t.suggestedTags?.length) lines.push(`suggested tags (not kept yet): ${t.suggestedTags.join(", ")}`);
if (t.userWait) lines.push(`waiting on the user: ${t.userWait}`);
if (t.branch) lines.push(`branch: ${t.branch}`);
if (t.prUrl) lines.push(`pr: ${t.prUrl}`);
if (t.lastActivity) lines.push(`activity: ${t.lastActivity}`);
if (t.error) lines.push(`error: ${t.error}`);
lines.push("", t.body.trim() || "(no description)");
if (comments.length) {
  lines.push("", earlier?.count ? `Comments (the last ${comments.length}; ${earlier.count} earlier not shown: ${earlier.how}):` : "Comments:");
  for (const c of comments) lines.push(`- ${c.author} (${c.at}): ${c.text}`);
}
return lines.join("\n");
```

  For the CLI, `earlier.how` is `ckanban ticket show <id> --comments-before <earlier>`. `state(t)` is the same as in `ticket list`. Note `mode` falls back to `auto` when the ticket has none.

Example:

```
Write the API and data contract
id: t_20261115_cot1
status: in_progress, running
mode: auto
part of: t_20261110_rst0 (get_family lists its whole family)
tags: rust
branch: ck/t_20261115_cot1-write-the-api-and-data-contract-plus-out
activity: Writing contracts/cli.md

## Goal
Write the contracts a Rust port needs.

Comments (the last 50; 3 earlier not shown: ckanban ticket show t_20261115_cot1 --comments-before 3):
- user (2026-11-15T09:12:03.000Z): Keep it exact.
- claude (2026-11-15T09:40:11.000Z): First draft is in contracts/.
```

  (The `at` value is printed as the daemon sends it; the code doesn't reformat it. The example's ISO form is an assumption about the daemon's comment format.)

### `ckanban ticket bots`

Prints the Team response as JSON. Use a botId from teammates as the value of --teammate. An explicit provider must match the saved Agent.

### `ckanban ticket create --title <t> [--kind <kind>] [--body <md> | --body-file <f>] [--status <s>] [--mode interview|auto] [--needs <r1,r2>] [--tags <t1,t2>] [--teammate <teammate-id>] [--provider claude|codex|gemini|grok]`

- `--kind` accepts the same kinds as `create_ticket`, including `design`. It labels a standalone ticket. A running planner uses the board tool `create_ticket` for assigned tasks.
- Title: `--title`, else the positional args after `create` joined by spaces (so `ticket create Fix the login` works). Trimmed. Empty: error `usage: ckanban ticket create --title <t> [--kind <kind>] [--body <md>]`.
- Route: `POST /api/profiles/<slug>/tickets` body `{ title, body (default ""), status (default "backlog"), mode (default "interview"), needs? (only when non-empty), tags? (only when non-empty) }`.
- Text: `Created <id> on <slug> in <status> (<mode> mode): <title>`.

### `ckanban ticket update <id> [--title <t>] [--body ...] [--status <s>] [--mode <m>] [--needs ...] [--tags ...] [--show-on-board true|false] [--tracking true|false] [--provider claude|codex|gemini|grok|default]`

- Builds a patch: `title` (only if non-blank, trimmed), `body` (if given, even empty), `status`, `mode`, `needs` (if given, even empty), `tags` (if given), `showOnBoard` (must be literally `true` or `false`, else error `--show-on-board must be true or false`), `tracking` (`--tracking true|false`, else error `--tracking must be true or false`), `provider` (`claude`, `codex`, `gemini` or `grok`; `default` sends null: the ticket inherits its AI again; anything else: error `--provider must be claude, codex, gemini, grok, or default`). Once the ticket has a conversation, a change of AI hands it off (a new chat with a summary, the old chat kept; no extra flag; 409 while it runs or when the new AI isn't set up or is at its limit; see api.md "Hand-off to another AI").
- Empty patch: error `nothing to change: pass --title, --body, --status, --mode, --needs, --tags, --show-on-board or --tracking`.
- Missing id: error `usage: ckanban ticket update <id> [--title ...]`.
- Route: `PATCH /api/profiles/<slug>/tickets/<id>` with the patch.
- Text: `Updated <ticketLine>`.

### `ckanban ticket move <id> <status>`

- Status from the second positional or `--status`. Missing: error `usage: ckanban ticket move <id> <status>`.
- Route: `PATCH /api/profiles/<slug>/tickets/<id>` body `{ status }`.
- Text: `Updated <ticketLine>`.

### `ckanban ticket chat <id> <message>`

- Message: remaining positionals joined by spaces (trimmed), else `--message`. Missing: error `usage: ckanban ticket chat <id> <message>`.
- Route: `POST /api/profiles/<slug>/tickets/<id>/chat` body `{ text }`. Answer: the ticket.
- Text: `Sent to <id>; Claude is working on it.` when the answer has `running: true`, else `Sent to <id>.`

### `ckanban ticket comment <id> <text>`

- Text: remaining positionals joined, else `--text`. Missing: error `usage: ckanban ticket comment <id> <text>`.
- Route: `POST /api/profiles/<slug>/tickets/<id>/comments` body `{ text }`. Answer: the comment `{ id, author, text, at }`.
- Text: `Commented on <id>.`

### `ckanban ticket stop <id>`

- Route: `POST /api/profiles/<slug>/tickets/<id>/stop` body `{}`. Answer `{ stopped: boolean }`.
- Text: `Stopped the run on <id>.` or `<id> had no run to stop.`

### `ckanban ticket delete <id> [--force]`

- Route: `DELETE /api/profiles/<slug>/tickets/<id>` (no body; `--force`: `{ "force": true }`). Inside a run or chat,
  deleting work in progress is first answered with what would be lost (api.md "An AI deletes"); `--force` goes ahead.
- Text: `Deleted <id>.`; `--json` prints `{ "deleted": "<id>" }`.

### `ckanban ticket setup [<board>/]<id>`

- Allowed inside runs. Board: the part before `/`, else `--profile`, else the run's profile, else the cwd lookup.
- Routes: first `GET /api/profiles/<slug>/tickets/<id>/setup` (gives up after 2 s) for `{ running, runningMs, needed }`, then `POST /api/profiles/<slug>/tickets/<id>/setup` body `{}`, header `x-ckanban-run` when `CKANBAN_TICKET` is set; long wait.
- Text mode only (`--json` prints the answer alone), before the answer's text:
  - first line, at once: `running`: `Joining the setup already running for this ticket (started <wait> ago)…`; `needed`: `Starting the project setup (installing its dependencies)…`; neither: no line (the answer comes at once); the GET failed (an older daemon, or one too busy to answer in 2 s): `Running the project setup…`.
  - while the POST waits, every 30 s (`CKANBAN_SETUP_TICK_MS` overrides, for tests): `Still running the setup (<wait> so far)…`, counted from the setup's start when it joined one.
  - `<wait>`: `45s`, `2m 5s`, `1h 3m`.
- Answer `SetupOutcome`: `{ status: "ran", result: SetupResult }` or `{ status: "already-done" | "no-command" | "no-worktree" }`. `SetupResult` = `{ copied: string[], missing: string[], command, ok: boolean|null, exitCode: number|null, timedOut, output, durationMs }`.
- Text (`setupText`):
  - `already-done`: `Already done: this ticket's dependencies are installed.`
  - `no-command`: `Nothing to install: this board has no setup command.`
  - `no-worktree`: `Nothing to install: this ticket works in the project folder itself, not a separate copy.`
  - ran ok: ``Installed the project's dependencies in <secs>s (`<command>`).`` then a line `<ckanban-setup>{SetupResult JSON with every "<" written as the six characters \u003c}</ckanban-setup>` (the `result` object re-serialized compactly, keys in the order the daemon sent them).
  - ran and failed: ``\`<command>\` failed (exit <code or "signal">) after <secs>s. Last lines of its output:`` (or `timed out after <secs>s.`), then the output, then the `<ckanban-setup>` line.
- The board stops the setup command after 15 minutes with no new output (SIGTERM to its process group, SIGKILL 5 s later): the result has `timedOut: true` and its output ends with `(stopped: no output for 15 minutes)`.
- Exit: after printing, a failed run raises `Setup timed out.` or `Setup failed (exit <code|signal>).` on stderr, exit 1.

### `ckanban ticket take-device <name> [<name>...]` / `ckanban ticket release-device [<name>...]`

- Only inside a run: `CKANBAN_TICKET` must be `<slug>/<id>`, else error `ckanban ticket take-device works inside a board run, for its own ticket` (or `release-device`). No profile lookup.
- take: no names: error `usage: ckanban ticket take-device <name> [<name>...]`. Route `POST /api/profiles/<slug>/tickets/<id>/devices` body `{ action: "take", names }`, header `x-ckanban-run`, long wait (the daemon waits up to about 4 minutes). Answer `{ ok: true, names }` or `{ ok: false, names, place, usedBy: [{ id, slug?, title|null, ... }] }`. Text (`deviceTakeText`):
  - ok: `You have <names, comma-joined> now. Use it, then let go with release_devices as soon as you are done, so the next ticket can have it.`
  - not ok: `Still waiting for <names>: <"title" (slug), ...> has it; you are #<place> in line and keep that place. Do other work that doesn't need it if there is some, then call take_devices again with the same names (each call waits up to 4 minutes).` (when `usedBy` is empty the middle reads `other tickets are ahead of you`).
- release: Route same path, body `{ action: "release", names: [] }` (empty means all of this run's devices). Answer `{ released: string[] }`. Text `Let go of <a, b>.` or `Nothing to let go of.`
- Both always exit 0 on a daemon answer (a not-ok take is not an error).

### `ckanban ticket report-bug [<id>] --title <t> [--body <md> | --body-file <f>] [--with-ticket] [--with-log] [--preview]`

- Allowed inside runs. `--title` required (trimmed); else error `usage: ckanban ticket report-bug [<id>] --title <t> [--body <md> | --body-file <f>] [--with-ticket] [--with-log] [--preview]`.
- With an id, the profile is resolved as usual; without, no profile call.
- Route: `POST /api/bug-report` body `{ title, description (body or ""), profile?, ticketId?, include: ["env"] plus "ticket" with --with-ticket and "log" with --with-log, attach: those two again (left out when neither), source: "ai" when CKANBAN_TICKET is set else "cli" }`; with --preview to `POST /api/bug-report/preview`. Answer `{ url|null, fallbackUrl, error|null, screenshots: string[] }`, or for a preview `{ preview: true, title, body, screenshots }`.
- The report is public, so nothing of the ticket goes along unless named; both flags need an id (else the usage error). `--no-logs` is still accepted and does nothing. With an id and neither flag, the text ends with "The ticket's details and run log were left out (--with-ticket and --with-log add them)."
- `--preview` sends nothing and prints `Nothing was sent. This would be public on GitHub:`, the title and the exact text.
- Text (`bugReportText`): `Created <url>` or

```
Could not create the issue: <error>
Open this link to file it in the browser instead (title and body are prefilled):
<fallbackUrl>
```

  plus, when screenshots is non-empty, a line `<n> screenshot(s) from the ticket were not uploaded; ask the user to drag them into a comment on the issue.` Exit 0 in both cases.

### Unknown or missing ticket action

`ckanban ticket` alone or with an unknown action: stderr `usage:\n` + the ticket usage block, exit 1. Known actions: `list, show, create, update, move, chat, comment, stop, delete, report-bug, setup, take-device, release-device`.

## 4. Other commands

### `ckanban call <service> <tool> ['<json arguments>']`

- Checked in this order. Missing service or tool: stderr `usage: ckanban call <service> <tool> ['<json arguments>']`, exit 1.
- Only inside an automation check script: needs env `CKANBAN_CALL_TOKEN` (the daemon sets it, with `CKANBAN_PORT`, in the script's clean environment). Missing: stderr `ckanban call only works inside an automation's check script`, exit 1.
- Third arg defaults to `{}`; bad JSON: stderr `The arguments must be JSON, e.g. '{"limit": 20}'`, exit 1.
- Route: `POST /api/automation-call` body `{ token, service, tool, args }`, long wait. Answer `{ result }`.
- stdout: `result` as is when it is a string, else `JSON.stringify(result)` (compact, one line).

### `ckanban artifact publish <file> [--url <artifact url>] [--title <title>]` / `ckanban artifact read <url> [--out <file>]`

No HTTP and no daemon. First runs a headless `claude -p` with `CLAUDE_CODE_ARTIFACT=1` (only the `Artifact` and `Read` tools, no MCP servers, no hooks, one message: an update reads the live version and publishes in the same message) and reads the answer from its stream-json output; when its init event offers no `Artifact` tool (a Claude Code without the switch, or artifacts off), it falls back to a Claude Code session in a pseudo-terminal (or tmux when a pty isn't available). Both run in `<root>/artifact-helper`, model `CKANBAN_ARTIFACT_MODEL` or `haiku`, binary `CKANBAN_CLAUDE_BIN` or `claude`, 180 s timeout. The helper's env is the caller's env minus Claude Code parent markers (`CLAUDE_CODE_ENTRYPOINT`, `CLAUDECODE`, `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_SESSION_ATTENDED`, `CLAUDE_PID`, `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_CODE_MESSAGING_TOKEN`, `CLAUDE_CODE_EXECPATH`). Flags are read by simple `indexOf(name)`, not `parseArgs`.

- publish: file must exist, else stderr `no such file: <abs path>`, exit 1. Failure: stderr `artifact publish failed: <error>`, exit 1. Success stdout: the Artifact tool's own line, matched by `/Published (\S+) at (https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9-]+)/`, e.g. `Published /tmp/page.html at https://claude.ai/artifact/AbC123` (fallback `Published <file> at <url>`).
- read: failure stderr `artifact read failed: <error>`, exit 1. Writes the HTML to `--out` or `<tmpdir>/artifact-<last url segment>.html`; stdout `Saved <url> to <path>`.
- `artifact publish-output <file> [--name <output name>] [--url <artifact url>]` (internal: the Rust board's Share menu runs it): a Markdown file (by `--name`, else the file name) is made into a standalone page first, as the Share menu always did; anything but Markdown and HTML is refused. Prints the outcome as one JSON line and exits 0 either way: `{"ok":true,"kind":"publish","url":...,"text":...}` or `{"ok":false,"error":...}`.
- Anything else: stderr (two lines) `usage: ckanban artifact publish <file> [--url <artifact url>] [--title <title>]` / `       ckanban artifact read <url> [--out <file>]`, exit 1.

### `ckanban remote on|off|status`

No HTTP. Reads and writes `<root>/remote.json` (the daemon re-reads it) and drives the `tailscale` CLI (the Tailscale app's own binary when present, else `tailscale` on PATH) with `tailscale serve` to proxy to the phone listener on 127.0.0.1. Phone listener port: `CKANBAN_REMOTE_PORT`, else `config.json` `remotePort`, else board port + 1. No action means `status`.

- Off: stdout `Phone access is off.`; a warning goes to stderr as `Warning: <text>`.
- On: stdout

```
Phone access is on: <url>
Only <login> can open it, from devices on your tailnet (never public).

<QR code drawn in the terminal>
```

  When Tailscale is stopped or can't be checked, a blank line and `Tailscale is off on this Mac (state: <backendState>): phone can't connect. Open the Tailscale app; turn on "Launch Tailscale at login" in its Settings.` (or `Can't check Tailscale on this Mac: ...`) are inserted before the blank line and QR.
- Bad action: stderr `usage: ckanban remote on|off|status`, exit 1. A `RemoteError` (Tailscale missing, not signed in, port taken...): message on stderr, exit 1. Exact Tailscale command lines and error texts live in `src/integrations/remote.ts`; not repeated here.

### `ckanban remote cloudflare status|key|setup|emails|off`

Runs the same setup as `/api/remote/cloudflare*` (`api.md`, "Phone access through Cloudflare") on the same files
(`cloudflare.json`, `cloudflare-key.json`, `cloudflare-tunnel.json`); the running daemon follows `cloudflare.json`
within 5 s (opens its gate port, runs cloudflared). Gate port: `gatePort` from the running daemon's
`GET /api/remote/cloudflare`; `setup` refuses (stderr, exit 1) when the daemon doesn't answer. Inside a board run
(`CKANBAN_TICKET` set) `key`, `setup` and `emails` refuse (stderr `Changing phone access is disabled inside a board
run ...`, exit 1); `status` and `off` work. No command means `status`.

- `status`: `Phone access through Cloudflare is on: https://<host>` (or `isn't finished (for <host>).` / `is off.`),
  `Allowed emails: ...`, `Cloudflare key: saved on this Mac|not saved`, `Connector: connected|not connected (<state>)`
  while on, `Last phone visit: <ISO>`; when not on (or with an error) a blank line and each step as `  <label>: done|to
  do|working|failed|needs you` with its message on the next line, and for a missing key the key page link and `Then run:
  ckanban remote cloudflare key`.
- `key`: reads the key from a prompt that doesn't echo (a terminal) or stdin's first line; never an argument (an
  argument: stderr, exit 1). Checked with Cloudflare first; stdout `Key checked with Cloudflare and saved on this Mac.`
  then the status. `key --forget` removes it from this Mac.
- `setup --host <address> --email <email> [--email ...]` (also `--email a,b`): prints each step's label as `<label>...`,
  then `Set up. The board starts the connector within a few seconds ...` and the status (exit 0); a step that stops
  prints the status with its message, exit 1. Refusals (bad address or email, already on, another address still set up,
  a setup already running): stderr, exit 1.
- `emails --email ...`: changes the allowed emails (settings, then Cloudflare's rule); `off`: turns it off and removes
  what the board made in Cloudflare (the key stays). A part that couldn't be changed or removed: `Warning: <text>` on
  stderr, exit 0.
- Anything else: stderr usage (starts `usage: ckanban remote cloudflare status`), exit 1. `ckanban remote on|off|status`
  (Tailscale) is unchanged.

### `ckanban mcp install|uninstall [--claude] [--codex]` and `ckanban mcp status`

No HTTP. Neither flag means both agents. The registered command (`serverArgv`) is `[execPath, "mcp"]` for the binary or `[execPath, <src>/cli.ts, "mcp"]` from source.

- install, Claude Code: if `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`) already has `mcpServers.ckanban` with the same argv, nothing; else runs `claude mcp remove ckanban --scope user` (when an entry exists) and `claude mcp add --scope user ckanban -- <serverArgv...>` (binary `CKANBAN_CLAUDE_BIN` or `claude`, cwd home, 60 s timeout). Codex: edits `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) atomically, keeping the file's permissions; nothing when the entry already has the same argv. The old `[mcp_servers.ckanban]` table (and its sub-tables) is dropped, trailing whitespace trimmed, and this block appended after one blank line (or written alone when nothing else is left). Values are JSON strings; the args array has `", "` between items:

```toml
[mcp_servers.ckanban]
command = "<serverArgv[0]>"
args = ["<serverArgv[1]>", "mcp"]
```

  The file ends with one newline after the block. stdout per agent: `Claude Code: registered "ckanban" → <serverArgv joined by spaces>` / `Codex: registered "ckanban" → ...` (arrow character in the source).
- uninstall: Claude Code: `claude mcp remove ckanban --scope user` only when an entry exists. Codex: when an entry exists, the table is dropped, trailing whitespace trimmed and one newline added. stdout `Claude Code: removed "ckanban"` / `Codex: removed "ckanban"` (printed whether or not there was an entry).
- An agent counts as available (status) when its CLI is on PATH (`CKANBAN_CLAUDE_BIN` or `claude`; `codex`), and for Codex also when the config folder exists. "Registered" means an entry exists; "current" means its argv equals `serverArgv`.
- Errors (`AgentError`, stderr, exit 1): `Claude CLI not found (<bin>). Is Claude Code installed and on PATH?`, `claude mcp add failed: <last 3 lines>`.
- status: one line per agent: `<Claude Code|Codex>: <state><" (CLI not found)" when unavailable>  [<config path>]`, state is `not registered`, `registered`, or `registered with another command (<command>)`.
- Unknown or missing action (`ckanban mcp` with any other first argument): stderr `usage:` followed by the four `ckanban mcp` lines and the `Register...` line of the ticket usage block (in that block's order), exit 1.

### `ckanban connection-mcp --id <connection id> --claim <run secret>`

Internal, not in the usage text: the board adds one per connection that is on for the run's AI and board to the run's
tool servers (contracts/api.md, "Runs and connections"). Missing `--id` or `--claim`: stderr `usage: ckanban
connection-mcp --id <connection id> --claim <run secret>`, exit 1. Stdio JSON-RPC server (one JSON message per line):
answers `initialize` (echoing a known protocol version, else 2025-06-18), `ping`, `resources/list` and `prompts/list`
(empty) itself, and sends `tools/list` and `tools/call` as `POST http://127.0.0.1:<port>/api/connection-call`
`{claim, connection, method, params}` (300 s timeout), answering with the daemon's result unchanged. It holds no
sign-in and no service address. A refused or failed `tools/call` is a tool error (`isError: true`) with the board's
own words ("Notion is off for Codex on this board. Turn it on in Connections."); a refused `tools/list` is an empty
list (the reason goes to stderr). Requests are answered as they finish. Ends when its input closes, exit 0.

### `ckanban --check-send`

Claude's hook right before a Slack send tool in a ticket's run or chat (set by the board when it starts the run, never by hand). Reads the hook's JSON on stdin, asks `POST .../send-cards/check` with `CKANBAN_TICKET`, and exits 2 with the reason on stderr only when the board answers `stopped: true`. Anything else, also a board that doesn't answer within 4 seconds, exits 0 and the message goes.

### `ckanban browser-mcp --id <id> --dir <data folder> [--name <name>] [--out <folder>]`

With `--quick-chat`, every action requires a successful claim, including on shared browsers.
An unreachable board stops the call. The chat has no `browser_ask_sign_in` tool and saves screenshots
in the chat output folder prepared by the board. The normal run rules below apply otherwise.

Internal, not in the usage text: the board passes it in a run's `--mcp-config`. Missing `--id`/`--dir`: stderr `usage: ckanban browser-mcp --id <id> --dir <data folder> [--name <name>] [--out <folder>]`, exit 1 (`--claim <secret>`, `--trip` (a teammate's visit from the Chat page: a claim waits in line for a one-at-a-time browser, 5 minutes at most), `--single` and `--signed-in <json>` are optional and not in the usage text; `--signed-in` is `{own: [sites], others: [{name, server, sites}]}`, the sites the run's board browsers are signed in to, names only, and `browser_navigate` to a site only another of them is signed in to adds a line naming that browser). Stdio JSON-RPC server (one JSON message per line) with tools `browser_tabs`, `browser_navigate`, `browser_navigate_back`, `browser_snapshot`, `browser_click`, `browser_hover`, `browser_type`, `browser_press_key`, `browser_select_option`, `browser_evaluate`, `browser_wait_for`, `browser_take_screenshot`, `browser_file_upload`, `browser_page_log`, `browser_ask_sign_in`. `browser_navigate` and `browser_take_screenshot` take `size` (`phone`: 390x844 with touch, `desktop`, or `<width>x<height>`, each side 200 to 4000, with touch when under 1024 wide; anything else is an error naming these) and `dark` (true or false): set before the page loads or the picture is taken, kept for that tab until changed, and cleared before `browser_ask_sign_in` asks the user; while the current tab has such a size every answer has a line naming it. A hidden tab the run works in is drawn (a thrown-away picture every 250 ms, in the background) while `browser_evaluate` or `browser_wait_for` runs and for 2 s after an open, click, key, typing or script. `browser_navigate` adds a line when the page is a login page by the board's sign-in check (`sign_in.rs`). `browser_ask_sign_in` (`{site?}`) needs `--claim`: it sends `POST /api/board-browsers/<id>/sign-in-pause` `{token, site, url (the current tab's), waitMs}` (waitMs 240000, or `CKANBAN_SIGN_IN_WAIT_MS` when smaller) and says to call again while `waiting`; on `done` it reloads the run's tab (or opens the pause's page in a new tab of its own when that tab is gone) and says to carry on; on `expired` it says to stop as blocked. Without `--claim` it is an error saying to tell the user in the reply. With `--claim`, each tool call first sends `POST http://localhost:<port>/api/board-browsers/<id>/claim` `{token}` (90 s timeout; at most once a minute, and again when Chrome isn't answering; on every call for a one-at-a-time browser: `--single`, or `single: true` in the last claim answer); a refusal ends the call with an error (a 409 turn refusal with the board's own words), an unreachable board doesn't. Tabs: on a shared browser a run uses only tabs it opened (`browser_tabs` select of another tab is an error, the list marks those "(another task's or the board's: not usable)", and the current tab is never another run's); on a one-at-a-time browser the holder may select any web tab. close only closes the run's own tabs. Without it, when Chrome isn't answering it calls `POST http://localhost:<port>/api/board-browsers/<id>/ensure` (45 s timeout). `--out` defaults to `<dir>/../../browser-files/<id>`. Ends on SIGTERM, SIGINT or SIGHUP, or when its input closes (closes its tabs, at most 4 s), exit 0. Checked by `test/contract/cli-remote-browser.test.ts` against a fake browser, as is `remote on|off|status` with a stand-in Tailscale, and by `cli-browser-click.test.ts`, `cli-browser-hidden.test.ts` and `cli-browser-page-log.test.ts` against a real Chrome. With `--claim`, each tool call first sends `POST http://localhost:<port>/api/board-browsers/<id>/claim` `{token}` (90 s timeout; at most once a minute, and again when Chrome isn't answering; on every call for a one-at-a-time browser: `--single`, or `single: true` in the last claim answer); a refusal ends the call with an error (a 409 turn refusal with the board's own words), an unreachable board doesn't. Tabs: on a shared browser a run uses only tabs it opened (`browser_tabs` select of another tab is an error, the list marks those "(another task's or the board's: not usable)", and the current tab is never another run's); on a one-at-a-time browser the holder may select any web tab. close only closes the run's own tabs. Without it, when Chrome isn't answering it calls `POST http://localhost:<port>/api/board-browsers/<id>/ensure` (45 s timeout). `--out` defaults to `<dir>/../../browser-files/<id>`. Ends on SIGTERM, SIGINT or SIGHUP, or when its input closes (closes its tabs, at most 4 s), exit 0. Checked by `test/contract/cli-remote-browser.test.ts` against a fake browser, as is `remote on|off|status` with a stand-in Tailscale.

`browser_hover` (`{ref | selector, element?}`) moves the real mouse to the element's middle, also in a hidden tab, and leaves it there. It answers `The mouse is over it.`, or names what is on top of the element and got the mouse instead, and then the page's title and address.

`browser_page_log` (`{kind?: errors | console | requests}`) answers the current tab's log, oldest first, one line per entry: `console <level>: "<words>" at "<file>:<line>:<column>"`, `ERROR console: ...`, `ERROR uncaught: ...`, `ERROR browser: ...` (Chrome's own message), `request <method> <status> "<address>"`, `FAILED request <method> <status or reason> ...` (a 4xx, a 5xx or no answer). Kept in memory only, per tab: the last 100 errors, 100 other messages and 100 other requests; words are cut to 300 letters and addresses to 200, both in quotes, on one line and without hidden characters; user names and passwords in an address are left out, headers and bodies are never read. An answer holds at most 20,000 characters, the newest.
- Pages served from this Mac (`localhost`, `*.localhost`, 127.0.0.0/8, `[::1]`) are listened to (`Runtime`, `Log` and `Network` of Chrome's debugging protocol) before they load: a new tab opens empty first, and a tab on an outside page goes through an empty page, which `browser_navigate_back` skips. When a link on an outside page leads to this Mac, listening starts as the page shows; Chrome then tells its earlier messages again, its earlier requests are missing.
- When the current tab's page on this Mac had new errors (failed requests count, the tab's icon doesn't), the next answer of any tool, an error too, ends with `(<n> new errors in this page: browser_page_log shows them.)`, once.
- Any other site is listened to only from the first `browser_page_log` there, which says so; it ends when the tab leaves that site (scheme, host and port) and when `browser_ask_sign_in` asks the user. Listening ends before the move when a tool makes it, when the outside page is asked for by a link, script or redirect, and at the latest when that page shows.

## 5. Environment variables

### Read by the CLI

| Var | Used by | Effect |
|---|---|---|
| `CKANBAN_PORT` | all daemon-talking commands | board port; overrides `config.json` `port` (default 7777) |
| `CKANBAN_HOME` | all | data root (default `~/.claude-kanban`): `config.json`, `remote.json`, `daemon.log`, `artifact-helper/` |
| `CKANBAN_TICKET` | ticket, mcp tools | `<slug>/<ticket id>` of the board run this process is in: picks the profile, sent as `x-ckanban-run` |
| `CKANBAN_HUDDLE_AGENT` | mcp tools | huddle participant identity (`<huddle>/<handle>/<token>`), sent as `x-ckanban-huddle-agent` |
| `CKANBAN_QUICK_CHAT` | every BoardClient request | quick chat identity, sent as `x-ckanban-quick-chat` |
| `CKANBAN_CHAT_BOARD` | mcp tools | the board a Chat page reply runs on when that isn't the board in `CKANBAN_QUICK_CHAT` (its teammate has a home board): what the tools mean by "this board" |
| `CKANBAN_CALL_TOKEN` | `call` | automation check script token (required) |
| `CKANBAN_CLAUDE_BIN` | artifact, mcp install/uninstall/status, MCP artifact tools | Claude Code binary (default `claude`) |
| `CKANBAN_ARTIFACT_MODEL` | artifact, MCP artifact tools | model for the artifact helper session (default `haiku`) |
| `CKANBAN_OUTPUT_DIR` | MCP `publish_artifact` | folder for published pages (`<dir>/artifacts`; default `<tmpdir>/ckanban-artifacts/artifacts`) |
| `CKANBAN_REMOTE_PORT` | remote, uninstall | phone access listener port |
| `MCP_TOOL_TIMEOUT` | MCP artifact tools | when set (ms, >= 1000), artifact jobs wait at most that minus 5 s (and never over 180 s) |
| `CLAUDE_CONFIG_DIR` | mcp install/status, artifact | where `.claude.json` is (`$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`); passed to the artifact helper |
| `CODEX_HOME` | mcp install/status | Codex config folder (default `~/.codex`) |
| `PATH` | install, artifact | copied into the plist; tmux lookup for the artifact helper |

### Read by the daemon (`ckanban dev`/`start`, `src/**`)

From a full grep of `process.env` and env-object reads under `src/`:

| Var | Effect |
|---|---|
| `CKANBAN_HOME` | data root (default `~/.claude-kanban`); also listed as an internal folder runs must not treat as a project |
| `CKANBAN_PORT` | listen port on 127.0.0.1; overrides `config.json` `port` (default 7777). The daemon also sets it in automation scripts' environment |
| `CKANBAN_REMOTE_PORT` | phone access listener port (else `config.json` `remotePort`, else port + 1) |
| `CKANBAN_CF_PORT` | Cloudflare gate port (else `config.json` `cloudflarePort`, else port + 2); see "Third listener" in `api.md` |
| `CKANBAN_SHARE_PORT` | share port, where colleagues read a shared ticket (else `config.json` `sharePort`, else port + 3); see "Sharing a ticket" in `api.md` |
| `CKANBAN_SHARE_PROBE` | test hook: where the board looks whether its share address answers, in place of the address itself; only `http://127.0.0.1:` addresses count |
| `CKANBAN_SHARE_DISK_FREE` | test hook: free bytes on the disk, as a colleague's upload sees them |
| `CKANBAN_SHARE_UNDO_MS` | test hook: how long the Undo of a colleague's message lasts, in place of 10 s |
| `CKANBAN_CF_API` | test hook: the Cloudflare API base the setup calls, in place of `https://api.cloudflare.com/client/v4`; only `http://127.0.0.1:` addresses count |
| `CKANBAN_CLOUDFLARED` | test hook: the cloudflared binary to use; the setup never installs one when it is set |
| `CKANBAN_CF_CERTS_URL` | test hook: where the Cloudflare gate fetches the team's keys, in place of `https://<team>/cdn-cgi/access/certs` (the issuer check still uses the team) |
| `CKANBAN_CLAUDE_BIN` | Claude Code binary for runs, chats, huddles, quick chats, side calls, MCP checks (default `claude`) |
| `CKANBAN_CHROME_BIN` | Chrome binary for board browsers, tried before `/Applications/Google Chrome.app/...` and `~/Applications/...` |
| `CKANBAN_TAILSCALE` | The `tailscale` command for phone access, tried before `/Applications/Tailscale.app/...` and PATH (tests point it at a stub) |
| `CKANBAN_PHONE_FORWARDER_UID` | test hook: the macOS user id whose programs count as Tailscale's forwarder on the phone access listener's user-only checks; unset (every real Mac): any user but the daemon's. See "User-only check" in `api.md` |
| `CKANBAN_OPEN_BIN` | replaces `open` when revealing or opening files |
| `CKANBAN_OSASCRIPT_BIN` | replaces `osascript` when copying a file to the clipboard; when set the UI reports file copy as available |
| `CKANBAN_TICK_MS` | test hook: how often (ms, 50 to 60000) the schedule, one-time job, automation and follow-up timers look for due work; unset or out of range: their own periods (30 s, 30 s, 60 s, 30 s). See "Work the board starts by itself" in `api.md` |
| `CKANBAN_NO_LOG_COMPRESS` | any non-empty value turns off the background run log compression job |
| `CKANBAN_SNAPSHOT_LIMIT_MS` | budget to capture the tree and commit before a message, after checking history and preparing the temporary index (default 2000 ms) |
| `CKANBAN_UNDO_SAVE_LIMIT_MS` | same budget for the folder saved for Undo (default 60000 ms) |
| `CKANBAN_TICKET`, `CKANBAN_HUDDLE_AGENT`, `CKANBAN_OUTPUT_DIR` | run identity vars: removed from the env children inherit (`inheritedEnv`), then set per run by the daemon (`CKANBAN_TICKET=<slug>/<id>`, `CKANBAN_OUTPUT_DIR=<ticket outputs>`, huddle agent `<hid>/<handle>/<token>`); `CKANBAN_QUICK_CHAT=<slug>/<chat id>` is set for quick chat runs, and `CKANBAN_CHAT_BOARD=<slug>` for a Chat page reply that runs on another board than its chat is kept on. Terminals opened by the board drop `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CKANBAN_TICKET` |
| `CLAUDE_CONFIG_DIR` | Claude Code config folder (default `~/.claude`): `projects/` session files, usage, forks, commands; `.claude.json` is `$CLAUDE_CONFIG_DIR/.claude.json` else `~/.claude.json` |
| `CODEX_HOME` | Codex config folder for MCP registration (default `~/.codex`) |
| `HOME` | `~` expansion in paths typed in the UI; board browser Chrome lookup |
| `USER` | fallback user name for usage lookups when `os.userInfo()` fails |
| `SHELL` | shell for board terminals (default `/bin/zsh`) and for the worktree setup command |
| `PATH` | inherited by children; automation scripts get a small PATH built from it plus a shim folder, `/opt/homebrew/bin`, `/usr/local/bin` |
| `LANG`, `LC_ALL` | at startup, if `LANG` isn't UTF-8 and `LC_ALL` isn't a non-UTF-8 override, the daemon sets `LANG=en_US.UTF-8` in its own env (children inherit it) |
| `DEVELOPER_DIR` | when set, `/usr/bin/git` on macOS is treated as usable without checking for the Xcode command line tools |
| `GIT_SSH_COMMAND` | when set (or `core.sshCommand` is), git fetches keep the user's ssh command; else they use `ssh -o BatchMode=yes` |
| `TMPDIR` | used indirectly through `os.tmpdir()`; kept in automation script envs |

Automation check scripts get a clean env: only `HOME, USER, LOGNAME, LANG, LC_ALL, TMPDIR, SHELL, TZ` from the daemon, plus the built `PATH`, the board keys, `CKANBAN_PORT` and `CKANBAN_CALL_TOKEN`. Key names `PATH, HOME, USER, SHELL, LANG, TMPDIR, CKANBAN_PORT, CKANBAN_CALL_TOKEN` are reserved.

## 6. `ckanban mcp` (stdio MCP server, src/mcp/server.ts)

- Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout. A line may hold one message or a batch array (each reply is written as its own line). Bad JSON: `{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse error"}}`. Unknown method with an id: error -32601 `method not found: <method>`; notifications get no reply. A handler crash: -32603.
- Methods: `initialize` (echoes the client's `protocolVersion` if it is one of `2025-06-18`, `2025-03-26`, `2024-11-05`, else `2025-06-18`; `capabilities: { tools: {} }`, `serverInfo: { name: "ckanban", version }`, plus an `instructions` string), `ping`, `tools/list`, `tools/call`.
- A tool result is `{ content: [{ type: "text", text }] }`, with `isError: true` on failure. Unknown tool: `unknown tool <name>` as an error result.
- Runs: every tool is offered and works everywhere the user's own Claude has it: in a run of any kind, a chat, Planning, a huddle seat, a visiting teammate and a quick chat. The daemon checks the live pass sent with each call; the server refuses nothing by itself, except for an ask_ticket answer (`CKANBAN_ASK`: only `get_ticket`, `get_family`, `search_chat` and `read_chat`) and a remote agent (its own list). Tools about "your own ticket" (`{own}`) need a run or chat of a ticket.
- Board: `profile` argument, else the run's profile, else the cwd lookup; this costs one `GET /api/profiles` per call. Paths below start at `/api/profiles/{slug}` as `{p}`; `{t}` = `{p}/tickets`; `{h}` = `{p}/huddles/{hid}` where `hid` is the `huddle` argument or `current` inside a run (outside a run without `huddle`: error `huddle is required outside a board run`). `{own}` is the run's own ticket id from `CKANBAN_TICKET`.
- Checked from the outside by `test/contract/mcp.test.ts` (it starts `ckanban mcp` as a program; `CKANBAN_CONTRACT_MCP` points it at another MCP server).
- "Card" tools only validate and return text; the board draws the form or card by reading the tool call from the session transcript, so they make no change over HTTP. In a teammate's chat on the Chat page (while that page is on) `ask_questions`, `propose_ticket`, `propose_branch`, `propose_delete`, `propose_teammate`, `propose_squad`, `propose_huddle`, `propose_automation`, `propose_snippet`, `ask_keys` and `ask_connection` check the call the same way and then POST `/api/chat-page/chats/{bot}/cards`, which keeps the card with the reply; a refusal there is the tool's error, and nothing was shown. `offer_message` is POST `.../sends` there. With the Chat page off, the card tools check and copy nothing in such a chat and answer that nothing was shown and to ask in words.

| Tool | HTTP route(s) | Purpose |
|---|---|---|
| `list_profiles` | GET `/api/profiles?teammates=1` | list boards and their folders (same text as `ckanban profiles`), teammates' own boards last, each with whose it is and what it is for |
| `list_tickets` | GET `{t}?scope=list&...`, with `allBoards` GET `/api/tickets?scope=find` | a page of tickets (same text as `ticket list`, MCP wording for More/Done hints). `doneSince` only with `allBoards`: a day is its midnight on this Mac; those lines say `[done 2026-12-26 17:20]` |
| `get_ticket` | GET `{t}/{id}`, GET `{t}/{id}/comments?last=50[&before=]` | one ticket with its newest comments (same text as `ticket show`), and every question and choice of its open form |
| `get_family` | GET `{t}/{id}/family` | a ticket's whole family tree with sessions and last results |
| `search_chat` | GET `{p}/chat/search?q=&ticket=&tools=1`, in a Chat page reply GET `/api/chat-page/chats/{bot}/search?q=&from=` | search earlier chat messages of a ticket, or of the Chat page chat it runs in (there one line each: time, `ref`, who, the text as one JSON string, and whether it was cut; it asks for the next parts by itself until it has 10 hits or 5 seconds are over) |
| `read_chat` | GET `{p}/chat/read?ref=&before=&after=`, for a `chat:` ref GET `/api/chat-page/chats/{bot}/message?ref=&before=&after=` | messages around a `search_chat` hit; a `chat:` ref gives that whole message, and works only in a Chat page reply (else the error `this ref works only in a reply on the Chat page`) |
| `create_ticket` | POST `{t}` | create a ticket (optionally a main ticket that gathers others). Without `profile`, from a chat of the Chat page: on that teammate's own board, unless its reply runs on a home board |
| `update_ticket` | PATCH `{t}/{id}`; `teammate` (with `model`, `effort`) POST `{t}/{id}/desk/settings`; `snooze` POST or DELETE `{t}/{id}/snooze`; `ownWork` POST `{t}/{id}/own-work`; `freshChat` POST `{t}/{id}/fresh-chat` | change title, body, status, mode, deps, needs, tags (addTags extends the list), model, effort, teammate, AI, browsers, snooze, done check, pinned, showOnBoard, tracking; a new teammate starts nothing (`run_control` hand_over does); `oneSession` from a main ticket's own run asks to run as one session |
| `move_ticket` | PATCH `{t}/{id}` body `{status}` | move a ticket to a column |
| `suggest_tags` | GET `{t}/{id}`, PATCH `{t}/{id}` body `{suggestedTags}` | suggest tags the user keeps or drops |
| `answer_review` | PATCH `{t}/{id}` body `{reviewAnswers}` | mark the user's sent line comments fixed or open |
| `chat_ticket` | POST `{t}/{id}/chat` | send a chat message to a ticket (may start a run) |
| `answer_ticket` | POST `/api/chat-page/chats/:bot/answer` body `{board, ticketId}` | give the user's own message of this turn to a ticket as their answer; refused anywhere but in a teammate's own chat (`CKANBAN_QUICK_CHAT` = `<board>/home<bot>`) |
| `decide_ticket` | POST `/api/chat-page/chats/:bot/decide` body `{board, ticketId, answer}` | answer a ticket's question with the teammate's own decision, when the user allowed that; only in a teammate's own chat on the Chat page. In a Look around round that may decide and do: POST `{p}/tickets/{id}/look-decide` body `{answer}` |
| `go_to_board` | POST `/api/chat-page/chats/:bot/trips` body `{board, ask, visit}` or `{board, visit, stop}` | go to a board from a teammate's own chat, without a ticket; refused anywhere else, also on a visit |
| `ask_teammate` | POST `/api/chat-page/ask` body `{teammate, message, board, exchange}` or `{exchange, stop}` | write to another teammate from a chat on the Chat page, or from a visit or exchange that began there; refused anywhere else |
| `comment_ticket` | POST `{t}/{id}/comments` | add a comment |
| `stop_ticket` | POST `{t}/{id}/stop` | stop a ticket's run |
| `delete_ticket` | GET `{p}/jobs?scheduledBy={id}`, DELETE `{t}/{id}` (body `{cancelJobs, force}` when asked) | delete a ticket; work in progress is only deleted with `force`, the first answer says what would be lost; the answer lists the waiting jobs it scheduled that stay, or the ones cancelled, and copies kept for their unsaved changes |
| `plan_control` | POST `{t}/{id}/plan` body `{action: start\|resume\|pause\|done}` | start, pause, resume or finish a main ticket's plan |
| `gather_tickets` | POST `{t}/{id}/gather` | gather tickets into a feature (optionally a new group, hide) |
| `update_status` | POST `{t}/{id}/status` | update a feature's status sections, returns its markdown |
| `set_note` | POST `{t}/{own}/note` | write Claude's one-line note on its own card (`runNote`); refused outside a run and for huddle seats (the card belongs to @main); adds the endpoint's `planReminder` line under its answer when there is one |
| `set_plan` | POST `{t}/{own}/run-plan` | save this run's live checklist on its own ticket (`runPlan`), the whole list each call; refused outside a run and for huddle seats (the card belongs to @main). Also takes, unpublished, what an AI is likely to guess: `steps` for `items`, the list as JSON text, `title` for `text`, `status` for `state`, and `pending`, `in_progress`, `completed` for `todo`, `doing`, `done`; the correct name wins, and the board gets and saves only the correct ones |
| `ask_ticket` | POST `{t}/{own}/ask` | ask another ticket's session (a fork) a question; answer arrives later as an event |
| `merge_into_main` | POST `{t}/{own}/merge-into-main` (long) | bring a tool ticket's work into its main ticket's copy |
| `land_milestone` | POST `{t}/{own}/land` (long) | land the main ticket's copy (push and PR, or merge into the folder) |
| `follow_up` | POST `{t}/{own}/follow-up` | set when Claude comes back to this ticket |
| `cancel_follow_up` | DELETE `{t}/{own}/follow-up` body `{reason}` | cancel that |
| `notify_user` | GET `{t}/{own}`, POST `{t}/{own}/notify` | message the user (phone, browser, webhook, Mac banner or helper) |
| `take_devices` | POST `{t}/{own}/devices` `{action:"take"}` (long) | take shared devices, waits up to about 4 min |
| `release_devices` | POST `{t}/{own}/devices` `{action:"release"}`; with `ticket` POST `/api/devices/{name}/free` | let go of devices, or free ones another ticket holds |
| `send_file` | in a ticket's run or chat POST `{t}/{own}/send-file` `{path}` | show the user a file: in a ticket's run or chat it posts into that ticket's own chat (answer ends with the board link line `[name](/api/attachments/<file>)`, `![name](...)` for a photo, which the chat shows with the call's `caption`); in a teammate's chat on the Chat page POST `/api/chat-page/chats/:bot/send-file` `{path}`, answer `Ready: <name> (<n> KB). Put this line in your reply, ...` and the same link line; elsewhere refused with the reason and the file's path |
| `offer_message` | in a ticket's run or chat POST `{t}/{own}/send-cards` | card: a message ready for someone else, with Send, Edit and Not now; the user's yes comes back as a message with the exact text; elsewhere refused with the reason |
| `update_message` | in a ticket's run or chat POST `{t}/{own}/send-cards/{id}/report` | what became of that message: sent (with the text read back), failed or withdrawn |
| `always_ok` | GET `/api/always-ok`, DELETE `/api/always-ok/{remove}` | list what goes out without asking, or take one away; only the user adds one |
| `report_bug` | POST `/api/bug-report` | file a ckanban bug on public GitHub (source `ai`); `include` is `env` plus what `attach` names (`ticket`, `log`; `includeLogs: true` is the same as `log`; both need `ticketId`); `preview` goes to `/api/bug-report/preview`, sends nothing and returns the exact text |
| `list_schedules` | GET `{p}/schedules` | list schedules |
| `create_schedule` | POST `{p}/schedules`, GET `/api/cron/preview?expr=` | create a cron schedule and show its next runs |
| `update_schedule` | PATCH `{p}/schedules/{id}` | change, pause or resume a schedule |
| `delete_schedule` | GET `{p}/schedules`, DELETE `{p}/schedules/{id}` | delete a schedule at once |
| `run_schedule` | POST `{p}/schedules/{id}/run` | run a schedule now |
| `schedule_history` | GET `{p}/schedules`, GET `{p}/schedules/{id}/history` | a schedule's run and edit history |
| `schedule_job` | POST `{p}/jobs` | run a ticket or a command once at a set time |
| `list_jobs` | GET `{p}/jobs[?ticketId=]` | list one-time jobs; in a Chat page reply on a home board also this chat's own reminders |
| `update_job` | PATCH `{p}/jobs/{id}` | change a job |
| `cancel_job` | POST `{p}/jobs/{id}/cancel` | cancel a job |
| `run_job_now` | POST `{p}/jobs/{id}/run` | run a job now |
| `propose_helper_rule` | GET `{t}/{own}` (in a run) | card: suggest a line for the helper's notes; refused outside a run |
| `ask_questions` | GET `{t}/{own}` (in a run); PATCH `{t}/{own}` `{askedUser: true}` from a task, so the user sees the question on the board and can answer there; GET `/api/attachments/{name}/info` per board photo link, POST `/api/attachments` per local photo | form: ask the user questions in the ticket chat; a question's `images` (at most 8: board image links, or absolute paths of png/jpg/gif/webp files, which are checked and copied into the attachments before the answer) add one `Photo saved: <path> -> /api/attachments/<name>` line each to the answer |
| `close_question` | in a ticket's run or chat POST `{t}/{own}/close-question` `{why}` | the AI takes its own open question form back because something settled it |
| `ask_keys` | GET `{t}/{own}`, GET `/api/passes` | form: ask the user for keys (secrets) the work needs, in a ticket's chat (GET `{t}/{own}` there) or a quick chat |
| `ask_connection` | GET `{t}/{own}`, GET `/api/mcp` | box: ask the user to connect one of Claude's tools, in a ticket's chat or a quick chat; no box when it is connected, unknown or has no sign-in |
| `propose_ticket` | none | card: improved title and description for this ticket (`oneSession`: start the work in one session, recommended by default for eligible tickets) |
| `propose_branch` | none | card: start a branch ticket from this chat |
| `propose_delete` | GET `{t}?scope=ids&ids=...`, GET `{p}/jobs?scheduledBy=...` | card: ask the user to delete tickets; the answer lists their waiting jobs |
| `propose_automation` | none | card: an automation (check script) to save |
| `propose_teammate` | GET `{p}/teammate-gallery` (checks a given AI, model and effort), POST `{h}/teammates` (hid `current`) | Checks AI, model, effort. Proposals use ticket cards or huddle learnings. A quick chat shows no card. |
| `propose_squad` | GET `{p}/huddle-presets`, POST `{h}/squads` | propose a huddle squad; waits under Learnings |
| `propose_snippet` | POST `{t}/{own}/snippet-offer` | with `steps` alone: list earlier ways of working, snippets and turned-down offers; with the rest: card to save the steps as a snippet, once per ticket; refused outside a run, in a huddle and in a tool ticket |
| `propose_huddle` | GET `{t}/{own}`, GET `{p}/huddle-presets`, GET `{p}/huddle-templates` (validation only) | card: propose a huddle to the user |
| `backup_file` | none (GET `/api/profiles` only outside a run or quick chat) | copy a file into the board's private folder before changing it (a quick chat's: its own board) |
| `list_connections` | GET `/api/passes`, GET `/api/mcp`, GET `/api/profiles` | list services connected for automations and Claude Code's MCP servers |
| `connection_tools` | GET `/api/passes`, GET `/api/passes/{id}/tools` | list one connection's tools |
| `test_automation_script` | POST `{p}/loops/test` (long) | trial run of an unsaved check script |
| `start_huddle` | POST `{p}/huddles/auto` | start a huddle on this ticket, or on `ticket`; `trigger` may be left out (`user` is its only value) |
| `huddle_read` | GET `{h}?since=&limit=60` | read huddle messages |
| `huddle_post` | POST `{h}/messages` | post a message or finding (optionally with a status change) |
| `huddle_status` | POST `{h}/status` | mark yourself done, blocked or active (with lessons) |
| `huddle_close` | POST `{h}/close-request`, or `{h}/close`, `/stop`, `/resume`, `/keep-open` by `action` | ask to close the huddle (default), or close, stop, resume or keep it open |
| `huddle_brief` | PUT `{h}/brief` | set or clear the pinned brief |
| `huddle_mode` | GET `{h}?limit=1`, PATCH `{h}/participants/{you}` | switch your own mode (tagged or monitor) |
| `huddle_add_participant` | POST `{h}/participants` | add a participant |
| `huddle_findings` | POST `{h}/findings` body `{action: add\|resolve\|list}` | manage the findings list |
| `huddle_hand_in` | POST `{h}/hand-ins` | hand in changes made in your own copy |
| `huddle_review_changes` | POST `{h}/hand-ins/{id}/accept` or `/reject` | accept or reject a hand-in |
| `huddle_allow_changes` | POST `{h}/participants/{handle}/allow-changes` | let a teammate change files in its own copy; a teammate may name itself, also in Planning |
| `bot_routines` | POST `{p}/bot-homes/{id}/routines` | View and manage Look around with a live board pass. Outside programs may view, run and pause. Activity shows each board and ticket pair once with total cost, plus separate rounds without a ticket. Pass `before` for older pages and optionally `top` to hold activity steady. Changes uses only `before`. Send just the changed fields (enabled, mode, cadence, when, where, instructions up to 4,000 characters) with the current revision. |
| `list_bots` | GET `{p}/teammates` | Saved bot IDs for tickets, tasks and schedules, with current Agent and availability |
| `list_huddle_presets` | GET `{p}/huddle-presets`, GET `{p}/huddle-templates`, GET `{p}/teammate-gallery` | list the teammates (with AI, model, effort and gallery link), the gallery (the AI new ones get and why, who fills each entry), every AI with its models and efforts, and the squads |
| `create_teammate` | POST `{p}/teammates/create` | create a shared teammate, with its instructions if given |
| `manage_teammate` | POST `{p}/teammates/manage` | change, hide, restore, rename or delete a teammate, or set the board's default. Use core with global scope for the shared agent and inherit to reset the current board. Avatar with just the handle resets its appearance. Rename moves the face and deletion clears it. `instructions`, `write_instructions` and `undo_instructions` read and change a teammate's own instructions (`contracts/api.md`, "Personal bot assignment"). |
| `open_memory` | GET `{p}/memory`, GET `{p}/memory/{id}` | list the rules and fact titles that have the words of `query`, or open one by its `id`: a rule, a fact or a file of Claude's own memory (read only). `changes: true` lists the latest changes with their ids (GET `{p}/learned`). A teammate's opening counts on the Memory page |
| `keep_for_chat` | POST `/api/chat-page/chats/{bot}/rules` | only in a reply on the Chat page: keep, change or take out one line the teammate gets with every message there |
| `chat_questions` | GET, POST `/api/chat-page/chats/{bot}/questions` | only in a reply on the Chat page: list, save, change or close the teammate's own questions that wait for the user |
| `change_memory` | POST `{p}/memory`, PUT or DELETE `{p}/memory/{id}`, POST `{p}/learned/clean`, POST `{p}/learned/changes/{id}/undo` or `/redo` | add, edit or forget a rule or a fact, clean the memory up, undo or redo a change |
| `save_huddle_preset` | POST `{p}/huddle-presets`; with `roster` POST `{p}/squads` | save a teammate, or a huddle setup (squad); `replace` overwrites a squad of that name |
| `delete_huddle_preset` | GET `{p}/teammates/{name}/handover`, POST `{p}/teammates/{name}/delete` | delete a teammate; while a job or desk of it has nobody, or it is the default, it changes nothing and lists each with who can take it, to answer in `takers` (and `default`); `squad: true` deletes a huddle setup (DELETE `{p}/huddle-templates/{name}`) |
| `read_artifact` | none (local Claude Code helper session) | read a claude.ai artifact's HTML |
| `publish_artifact` | none (writes the page under `CKANBAN_OUTPUT_DIR`, local helper session) | publish an HTML page as a claude.ai artifact |
| `list_automations` | GET `{p}/loops` | list automations with their last check; `id` shows one with its script and last items |
| `update_automation` | PATCH `{p}/loops/{id}?previous=1` | change, switch off or on an automation; the answer has the old values, script included |
| `delete_automation` | DELETE `{p}/loops/{id}?previous=1` | delete an automation at once; the answer has its values, script included |
| `list_ticket_files` | GET `{t}/{id}/outputs` | list a ticket's output files |
| `read_ticket_file` | GET `{t}/{id}`, GET `{t}/{id}/file?path=<outputs folder>/<name>` | read one text file of a ticket's outputs (never another folder's), a page at a time |
| `get_ticket_changes` | GET `{t}/{id}/diff` | a ticket's changed files, or one file's changed lines |
| `get_usage` | GET `/api/usage`, GET `/api/spend` | Claude plan limits and today's spend per board |
| `list_huddles` | GET `{p}/huddles?limit=[&ticket=][&open=1]` | list huddles, newest first: open ones, a ticket's, or all |
| `update_board` | PATCH `{p}` with `settings`; GET `/api/profiles` without | change the board's settings (every later run gets them), or show the current ones; an unknown name changes nothing and lists the valid ones |
| `restart_board` | POST `/api/restart`, or `/api/restart/now` with `now: true` | restart the board when it is quiet, or at once; the answer then lists everything it cut off and what does not carry on; asked again within 10 minutes it needs `again: true` |
| `run_control` | by `action`, all under `{t}/{id}`: POST `/done-check`, `/pr/merge`, `/pr/resolve-conflicts`, `/pr/send-failures`, `/run-undo/{run}/undo` or `/redo`, `/stall`, `/limit`, `/desk/carry`, `/desk/undo`, `/fresh-chat`; GET, PATCH, POST, DELETE of a waiting message `/queued/{message}` | what the board's buttons on a ticket do: done anyway, retry the done check, merge a pull request, undo a run, handle a quiet run, continue after the usage limit, hand over, waiting messages |

101 tools in total (the table above lists every one). Every call carries `x-ckanban-team-pass` when `CKANBAN_TEAM_TOKEN` is set. Huddle, huddle preset, schedule run and job calls carry `x-ckanban-source: mcp` plus `x-ckanban-run` / `x-ckanban-huddle-agent` when set; most other changing calls carry `x-ckanban-run` when in a run.

### Tool arguments (`tools/list`)

Each tool's `inputSchema` is `{"type": "object", "properties": {...}, "required": [...]}` (`required` left out when nothing is required). The table gives every property in order: its name, `*` when it is required, its JSON type (`T[]` is an array of `T`, `a\|b` a list of types) and its `enum` values in brackets. "Read-only" tools carry `annotations: {"readOnlyHint": true}`; the others have no `annotations`. Rows are in `tools/list` order. Descriptions are not part of the contract (each is a non-empty string). `test/contract/mcp.test.ts` checks this table against `tools/list`.

| Tool | Arguments | Read-only |
|---|---|---|
| `list_profiles` | none | yes |
| `list_tickets` | `profile` string, `allBoards` boolean, `status` string (backlog\|planning\|ready\|in_progress\|review\|done), `doneSince` string, `query` string, `limit` number, `after` string, `includeTool` boolean | yes |
| `get_ticket` | `profile` string, `id`* string, `commentsBefore` number | yes |
| `get_family` | `profile` string, `id`* string | yes |
| `search_chat` | `profile` string, `query`* string, `ticket` string, `after` string, `includeTools` boolean | yes |
| `read_chat` | `profile` string, `ref`* string, `before` number, `after` number | yes |
| `create_ticket` | `profile` string, `title`* string, `body` string, `status` string (backlog\|planning\|ready\|in_progress\|review\|done), `mode` string (interview\|auto), `key` string, `dependsOn` string[], `needs` string[], `tags` string[], `kind` string (explore\|design\|build\|test\|review\|fix\|group\|round\|with_you), `partOf` string, `model` string, `effort` string (low\|medium\|high\|xhigh\|max\|none\|minimal\|ultra), `provider` string (claude\|codex\|gemini\|grok), `teammate` string, `partOfThisTicket` boolean, `main` boolean, `gather` object[], `newGroup` string |  |
| `update_ticket` | `profile` string, `id`* string, `title` string, `body` string, `status` string (backlog\|planning\|ready\|in_progress\|review\|done), `mode` string (interview\|auto), `dependsOn` string[], `needs` string[], `tags` string[], `release` boolean, `showOnBoard` boolean, `oneSession` boolean, `addTags` string[], `tracking` boolean, `model` string, `effort` string, `teammate` string, `provider` string (claude\|codex\|gemini\|grok\|), `browsers` array\|null, `snooze` number\|string\|boolean, `skipDoneCheck` boolean, `pinned` boolean, `freshChat` boolean, `ownWork` boolean |  |
| `suggest_tags` | `tags`* string[], `profile` string, `id` string |  |
| `answer_review` | `answers`* object[], `profile` string, `id` string |  |
| `follow_up` | `after` string, `at` string, `waitsFor` object, `note`* string, `cancelOnReply` boolean, `profile` string |  |
| `cancel_follow_up` | `reason`* string, `profile` string |  |
| `notify_user` | `message`* string, `urgent` boolean, `why` string, `profile` string |  |
| `take_devices` | `names`* string[], `profile` string |  |
| `release_devices` | `names` string[], `profile` string, `ticket` string |  |
| `move_ticket` | `profile` string, `id`* string, `status`* string (backlog\|planning\|ready\|in_progress\|review\|done) |  |
| `update_status` | `profile` string, `id` string, `goal` string, `done` string, `broken` string, `waitingOnYou` string, `nextStep` string, `prNotes` object, `prs` string[] |  |
| `set_note` | `text`* string, `profile` string |  |
| `set_plan` | `items`* object[], `profile` string |  |
| `gather_tickets` | `profile` string, `id` string, `tickets`* object[], `newGroup` string, `hide` boolean |  |
| `plan_control` | `profile` string, `action`* string (start\|resume\|pause\|done), `id` string |  |
| `update_board` | `profile` string, `settings` object |  |
| `restart_board` | `now` boolean, `again` boolean |  |
| `run_control` | `profile` string, `id` string, `action`* string (done_anyway\|retry_check\|merge_pr\|fix_pr_conflicts\|fix_pr_checks\|undo_run\|redo_run\|stall_stop\|stall_wait\|stall_restart\|continue_after_limit\|hand_over\|undo_hand_over\|fresh_chat\|list_messages\|edit_message\|send_message\|drop_message\|auto_continue), `run` string, `teammate` string, `message` string, `text` string, `on` boolean |  |
| `chat_ticket` | `profile` string, `id`* string, `message`* string |  |
| `answer_ticket` | `profile` string, `id`* string |  |
| `decide_ticket` | `profile` string, `id`* string, `answer`* string |  |
| `go_to_board` | `board`* string, `ask` string, `visit` string, `stop` boolean |  |
| `ask_teammate` | `teammate` string, `message` string, `board` string, `exchange` string, `stop` boolean |  |
| `ask_ticket` | `profile` string, `id`* string, `question`* string |  |
| `merge_into_main` | `profile` string |  |
| `land_milestone` | `profile` string, `summary`* string |  |
| `send_file` | `path`* string, `caption` string |  |
| `offer_message` | `id` string, `to` string, `where` string, `place` string, `about` string, `text` string, `link` string, `files` string[], `kind` string (status\|message), `slack` object |  |
| `update_message` | `id`* string, `state`* string (sent\|failed\|withdrawn), `text` string, `link` string, `error` string |  |
| `always_ok` | `remove` string |  |
| `stop_ticket` | `profile` string, `id`* string |  |
| `comment_ticket` | `profile` string, `id`* string, `text`* string |  |
| `delete_ticket` | `profile` string, `id`* string, `force` boolean, `cancelJobs` boolean\|array |  |
| `report_bug` | `title`* string, `description`* string, `ticketId` string, `attach` string[], `preview` boolean, `includeLogs` boolean, `profile` string |  |
| `ask_questions` | `questions`* object[], `urgent` boolean, `why` string, `about` string[], `title` string | yes |
| `close_question` | `why`* string |  |
| `ask_keys` | `keys`* object[], `reason`* string, `replace` boolean, `profile` string | yes |
| `ask_connection` | `service`* string, `reason`* string | yes |
| `backup_file` | `path`* string, `profile` string |  |
| `propose_ticket` | `title`* string, `description`* string, `partOf` string, `oneSession` boolean, `teammate` string, `profile` string | yes |
| `propose_branch` | `reason` string, `ticket` string, `profile` string | yes |
| `propose_delete` | `ids`* string[], `reason`* string, `cancelJobs` boolean\|array, `profile` string | yes |
| `propose_teammate` | `name`* string, `prompt`* string, `provider` string (claude\|codex\|gemini\|grok), `model` string, `effort` string, `mode` string (tagged\|monitor), `lead` boolean, `canEdit` boolean, `workspace` string (shared\|own), `why`* string, `profile` string | yes |
| `propose_squad` | `name`* string, `label` string, `description` string, `hostRules` string, `roster`* object[], `rounds` integer\|null, `maxCostUsd` number\|null, `report` string, `why`* string, `profile` string | yes |
| `propose_snippet` | `steps`* string, `name` string, `earlierTicket` string, `checked` string, `profile` string |  |
| `list_connections` | `profile` string | yes |
| `connection_tools` | `name`* string, `profile` string | yes |
| `test_automation_script` | `script`* string, `passes` string[], `profile` string | yes |
| `propose_automation` | `name`* string, `summary`* string, `service` string, `passes` object[], `script`* string, `everyMinutes` number, `instructions` string, `askClaude` object, `partOf` string, `autoStart` boolean, `profile` string | yes |
| `huddle_post` | `text`* string, `kind` string (message\|finding), `status` string (done\|blocked), `reason` string, `lessons` object[], `huddle` string, `profile` string |  |
| `huddle_status` | `status`* string (done\|blocked\|active), `reason` string, `lessons` object[], `huddle` string, `profile` string |  |
| `huddle_close` | `reason` string, `huddle` string, `profile` string, `action` string (ask\|close\|stop\|resume\|keep_open) |  |
| `huddle_read` | `since` integer, `huddle` string, `profile` string | yes |
| `huddle_brief` | `text`* string, `huddle` string, `profile` string |  |
| `huddle_mode` | `mode`* string (tagged\|monitor), `huddle` string, `profile` string |  |
| `huddle_add_participant` | `preset` string, `role` string, `count` integer, `focus` string, `mode` string (tagged\|monitor), `workspace` string (shared\|own), `lead` boolean, `host` boolean, `canEdit` boolean, `prompt` string, `handle` string, `huddle` string, `profile` string, `botId` string, `roleId` string |  |
| `huddle_findings` | `action`* string (add\|resolve\|list), `text` string, `id` string, `huddle` string, `profile` string |  |
| `huddle_hand_in` | `summary`* string, `huddle` string, `profile` string |  |
| `huddle_review_changes` | `id`* string, `accept`* boolean, `reason` string, `huddle` string, `profile` string |  |
| `huddle_allow_changes` | `handle`* string, `huddle` string, `profile` string |  |
| `propose_huddle` | `roster` object[], `squad` string, `template` string, `topic` string, `reason` string, `maxCostUsd` number, `ticket` string, `profile` string | yes |
| `start_huddle` | `trigger` string (user), `reason`* string, `squad` string, `template` string, `topic` string, `roster` object[], `maxCostUsd` number, `profile` string, `ticket` string |  |
| `bot_routines` | `profile` string, `id`* string, `action` string (view\|check\|activity\|changes\|set\|run\|dismiss\|draft), `job` string (look), `before` integer, `top` integer, `key` string, `revision` integer, `settings` object |  |
| `list_bots` | `profile` string |  |
| `list_huddle_presets` | `profile` string | yes |
| `create_teammate` | `name`* string, `provider`* string (claude\|codex\|gemini\|grok), `model` string, `effort` string, `profile` string, `does` string, `instructions` string, `label` string, `scope`* string (global), `homeBoard` string |  |
| `manage_teammate` | `action`* string (list\|settings\|instructions\|write_instructions\|undo_instructions\|gallery\|add_gallery\|first\|edit\|rename\|default\|core\|inherit\|jobs\|now\|avatar\|hide\|restore\|handover\|delete\|undo_delete), `name` string, `place` string (everywhere\|board\|chat_page), `text` string, `target` integer, `profile` string, `scope` string (board\|global), `settings` object, `newName` string, `jobs` object, `takers` object, `default` string, `id` string, `ai` string, `animal` string, `tile` string, `revision` integer |  |
| `open_memory` | `id` string, `query` string, `profile` string, `changes` boolean | yes |
| `keep_for_chat` | `text` string, `instead` string, `decide` boolean |  |
| `chat_questions` | `action` string (list\|save\|close), `id` string, `title` string, `question` string, `choices` string[], `background` string, `note` string |  |
| `change_memory` | `action`* string (add\|edit\|forget\|clean\|undo\|redo), `id` string, `kind` string (rule\|fact), `text` string, `title` string, `topic` string, `scope` string (board\|all), `profile` string |  |
| `save_huddle_preset` | `name`* string, `prompt` string, `provider` string (claude\|codex\|gemini\|grok), `model` string, `effort` string, `mode` string (tagged\|monitor), `lead` boolean, `canEdit` boolean, `workspace` string (shared\|own), `scope` string (board\|global), `profile` string, `label` string, `description` string, `hostRules` string, `roster` object[], `rounds` integer\|null, `maxCostUsd` number\|null, `report` string, `replace` boolean |  |
| `delete_huddle_preset` | `name`* string, `scope` string (board\|global), `takers` object, `default` string, `profile` string, `squad` boolean |  |
| `read_artifact` | `url`* string | yes |
| `publish_artifact` | `html`* string, `url` string, `title` string | yes |
| `list_schedules` | `profile` string | yes |
| `create_schedule` | `profile` string, `name`* string, `title`* string, `body`* string, `cron`* string, `mode` string (auto\|interview), `enabled` boolean, `skipIfRunning` boolean, `tags` string[], `quiet` boolean, `partOf` string, `model` string, `teammate` string, `provider` string, `effort` string, `chrome` string, `browsers` any[] |  |
| `update_schedule` | `profile` string, `id`* string, `name` string, `title` string, `body` string, `cron` string, `mode` string (auto\|interview), `enabled` boolean, `skipIfRunning` boolean, `tags` string[], `quiet` boolean, `partOf` string, `model` string, `teammate` string, `provider` string, `effort` string, `chrome` string, `browsers` any[] |  |
| `delete_schedule` | `profile` string, `id`* string, `reason` string |  |
| `propose_helper_rule` | `text`* string, `reason` string | yes |
| `run_schedule` | `profile` string, `id`* string |  |
| `schedule_history` | `profile` string, `id`* string, `limit` number | yes |
| `schedule_job` | `profile` string, `name`* string, `at`* string, `action`* object |  |
| `list_jobs` | `profile` string, `ticketId` string | yes |
| `update_job` | `profile` string, `id`* string, `name` string, `at` string, `action` object |  |
| `cancel_job` | `profile` string, `id`* string |  |
| `run_job_now` | `profile` string, `id`* string |  |
| `list_automations` | `profile` string, `id` string | yes |
| `update_automation` | `profile` string, `id`* string, `name` string, `instructions` string, `everyMinutes` number, `enabled` boolean, `column` string (backlog\|planning\|ready), `autoStart` boolean, `askClaude` object, `script` string |  |
| `delete_automation` | `profile` string, `id`* string |  |
| `list_ticket_files` | `profile` string, `id`* string | yes |
| `read_ticket_file` | `profile` string, `id`* string, `name`* string, `from` number | yes |
| `get_ticket_changes` | `profile` string, `id`* string, `path` string, `from` number | yes |
| `get_usage` | none | yes |
| `list_huddles` | `profile` string, `ticket` string, `all` boolean, `limit` number | yes |

## 7. Not covered here

- Request and response body shapes beyond what is quoted (see `src/cli/client.ts` interfaces such as `TicketInfo`, `ScheduleInfo`, `JobInfo`, `HuddleInfo`) and each MCP tool's descriptions, nested argument shapes and text output (see the group files in `src/mcp/`).
- The Tailscale command lines (`src/integrations/remote.ts`).
- Daemon HTTP routes the CLI and MCP don't call.

## Huddle seats

`ckanban huddle <board> roles` prints the catalogue JSON.
`ckanban huddle <board> start '<json>'` sends the user start body with ticketId and roster or squad.
`ckanban huddle <board> add <room> '<json>'` sends a single roster row. Caller and lead checks match HTTP.
The MCP tools use the same rows. Get IDs from list_huddle_presets and repeat botId for separate roleIds.
