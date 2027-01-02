# rust

`ckanban-rs`, the ckanban server, CLI and MCP server. Since the Rust port's P4 it is the whole server: `ckanban-rs dev`
(launchd's daemon) listens on the board's port and the phone access port, runs the board (`board/`, the
`ckanban-board` crate), answers every route of `contracts/api.md` and serves the built web page. Bun's server, its
satellite and the front mode that passed requests to it are gone; Bun only builds the web page (`bun run build:web`)
and runs the tests. The last commit with Bun's server is fca356b2 (see "Way back" below); a `src/...ts` file named as Bun's in
these guides or in a code comment is found there (`git show fca356b2:src/<path>`).

- `src/main.rs`: the commands' entry; `dev`: settings, the board (`board_mode::prepare`), the two listeners, signals
  and the stop (runs are stopped and marked so the next start resumes them).
- `src/board_mode.rs`: the board for this start and every request's route, in Bun's order
  (`route()` and `api()` of Bun's `src/api/server.ts`): the gate (Host, the Origin of a change; on the phone access
  listener phone access on, the tailnet host, the owner's login), the system routes,
  the outside services, the board's routes, then the native routes below, then the web page (`src/web.rs`).
- `src/speech/` handles `/api/speech` for the owner before JSON parsing. `download.rs` checks the pinned Mac program
  and model and resumes partial downloads. `mod.rs` checks WAV uploads, queues work and removes recordings.
  The Intel program is built without AVX and can be slow. A short sentence (2.4 seconds of speech) took about
  29 seconds under Rosetta on an M1 Max. We have no measurement from a real Intel Mac.
  To replace the program, publish a new `speech-*` tag with `.github/workflows/speech.yml` and update both sizes,
  hashes and the tag in `download.rs`. Keep these downloads as prereleases so the app updater still finds ckanban.
- `src/web.rs`: the last stop. Any path outside `/api/` is a file of the build in `web/dist` with Bun's content type,
  else `index.html` (the UI routes itself), else the hint to run `bun run build:web`. An `/api/` path no route took
  is Bun's JSON `404 {"error":"not found"}` (`415` for a change that isn't JSON). Also the request target as Bun's
  `new URL` reads it (`normalize_target`).
- `src/disk_access.rs`: Full Disk Access on a Mac: watches macOS's log for the "access data from other apps" popup while
  the notice may still be needed, reads whether the access is on, and opens the settings for the user on this Mac.
- `src/routes.rs`: `GET /api/usage` (`?fresh=1`, the Refresh button), `GET /api/spend` and `GET /api/agents`, after
  Bun's Host, Origin and JSON checks. `src/passes.rs`: the board's passes and saved keys; `src/agents.rs`: whether
  `ckanban-rs mcp` is registered with Claude Code and Codex; `src/guard.rs`: the user-only caller check (`userOnly`:
  no run headers, an Origin, and every process on the caller's end of the connection is a browser this server didn't
  start, nor in a live run's or job's process group or session; kept per connection, `guard::Conn`) and the board browsers' (a page there may look at the Chat page and change nothing: `looks_on`, `press_refused`), with
  `src/mac_procs.rs` asking macOS which process holds a socket (libproc and sysctl, no `lsof` or `ps`); `src/mask.rs`: hiding saved keys in answers (and `ShareMask`, the stricter one for colleagues); `src/js.rs`: JavaScript string rules the answers copy.
- `src/floating_ais.rs`: `GET`/`PUT /api/floating-ais?profile=` (routed as an own route in `board_mode.rs`): who floats as
  a chat on a board, using the permanent teammate ID and availability from the kept
  `/api/providers` probe, the Claude sign-in check and the teammates list, with the user's choice
  (`ckanban_core::floating_ais`, `floating-ais.json`). Run, huddle and remote agent callers are refused; a PUT needs
  the user (`guard::user_on`).
- `src/mac_files.rs`: `/api/mac-files/*`: any file on the Mac for the board's owner alone (look up, show, save, open, show in
  Finder), and which older requests open a window here (`opens_here`). The file work is the git crate's `mac_files`.
- Smaller ones: `src/identify.rs` (who a request comes from, decided once before any route), `src/arrivals.rs` (how much of
  an upload has arrived), `src/ranges.rs` (part of a file), `src/screenshot.rs` (the message box's screenshot button),
  `src/chat_restart.rs` (the restart command typed in a chat), `src/guarded.rs` (ends an outside connection when what let it
  in ends), `src/parent_watch.rs` (test copies stop with their test run).
- `src/settings.rs`: the data folder (`CKANBAN_HOME`), the board's port (`CKANBAN_PORT`, else `config.json`, else
  7777), the phone access port, and the source folder whose `web/dist` is served (`CKANBAN_REPO`, else the nearest
  folder above the binary with `web/index.html`).
- `src/phone.rs`: the phone access listener (CKANBAN_REMOTE_PORT, else the board's port + 1); `tailscale serve`
  points at it.
- `src/cf_gate.rs`: the Cloudflare gate port (CKANBAN_CF_PORT, else the board's port + 2), the only port `cloudflared`
  may point at; it listens only while `cloudflare.json` is ready and lets a request reach the board only with a valid
  Cloudflare Access login (`src/outside/cloudflare/`: the settings file and the RS256 token check).
- `src/share/`: a ticket shared with colleagues by link (`contracts/api.md`, "Sharing a ticket"). `gate.rs` is the share
  port (CKANBAN_SHARE_PORT, else the board's port + 3), open only while something is shared and a day after. It has its
  own closed list of routes and never calls `BoardMode::handle`, so a new board route is shut there until it is added
  (`colleague.rs`: `/api/share/...`; `reads.rs`: the board's reads; `events.rs`: the live stream; `files.rs`: which
  files open; `view.rs`: which fields of a ticket leave the board, `TICKET_FIELDS`). Every text goes out through
  `ShareMask` (`src/mask.rs`). `Listener::Share` is never the user in any check. `address.rs` keeps the second name on
  the board's Cloudflare tunnel; the tunnel's list is always written whole by `CfSetup::route`, with both names.
  `store.rs` and `messages.rs` hold `shares.json` and each ticket's `share-messages.jsonl`; `owner.rs` the user's
  routes; `send.rs` Send, Undo and what the AI gets; `check.rs` the look at a message that goes by itself, and
  `check_files.rs` what it reads of the message's files; `alerts.rs`, `tick.rs` the timers and every way a share ends.
- `src/remote_agents/`: remote agents (first Grok): per-agent keys (`remote-agents.json`, only SHA-256 hashes) and
  their tool-call logs, the user-only key routes (`/api/remote-agents`) and the `/mcp` endpoint the Cloudflare gate
  port serves before its login check (MCP Streamable HTTP on `src/mcp/`'s shared dispatcher, `Ctx::for_remote`)
  ([README](src/remote_agents/README.md)).
- `core/`: `ckanban-core`, usage, spend and the data folder (files read and written byte for byte as Bun did,
  [README](core/README.md)). `board/`: the board, split into crates by folder under `board/crates/` so a change
  rebuilds only its own crate and the ones above it (crate map and where new code goes: [README](board/README.md)).
  One workspace: one `Cargo.lock`, one toolchain pin, one `target/`, dependency versions in `[workspace.dependencies]`.

The web page is not in the binary: the server reads `web/dist` of its source folder, so `bun run build:web` and a
restart show a new UI. Files are read on each request (a few, small, fixed-size).

## The `ckanban` commands

`ckanban-rs` is also the `ckanban` CLI (`src/cli/`, step 2 of `docs/rust-port.md`): same arguments, output, exit codes
and HTTP calls, as `contracts/cli.md` writes them. The CLI contract tests run it (`CKANBAN_CONTRACT_CLI`).

- `src/cli/mod.rs`: dispatch, the usage text, the version (`CKANBAN_VERSION` at build time, else `dev`).
- `src/cli/board.rs`: `profiles`, `ticket ...`/`tickets ...`, `call`; picking the board; `src/cli/text.rs`: what they
  print; `src/cli/http.rs`: the HTTP calls (always to 127.0.0.1, Host as Bun sends it, no Origin).
- `src/cli/launchd.rs`: `install` (the plist byte for byte; program args are this binary; plus the watchdog's
  plist), `restart`, `uninstall`, `open`. `src/cli/start_again.rs`: the helper that starts the board again after a crash (below, Life cycle). `src/cli/systemd.rs`: the same commands on Linux with a systemd user
  service, plus `stop` and the path without systemd (contracts/cli.md, "Linux"). `src/cli/watchdog.rs`: `watchdog` and `fix` (below, Life cycle). `src/cli/agents.rs`: `mcp install|uninstall|status` (Claude Code and Codex; the registered command is this
  binary plus `mcp`). `src/cli/args.rs`: argument parsing.
- `dev` and `start` are the server (above); `mcp` alone is the stdio MCP server (`src/mcp/`).
- `src/cli/browser_mcp/`: `browser-mcp`, one run's stdio MCP server for a board browser (its tool list and page
  scripts are Bun's own files, except `click-point.js`, which finds what a click lands on, so `browser_click` and `browser_hover` can say when
  they missed, and `page_log.rs`, the page log and when a tab is listened to; on `ckanban_board::browsers::cdp::Cdp`). `src/cli/remote.rs`: `remote on|off|status`
  on `outside::phone` (the terminal QR code is `qr_terminal`, checked against Bun's). `src/cli/update.rs`: `update`; a release binary
  runs `src/self_update.rs` (downloads the latest release, checks SHA256SUMS, the signature and `--version`, swaps
  itself in; the board's Update now, `POST /api/update`, runs the same steps through its `Installer`, one at a time in
  the background), then asks for a quiet restart; a build from source says how to update from source. `uninstall` turns phone access off with this binary's `remote off`.
- `src/cli/artifact.rs`: `artifact publish|read|publish-output` on `src/artifact.rs` (the port of `runArtifactJob`:
  a headless `claude -p` with `CLAUDE_CODE_ARTIFACT=1`, Claude Code on a pty when that offers no Artifact tool, and the
  Markdown page with `comrak`). Board runs get the same switch from `runner::artifact_env` when the board's artifacts
  setting is on. No command hands anything to Bun any more (P3).

## The MCP server (`ckanban-rs mcp`)

The port of `ckanban mcp` (`src/mcp/` in Bun): newline-delimited JSON-RPC 2.0 on stdin/stdout, the same protocol
answers, and its tools (`contracts/cli.md` lists them). `src/mcp/tools.json` (what `tools/list` answers) is the
source (edit it by hand). A board run, a quick chat, a visiting teammate and a huddle seat may call every tool; who is
calling is proven to the daemon by the live pass each request carries (`src/identify.rs`). The tools call the
daemon over HTTP like Bun's (`client.rs`: same paths, bodies and headers, CKANBAN_PORT or `config.json` for the port)
and build the same answer texts, one file per tool group (`tickets`, `workflow`, `family`, `forms`, `huddles`,
`schedules`); `js.rs` has what the texts need from JavaScript (UTF-16 lengths, number printing, URL encoding, local time).

The rest (`connect.rs`: ask_connection, `control.rs`: board settings, restart and run controls, `memory.rs`: the shared
memory, `send_cards.rs`: messages offered for sending, `keys.rs`: ask_keys and backup_file, `proposals.rs`: propose_automation and
propose_helper_rule, `artifact.rs`: read_artifact and publish_artifact, `reads.rs`: automations, ticket files and changes,
usage and the huddle list) is one file per group too. `ckanban-rs mcp install` and the Connections panel's "Use the board from Claude Code / Codex"
register `ckanban-rs mcp` (this binary). `test/contract/mcp.test.ts` and `mcp-parity.test.ts` check it.

## Life cycle

- launchd runs `rust/target/release/ckanban-rs dev` on Leo's Mac, or the installed release binary with `start`
  (`ckanban install` writes the plist with this binary's own path and `start`; both are the same server). At start it takes
  `<data>/board.lock` (waiting up to 5 s); if another daemon holds it, it exits 1 with the reason and launchd tries
  again. `rust-board-status.json` records the start and whether the last one stopped cleanly.
- Any start error (the lock held, a folder it can't read, a board with old-style plans) ends the process with the
  reason in `daemon.log`; launchd starts it again about every 10 s and no page is served until the cause is gone.
  With no Bun to fall back to, read `daemon.log` first, then see "Way back" below. (A start that keeps the page up and
  answers `/api/*` with 503 and the reason would be friendlier: not done yet.)
- SIGTERM or SIGINT, or a restart the board asked for (`POST /api/restart`, once its runs are done): the runs stop
  (marked so the next start resumes them), the core stops, the process exits 0 and launchd starts it again. It writes
  `<data>/daemon-restarting` as it stops (so does `ckanban restart` before `kickstart -k`) and removes it once listening.
- launchd can hold back KeepAlive and the watchdog's interval for a whole login session (`launchctl print gui/<uid>`:
  `on-demand count = 1`). So a daemon run by launchd has a small `/bin/sh` helper (`src/cli/start_again.rs`,
  `start_again.sh`) that sleeps until the daemon is gone, then kickstarts its job: at once after a restart the board asked
  for or a crash after 5 minutes up, else after 10 s and longer each time, 240 s at most (`<data>/start-again`). After a
  SIGTERM or SIGINT it starts nothing, so there only launchd's KeepAlive brings the board back.
- The watchdog: a second launchd job `io.ckanban.watchdog` (written by `install`, and by the daemon at start under
  launchd and `ckanban fix` when it is missing or out of date, without touching the daemon's plist; removed by
  `uninstall`) runs
  `ckanban-rs watchdog` every 60 s, once per run. When the daemon doesn't answer on its port, its job is loaded, no
  restart is under way (marker under 2 minutes old) and it has been down for 3 minutes, it unloads and loads the job
  again (launchd got stuck once with exit 78 and "spawn scheduled"). At most 3 reloads in a row, then one Mac
  notification and nothing until the board is back or `ckanban fix` runs (same check, reloads at once). A job that
  isn't loaded was stopped on purpose and is left alone, unless the watchdog's own reload unloaded it. No answer from launchctl
  in time says nothing: it waits for the next check. The port and
  data folder come from the daemon plist's environment first. Each reload goes to `daemon.log` and
  `<data>/watchdog-notices.json`, which the daemon sends as one helper message after it starts
  (`BoardMode::send_watchdog_notices`). State: `<data>/watchdog.json`. Tests point it at a test job with
  `CKANBAN_LAUNCHD_LABEL` and `CKANBAN_LAUNCHAGENTS` (contracts/cli.md).
- An older plist or MCP registration that still runs `bun src/cli.ts ...` reaches this binary through `src/cli.ts`,
  which hands every command over. `ckanban-rs install` and `ckanban-rs mcp install` point them here directly (Leo's
  Claude Code still registers `bun src/cli.ts mcp`: run `rust/target/release/ckanban-rs mcp install` once).

## Way back to Bun's server

Check out fca356b2 (the last commit before P4), then `bun install && bun run build:web && scripts/build-rust.sh`.
On it, `scripts/rust-trial.sh board` runs the Rust board with Bun as its satellite (Leo's Mac from 17 Nov until P4)
and `scripts/rust-trial.sh off` puts Bun alone back. The data files are the same on both sides (written in Bun's
bytes), so going back needs no conversion. Details: `docs/rust-port.md`.

## Build and test

Rust is pinned in `rust-toolchain.toml` (rustup installs it on first use). Use rustup's cargo (`~/.cargo/bin/cargo`).

```sh
scripts/build-rust.sh                # light build (profile local): rust/target/release/ckanban-rs, signed on macOS (below)
scripts/build-rust.sh --full         # the same path with the full release settings (opt-level 3, thin LTO)
bun run test                        # related Rust package and contract tests
```

### Checks inside a ticket

- While editing, use `cargo check -p <crate>` inside `rust/`, or `bunx tsc --noEmit` for TypeScript. After a failure, fix it
  and repeat only the failed checks.
- Quick build inside a ticket, server build only at landing: don't run `scripts/build-rust.sh` or `cargo build --release` to
  test, take screenshots or refresh golden files; the restart step of landing makes the board's (light) build.
- A ticket that changes nothing in `rust/` needs no `cargo build`: `bun run practice-board` and `bun run test` get the server
  themselves. Otherwise use `cd rust && ~/.cargo/bin/cargo build` (shared with `cargo test`).
- One test file: `bun test <file>`. A plain one looks for the release binary, so point it at the quick build:
  `B=$PWD/rust/target/debug/ckanban-rs; CKANBAN_CONTRACT_DAEMON="[\"$B\",\"dev\"]" CKANBAN_CONTRACT_CLI="[\"$B\"]" bun test test/contract/<file>`.
- A stand-in script that waits for a file or loops must end by itself when its test is cut off: in the loop, check that the
  test's folder and its process are still there (`[ -d '<folder>' ] && kill -0 <test's pid> 2>/dev/null || exit 1`), and end
  the test only after the run is over. Loops without this once ran for days.
- After changing code while the daemon runs from source: `bun run build:web && scripts/build-rust.sh &&
  rust/target/release/ckanban-rs restart`.

### The builds

Dev and test builds compile our own crates incrementally (`[profile.dev]` in `Cargo.toml`, with the measured times): a
one-line change rebuilds in about 15-25 s instead of 50-90 s, for about 1.7 GB more in `target/debug`.

`scripts/build-rust.sh` (what landings on main run for Leo's board) uses `[profile.local]`: release without the
link-time pass, incremental, `opt-level = 2` for our crates and 3 for libraries. cargo writes it to `target/local/ckanban-rs`; the script signs a copy
and moves it onto `target/release/ckanban-rs`, the path launchd runs. `--full` (or `CKANBAN_FULL_BUILD=1`) builds with
`[profile.release]` instead. The measured times and speed are in the comment above `[profile.local]`.
After a light build in the main folder (never in a ticket's copy) it also empties `target/debug` when nothing there was
written for 24 hours and no build or test is using it.

Published releases are built differently: `bun scripts/build-bin.ts vX.Y.Z [--arch arm64|x64]` builds the web page,
then `cargo build --release --locked --features embed-web --target <chip>` with `CKANBAN_VERSION` set and no sccache
(it doesn't count that variable), and copies the binaries to `dist/ckanban-darwin-<arch>` (release.yml signs them; Linux with `--os linux`). It is the only build
with the full release settings (`opt-level = 3`, thin LTO) and writes only to `dist/` and `rust/target/` (`build.rs` generates the
page's file table there).
`embed-web` makes `build.rs` put every file of `web/dist` into the binary (`web.rs` serves that copy), since an
installed binary has no source folder; without the feature the server reads `web/dist` from the folder, so
`bun run build:web && ckanban restart` keeps working.

Build the board's binary with `scripts/build-rust.sh` (extra arguments go to `cargo build`), not cargo
directly. On macOS it signs the binary with a fixed local certificate, "ckanban local signing" (self-signed, made once
in the login keychain on first use), and the identifier `io.ckanban.rs`. A plain cargo build is only ad-hoc signed, and
macOS privacy settings remember an ad-hoc binary by its exact hash, so after every build launchd's `ckanban-rs` would
ask again for the Desktop or Documents folder. With the fixed signature one "Allow" lasts across builds. If signing
can't be done the build still succeeds, ad-hoc signed, with a warning; `CKANBAN_SIGN=0` skips it. Check with
`codesign -d -r- rust/target/release/ckanban-rs` (it names the certificate, not a hash). `bun run test`,
`bun run dev` and the speed check build through it too.

The contract tests (`test/contract/`) are the tests of the outside behaviour: `bun run test` runs the related ones
against this binary, `bun run test:contract` all of them. The ones that compared Bun's server with this one side by side now compare this one with
Bun's answers recorded before P4 (`test/contract/golden/`). To try the server by hand, use a temp `CKANBAN_HOME` and
a project folder outside the real repo (a daemon on the real data folder sweeps ticket worktrees):
`CKANBAN_HOME=/tmp/ck-try CKANBAN_PORT=47811 rust/target/release/ckanban-rs dev`.

## Outside services (P2, `src/outside/`)

Ported from `src/integrations/` and the routes of `src/api/connections.ts`, `remote.ts`, `passes.ts` and
`system.ts`. `outside/routes.rs` takes them after the request gate, on both
listeners (the owner's phone is the user after its gate, as in Bun), then the JSON-only rule, as Bun's `api()`. JSON answers are masked with the saved keys.
- `mcp/`: the Connections window's MCP servers (`claude mcp list|get|add|remove|add-json|login|logout`, the probe
  session, sign-ins on a pseudo-terminal, board-only tools in `board-tools.json`, `mcp-seen.json`,
  `claude-ai-connectors.json` and the runs' connector list), refreshed at start and every 10 minutes; `mcp.updated`
  on the board's stream; the helper hears whether any server is connected for its check-in offer.
- `claude_signin.rs`: Claude Code's own sign-in from the board (`/api/claude-signin*`). `cloudflare/`: phone access at the
  user's own address (set-up, connector, login check).
- `signin/`: every `/api/passes*` route (keys reuse `src/passes.rs`), the OAuth sign-in (discovery, registration,
  PKCE, renewal) with states in memory, the MCP clients (streamable HTTP, stdio in its own process group) and
  `pass_call` for `automation-call`. Writes to `automation-passes.json` under its lock; the UI hears `integration.updated`.
- `phone.rs`: `GET`/`POST /api/remote` (`tailscale serve`, `remote.json`, the QR code byte for byte as
  `qrcode-generator`), `lastVisit`, and the link check (10 s after start, then every 3 minutes while on).
  `CKANBAN_TAILSCALE` points it at a stand-in; tests never run the real Tailscale.
- `agents_admin.rs`: `POST /api/agents/:id/install|uninstall` (Claude Code through `claude mcp`, Codex's
  `config.toml`), then the MCP list is refreshed.
- `bugreport.rs`: `POST /api/bug-report/draft` and `POST /api/bug-report` (`gh issue create`, the prefilled link
  when gh can't).
- `edge.rs`: the board's `api::Satellite` (the name is from when Bun was its satellite): pass calls, the Share
  menu's publishing (`ckanban_board::git::publish`, which runs this binary's `artifact publish-output`), answered
  here.

