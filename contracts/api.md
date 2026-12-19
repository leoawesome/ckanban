# ckanban daemon web API (contract)

This file describes the daemon's HTTP API as it behaves today (source: `src/api/server.ts`), so another implementation
can answer the same requests. Record types named here live in `src/core/types.ts` unless another file is given.
`src/cli/client.ts` (the CLI and MCP server) and `web/src` (the board UI) are the callers.

## Basics

**Base URL.** `http://localhost:<port>` (also `http://127.0.0.1:<port>`). The port is `CKANBAN_PORT` when set, else
`port` in `~/.claude-kanban/config.json` (default `7777`). The daemon binds `127.0.0.1` only.

**Second listener (phone access).** When `remotePort` is configured (`Config.remotePort`, default port + 1) the daemon
also listens on `127.0.0.1:<remotePort>`. Only `tailscale serve` points there. Every response on that listener carries
the header `x-ckanban-listener: remote`. Routes below that say "local only" refuse requests from this listener.

**Third listener (Cloudflare gate port).** `CKANBAN_CF_PORT`, else `cloudflarePort` in `config.json`, else port + 2,
on `127.0.0.1` only, and only while `cloudflare.json` is ready (on, `stage: "done"`, a `<team>.cloudflareaccess.com`
team, an `aud`, a plain host name and at least one allowed email; checked again on every request and every 5 s, and
the setup turns it on and off without a restart). It is the only port `cloudflared` may
point at. Every response carries `x-ckanban-listener: cloudflare`. Before anything else each request needs a Cloudflare
Access login token: the one `Cf-Access-Jwt-Assertion` header, else the `CF_Authorization` cookie
(`Cf-Access-Authenticated-User-Email` alone counts for nothing). The token must be an RS256 JWT (any other `alg`,
`none` and HS* included, is refused; so is a `crit` header) signed by a key of `https://<team>/cdn-cgi/access/certs`
(the `kid` names it), with `iss` exactly `https://<team>`, `aud` (string or array) holding the saved AUD, `exp` present
and `exp`/`nbf`/`iat` right within 60 s, and `email` on the allowed list (exact, any case). Keys are fetched at most
every 30 s (a new key id or keys over an hour old), one fetch at a time; keys over 3 hours old are dropped when a fetch
fails, and no keys means refused. A refusal is a 403 `text/html` page in plain words; `daemon.log` gets the reason
(at most once a minute per reason), never the token. A request that passes is served like a phone request (Host
must be the saved `hostname`, a change's or a WebSocket's Origin `https://<hostname>`; "local only" routes refuse it)
and, for user-only checks, counts as the user only when the caller's end of the connection is the cloudflared the
daemon runs (looked up with lsof; anything else, or a lookup that fails, is not the user); the token header and cookie are removed before any route sees it. Open
connections (WebSockets, the event stream) end when the port turns off or its team, `aud`, hostname or emails change,
and a WebSocket or event stream also ends when the token that opened it expires. `CKANBAN_CF_CERTS_URL` (tests only,
`http://127.0.0.1:` addresses only) replaces the certs address. One exception to the login: exactly `/mcp` and paths
under `/mcp/` (after the request target is normalised, so `/mcp/../api/x` is `/api/x` and needs the login) skip the
token check and go to the remote agents' MCP endpoint, which needs an agent key instead ("Remote agents" below) and
never reaches any other route. On this Mac's listener and the phone access listener `/mcp` is a plain 404.

**Format.** JSON in, JSON out (`content-type: application/json`). Exceptions are named per route (raw uploads, file
bytes, images, the event stream, an HTML OAuth page, the WebSocket).

**Request pipeline, in order:**

1. Host/Origin check (`requestRefusal`). On failure: status 403, `content-type: text/plain`, body `forbidden` (or a
   longer `forbidden: ...` text on the remote listener). Rules:
   - Local listener: `Host` must be exactly `localhost:<port>` or `127.0.0.1:<port>`. For any method other than GET or
     HEAD, an `Origin` header, when present, must be `http://localhost:<port>` or `http://127.0.0.1:<port>`. A
     mutation with no `Origin` is allowed.
   - Remote listener: refused unless phone access is on. `Host` must be the tailnet host (optionally `:443`). Header
     `tailscale-user-login` must equal the allowed login (case-insensitive). Mutations with an `Origin` must use
     `https://<tailnet host>`.
2. Paths not starting with `/api/` serve the web UI: a built file from the web folder (or the embedded assets of the
   binary), else `index.html` (SPA fallback). No UI built: 404 text `UI not built. Run: bun run build:web`.
3. `/api/attachments/...` is handled next (uploads are raw bytes).
4. Every POST, PATCH or PUT must send `content-type: application/json` (parameters ignored), else
   `415 {"error":"content-type must be application/json"}`. This applies even when the route reads no body.
   DELETE and GET bodies are never checked.
5. Route matching. No match: `404 {"error":"not found"}`.

**Error shape.** `{"error": "<text>"}`, sometimes with extra fields:
- `confirm`: on a 409 from the "work at the same time" check (values `huddle-open` or `run-active`); the UI asks the
  user and resends with `confirmParallel: true` (or, for a ticket move, `closeHuddle: true`). A ticket move's
  `huddle-open` also carries `huddleId`, `huddleState`, `handInWaiting` and, when working, `huddleWhy` (see the ticket
  PATCH notes).
- `code`: on errors from passes (`PassError.code`), when set.

Status mapping of thrown errors: `HttpError` its own status; `ConflictError` 409; `McpError`, `AgentError`,
`ScheduleError`, `LoopError`, `PassError`, `JobError`, `SnippetError`, `HuddleError`, `RemoteError`, `QuickChatError`
their own `.status`; `URIError` (bad percent encoding in the path) `400 {"error":"malformed URL"}`; anything else 500
with the error message. Some routes convert module errors (`FileError`, `DeviceError`, `BrowserError`, `ChromeError`,
`AttachmentError`, `BugReportError`, `LearnError`, `SimplifyError`, `HelpError`, `PrError`, `ShareError`, `DiffError`,
`AvatarError`, `HelperError`, `MessageError`) into `HttpError` with that error's status.

Path segments are percent-decoded before matching (`decodeURIComponent`).

**Secret masking.** Every JSON response (and every event-stream message) passes through `maskSavedJson`: any value of a
key saved on this Mac (board keys, passes) is replaced before it leaves the daemon.
Masked the same way where they are saved or sent: a ticket's title and body are saved with this board's keys as `${NAME}` (the
variable every run on the board gets the key under) and any other saved value as `***` (text already in `ticket.md`
is left as it is until it is changed), comments as `***`, and a bug report's title, description and ticket text are
masked (`***`) before `gh issue create` or the fallback link. Other ticket.md fields (a run's `outcome`, `error`,
`lastActivity`, `notice`, `tags`) are not masked on disk; their answers are.

### Special headers

| Header | Value | Effect |
|---|---|---|
| `x-ckanban-run` (`RUN_HEADER`) | `<board slug>/<ticket id>` | The caller is a board run or chat of that ticket (sent by the MCP tools inside runs). Many user-only actions refuse it (403). For ticket changes, "run rights" decide what it may touch (see below). Schedule and job edits are credited to that ticket. |
| `x-ckanban-huddle-agent` (`HUDDLE_HEADER`) | the agent's huddle token | The caller is a huddle participant. Used by huddle routes to identify the sender; most board changes refuse it. |
| `x-ckanban-source` (`SOURCE_HEADER`) | `ui`, `mcp`, `outside` or `outside:<MCP client name>` | Where the request comes from. `ui` turns on the "work at the same time" 409 (with `confirm`) on ticket PATCH and huddle start. Recorded on huddle posts (`HuddleSource`; anything else is `none`). `outside...` is sent by the MCP server's `chat_ticket` when no board run, quick chat, huddle agent or ask_ticket fork (`CKANBAN_OUTPUT_DIR`) started it (a Claude session outside the board); on ticket `POST .../chat` without `x-ckanban-run` or `x-ckanban-huddle-agent` it adds a mark to the ticket's `outsideIn` (name `Claude Code` for `claude-code`, `Claude desktop` for `claude-ai`, else `Claude`) and the queued message's `outside: {host}` (the mark's `qid` is that message's id; discarding it removes the mark, sending it again after a Stop sets the mark's `at` to then, and once it leaves the queue the mark gets `out`, when it did). The text Claude gets is unchanged. |
| `x-ckanban-quick-chat` (`QUICK_CHAT_HEADER`) | `<board>/<chat id>` | Sent by tools inside a quick chat run. Only used to refuse schedule deletes. |
| `tailscale-user-login` | Tailscale login | Remote listener only: must match the allowed login. |
| `x-file-name` | percent-encoded file name | Attachment upload: the original file name. |
| `origin` | page origin | Needed by user-only actions and the WebSocket (see below). |
| `x-ckanban-listener` (response) | `remote` | Set on every response of the remote listener. |

**Old front desk header.** ckanban no longer has Telegram or its front desk. A request that still sends
`x-ckanban-frontdesk` (from an older `ckanban` client) is handled exactly as one without it: the header means nothing.

**User-only check (`userOnly`).** Actions marked "user only" are refused with 403 when the request has
`x-ckanban-run` or `x-ckanban-huddle-agent`, or has no `Origin` header. On the remote listener the caller's end of the
TCP connection must belong to Tailscale's own forwarder, a root process that is the standalone app's system extension
or `tailscaled` (found with `/usr/sbin/netstat -anv` and `/bin/ps`); `tailscale serve status --json` must show no raw
TCP forward (`TCPForward`) at all, since one can reach the phone port under any spelling (unreadable settings refuse); and `X-Forwarded-For` (which Tailscale's HTTPS
proxy sets) must be exactly one address that is not one of this Mac's own. So a program on this Mac can't pass by calling
the port directly, the tailnet name, or a raw forward that stays in place; otherwise 403. The huddle routes' user-only
actions take the same check on the remote listener. The Mac App Store Tailscale runs as the user, so with it the phone can
read but not do user-only actions. `CKANBAN_PHONE_FORWARDER_UID` (contract tests only) names the one user id that counts
as the forwarder, and skips the Tailscale settings check. On the
local listener the peer TCP port must belong to a web browser the daemon did not start, nor in the process group or
session of a live run or job (process lookup in `rust/src/guard.rs`, kept per connection: see [Who may change
it](#from-the-user)); otherwise 403. The 403 text explains it is for the user only. A GET marked "user only
(read)" needs no `Origin` (a browser sends none on a same-origin GET); the other checks are the same.

**The server (since the Rust port's P4).** `ckanban-rs dev` (launchd's `ckanban` daemon) is the whole server: it owns
the board (taking `board.lock`; if another daemon holds it, it exits 1 naming the reason), answers every route here
itself and serves the built web page (`web/dist`) for any other path, `index.html` for paths that aren't files. A
route it doesn't have answers Bun's JSON `404 {"error":"not found"}` (or `415` for a change that isn't JSON). Bun's
front mode, satellite and shadow mode (and their `x-ckanban-front*` headers and stdin lines) went with Bun's server; a
deleted ticket's copy of the folder, like a Done one's, is removed when it is clean (with `CKANBAN_RUST_DELETE=0` it
is only reported in `rust-board-dryrun.log`). `rust-board-status.json` records each start and whether it stopped cleanly (`data-files.md`).

**Run rights (`runRights`).** Ticket changes sent with `x-ckanban-run` are allowed only for: a Planning chat answering
the user's typed message (any ticket of its board but its own: "requester"); a main ticket or tool group on its own
family ("planner"); an active work run or chat reply on other tickets of its board ("runner"); a chat on another board
answering the user's typed message ("guest"). Everything else is 403. Changes made this way get an `ai` comment on
the changed ticket naming who made them. An active run or chat can edit and stop its own ticket without a user message.
Direct deletion of its own ticket is refused. See ticket PATCH for moves.

### TicketView

Most ticket routes return a `TicketView`: a `Ticket` plus these fields (built by `view()` in http.ts): `running`,
`holdsSlot`, `resumeCommand`, `session` (`SessionSummary`, session.ts, or null; with a pending ticket proposal it
also has `pendingProposalId`, the card's id), `links`, `outputDir`, `shareJobs`,
`canCopyFile`, `terminalOpen`, `recovery`, `devices`, `signInPause`, `chromeAbove`, `browsersAbove`, `folderWait`, `taskFolderWait` (main tickets), `folderShare`, `sameFiles`, `userWait`,
`attention`, `snoozed`, `huddleBusy`, `huddleLine`, `costUsd`, `planUsed`, `runCap`; for a main ticket also `familyWorking`,
`stepsRunning`, `familyCard` (with `plan`, the feature's plan %); for a sub-feature `subFeatureOf`; for a tool ticket `mainTicket`. Board listings add
`feature: true` on open features. `links` is `{url, label, at, source}[]` newest first (`board/links.ts`): claude.ai
artifact URLs from the ticket's session, its huddle teammates' sessions (`huddle:@<handle>`) and its `ai` comments
(`result`; label from the Markdown link text, else `claude.ai artifact`), plus its share links (`share`).
`signInPause` is null unless its run (or a huddle helper working on it) waits in a sign-in pause:
`{browser, browserName, site, siteName, url, since, endsAt}` (see Browsers and devices).

### Event stream

`GET /api/events` returns `text/event-stream` (`cache-control: no-cache`). It starts with the comment `: connected`
and sends `: ping` every 15 s. Each bus event is one `data: <json>` message. Event `type` values (`src/core/events.ts`):
`ticket.updated`, `ticket.deleted`, `activity`, `profile.updated`, `session.updated`, `draft`, `mcp.updated`,
`schedule.updated`, `loop.updated`, `integration.updated`, `job.updated`, `snippets.updated`, `devices.updated`,
`browsers.updated`, `restart.updated`, `awake.updated`, `helper.updated`, `helper.message`, `messages.updated`,
`learned.updated`, `huddle.updated`, `huddle.message`, `huddle.activity`, `huddle.session`, `chat.updated`,
`chat.draft`, `chat.activity`, `context.updated`, `claude-signin.updated`, `run-undo` (`{profile, id}`: a run of that ticket was undone or redone), `disk.freeup` (`{status}`: Free up space moved on, the same object
as `GET /api/disk/free-up`), `disk.space` (`{space}`: the same object as `GET /api/disk`, sent when the free space
moves by a tenth of a GB at the minute check, or after Free up space finishes), `update.updated` (the fields of
`UpdateInstall`, flat like `restart.updated`: sent on each change of Update now).

`messages.updated` is `{unread, alerts}`, both the open-alert count (see `GET /api/messages/alerts`; `unread` for
pages from before the Alerts page). It is sent only when that number changes, about 0.2 s after the message or wait
record write that changed it (a message, a tap, the user opening a ticket, a ticket that stops waiting or is
deleted), and once at start. `helper.message` is `{id, level ("urgent"|"reminder"|"summary"), oneLine, ticket}`;
`ticket` is `{board, ticketId}` when an urgent alert or reminder is about one ticket, else null.

`UpdateInstall` (`install` of `GET /api/version`, `POST /api/update`, `update.updated`):
`{state, from, version, error, changed, startedAt, finishedAt, autoRestart}`. `state`: `"idle"` (none since the daemon started),
`"downloading"`, `"checking"` (checksum, signature, that it starts), `"installed"` (swapped in; the daemon restarts
once nothing is running, see `GET /api/restart`), `"upToDate"` (already the latest; nothing changed) or `"failed"`.
`from`: this daemon's version; `version`: the release being installed (null until it is known); `error`: for
`"failed"`, plain words ending `Nothing was changed.` (e.g. `The download didn't match its checksum, so it may be
damaged or tampered with. Nothing was changed.`), else null; `changed`: true only for `"installed"` (a failure never
replaces anything); `startedAt`/`finishedAt`: ISO or null; `autoRestart`: false when the daemon runs in the foreground
(not as the launchd job `io.ckanban.daemon`), where `"installed"` asks for no restart and the page says to restart it
yourself. A failed or up-to-date one can be started again. Downloads are https only (redirects too), capped in size
(release JSON 2 MB, SHA256SUMS 1 MB, binary 200 MB), and the binary must be signed by the Apple team built into
release binaries (else this binary's own team; an unreadable one fails the update).
- `ticket.updated`: `ticket` is replaced by its `TicketView`.
- `session.updated` and `huddle.updated` are followed by an extra `ticket.updated` message for the affected ticket.
- `activity`: long strings inside `event` are cut (`liveCut.ts`).

### WebSocket (terminal)

`GET /api/profiles/:slug/shell?ticket=<id>&cols=<n>&rows=<n>` upgrades to a WebSocket for an interactive shell in the
board folder, or in that ticket's copy of the folder. `cols` default 80, `rows` default 24, both clamped to 1..1000.
The upgrade needs an `Origin` equal to the board's own origin (local) or the tailnet URL (remote).
- Errors before the upgrade, in this order: `501` when the Bun runtime has no PTY support; `403` bad Origin; `400`
  invalid ticket id (`^[A-Za-z0-9_-]{1,80}$`); `404` unknown ticket; `400` not a WebSocket upgrade.
- The shell starts in the ticket's copy of the folder, or the board folder when the ticket has none or no ticket is
  given. A `cols` or `rows` of 0 or not a number means the default; resize messages are clamped the same way.
- Client to server (JSON text): `{"type":"input","data":"..."}`, `{"type":"resize","cols":n,"rows":n}`,
  `{"type":"restart"}`. Other or invalid messages are ignored.
- Server to client: binary frames with terminal output (scrollback first on connect), and JSON text
  `{"type":"exit","code":n}`, `{"type":"error","message":"..."}` (shell couldn't start), `{"type":"reset"}` (before a
  restart). One shell per board/folder is shared between tabs.

## System and misc

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/health` | | 200 `{claude, git, gh, pty}`, all booleans (whether each can be found or used) | |
| POST | `/api/debug/profile` | query `seconds` (default 15, 1 to 120) | 200 `{file, hot: [{fn, where, selfMs, totalMs}]}`: the report in `<data>/debug/` (Bun: a `.cpuprofile`; the Rust board: a macOS `sample` report, `totalMs` = `selfMs`) | 403 with `x-ckanban-run`, Host not localhost/127.0.0.1, Host on the remote port or the phone access listener; 500 a profile is already being taken |
| GET | `/api/events` | | event stream (above) | |
| GET | `/api/version` | | 200 `{version, latest, updateAvailable, url, install, justUpdated, host}` (update.ts): GitHub's latest release, asked at most every 6 hours. `install` is Update now's state (`UpdateInstall`, below); `justUpdated` is `{from, to, at}` (`at` ISO) when this daemon is the version the last update installed (from the board or `ckanban update`, `last-update.json`) at most 7 days ago, else null: the page shows "You're on v`to`" once per `at`. `host` is `"mac"` or `"linux"`, the computer the board runs on (the page calls it "Mac" or "computer"). **Test hook:** `CKANBAN_RELEASES_URL` replaces GitHub's releases address | |
| POST | `/api/update` | body ignored; the user only (as `/api/restart/now`: the user's browser on this Mac or their phone through phone access) | 202 `UpdateInstall` with `state: "downloading"`, `alreadyRunning: false`: Update now started in the background (`rust/src/self_update.rs`, the same steps as `ckanban update`): the latest release's binary for this Mac's chip is downloaded and checked against the release's `SHA256SUMS`, its signature and that it starts and reports the release's version, then swapped in for the running binary, and a quiet restart is asked for (as `POST /api/restart`). Progress: `install` of `GET /api/version` and the `update.updated` event. 200 `UpdateInstall` with `alreadyRunning: true` when one is downloading or checking, or is installed and waits for the restart (single flight: nothing new starts) | 403 `{error}` not the user (a run, script or other program); 409 `{error}` a build from source ("dev"): `This board runs from source, so it can't update itself from the board. …` |
| GET | `/api/usage` | query `fresh=1` asks Anthropic now (still at most one call a minute) | 200 `UsageView` (usage-cache.ts), see "Plan usage" below | |
| GET | `/api/spend` | | 200 `SpendIndex.recent()` (spend.ts): `{ day, costUsd, boards }`, see "Today's spend" below | |
| GET | `/api/plan` | | 200 `{plans: {claude: {fiveHour, week}}, working, fetchedAt, error?, stale?}`, each window `{utilization, resetsAt, pctPerUsd}`, see "Plan %" below | |
| GET | `/api/team-usage` | | 200 `{teammates: {name: Usage}, templates: {name: Usage}}`, `Usage {huddles, lastUsed, costUsd, recent: [{board, huddle, ticket, title, at, costUsd}]}` (newest first, at most 5), over every board's huddles, closed ones included | |
| GET | `/api/awake` | | 200 `{held: boolean}` | |
| GET | `/api/disk` | | 200 `{freeBytes, low, lowBelowBytes, checkedAt}`: free space on the disk holding the data folder (and the ticket copies), read with `statvfs` and kept a minute; `low` is `freeBytes < lowBelowBytes` (10 GB); `freeBytes` null (not low) when it can't be read. `CKANBAN_FAKE_FREE_GB` replaces the reading (tests) | |
| GET | `/api/disk/free-up` | | 200 `FreeUp {state: "idle" \| "running" \| "done", phase: "removing" \| "trimming" \| null, reportOnly, startedAt, finishedAt, bytesFreed, foldersRemoved, foldersTrimmed}`: the last Free up space (`state: "idle"` before any since the start) | |
| POST | `/api/disk/free-up` | body ignored (`{}`) | 202 `FreeUp` with `state: "running"`, `alreadyRunning: false`: started in the background: clean copies of Done and deleted tickets removed (the start-up sweep), then every kept Done copy's packages removed without the 3-day wait (`git/trim.rs`). `bytesFreed` adds up the sizes of what was removed; `reportOnly` true (with `CKANBAN_RUST_DELETE=0`) removes nothing and frees 0 (`foldersRemoved`/`foldersTrimmed` then count what would go). `error` is set when it stopped early. Progress: `GET` or the `disk.freeup` event | 200 `FreeUp` with `alreadyRunning: true` when one is running |
| GET | `/api/restart` | | 200 `{pending, waiting, mode, since, holdAt}` (see Runs below) | |
| POST | `/api/restart` | body ignored | 200 `{running, alreadyPending}`: restart once no run is active (quiet), merged into a restart already wanted (`alreadyPending: true`) | 501 not running as the daemon |
| POST | `/api/restart/now` | body ignored; the user only | 200 `{running}`: holds new work and restarts at once (a moment after answering); wins over a quiet wait. Runs cut off carry on after the restart | 403 `{error}` not the user (a run, script or other program) |
| GET | `/api/claude/projects` | | 200 list of Claude Code projects (`listClaudeProjects`) each with `hasProfile` | |
| GET | `/api/claude/defaults` | | 200 `claudeDefaults()` plus `versions` (learned model versions) and `versionsSince` (family → when its current version was first seen in a run) | |
| GET | `/api/providers` | | 200 `ProviderInfo[]`, one per AI in the order claude, codex, gemini, grok: `{id, name, installed, signedIn: boolean \| null, account: null, plan: string \| null, models: {id, label, efforts: string[], default: boolean, defaultEffort?: string \| null}[], capabilities: {contextPanel, rewind, branch, terminal, connections, usageMeter, artifacts, slashCommands, contextTotal, browser, steer}, usage}` (`rewind`: Rewind and Fork from here, Claude and Codex; `branch`: Branch, every AI). Never an email. Claude's `signedIn` is the board's own sign-in check (see "Claude's sign-in") as last seen, read at each request: `false` only when every account Claude could use said it is signed out (the one new runs use; with "switch by itself" on, any other one signed in is enough), `null` while that isn't known (not checked yet, or the last check failed or timed out), which counts as able to run. The hand-off, the teammate gallery and huddle seats use the same state. Setup is probed at start and kept; an answer older than 5 minutes is refreshed in the background (the request gets the kept one), so the route never waits on the tools except before the first probe ends. `usage` is Claude's plan usage as `GET /api/usage` last kept (no request to Anthropic). Codex's is its plan windows as last kept (from its runs' reports, else a background poll of `account/rateLimits/read` every 5 minutes while signed in; never asked on the request): `{kind: "plan", plan, windows: {id: "primary" \| "secondary", label: "5 hour" \| "weekly" \| ..., windowMinutes, usedPercent, resetsAt: ISO \| null, warn: usedPercent >= warnAt, full}[], warnAt: 80, warn, limitReached, limitType: string \| null, checkedAt: ISO, from: "run" \| "poll"}` (a window whose reset has passed shows 0%); signed in with an API key: `{kind: "apiKey", windows: [], ...}`; null when not found, signed out or not asked yet. The dollar cap (`runCapUsd`) never applies to Codex runs; a Codex run that hits its limit waits with `outcome: "limit"` and `limit.resetAt` from its full window (`limit.provider: "codex"`, no `limit.account`), and continues like Claude's. Codex's models and efforts come from its own `model/list` (`ultra` left out), `plan` from its `account/read`; not found: `installed: false` with no models; found but signed out: `signedIn: false`. Gemini (agy over ACP): models from `agy models`, one per model with the efforts its ids carry (`gemini-4-hydrogen` with low..xhigh, default effort high), `plan: null`, `usage` its weekly buckets from `agy usage --json` in Codex's shape (`id` the bucket's id such as "gemini-weekly", `label: "weekly"` (with more than one model group, the group's name first), `windowMinutes: 10080`, `usedPercent` = 100 x (1 - remaining_fraction), `plan: null`, `from: "poll"`, `limitType: null`), polled in the background every 5 minutes (30 when it fails or is signed out) and right away when a run hits the quota, null until the first answer or when signed out; no dollar cap; a run that hits its quota waits with `limit.provider: "gemini"` and the reset agy names ("Resets in 2h30m0s"). Grok (`grok agent stdio` over ACP): signed in from `grok whoami`, models from `grok models` (only Grok's own `grok-*`, each with efforts low..xhigh, default high), `plan: null`, `usage` its monthly window from `grok usage --json` in Codex's shape (`id`/`label` the period, "monthly", `windowMinutes: null`, `usedPercent` as Grok gives it, `plan` Grok's plan name such as "Team", `from: "poll"`), polled like Gemini's; no dollar cap; a run signs in with Grok's cached sign-in (`authenticate`, `cached_token`) and a run that hits its plan limit waits with `limit.provider: "grok"` | |
| POST | `/api/providers/refresh` | `{}` | 200, the same list after probing every AI again now ("Check again" after installing or signing in); waits for the probe and for a new check of every Claude account's sign-in | |
| POST | `/api/pick-folder` | body ignored | 200 `{path, error?}` from the native folder picker: `path` null on Cancel; `error` (osascript's message) only when the picker couldn't open | |
| GET | `/api/version-history` | query `path` (absolute) | 200 `{git, repo}`: `git` true when git is installed (else false); `repo` is `repoKind()` (`plain`, `empty`, `local` or `remote`) or null when git is missing or the folder doesn't exist | 400 path missing or not absolute |
| POST | `/api/version-history` | `{path}` (absolute), or `{path, cancel: true}` | 200 `enableVersionHistory()` result plus `repo`; 202 `{pending: true}` while runs edit that folder in place: the request is saved in `version-history-pending.json` and the board turns it on by itself (same checks again) once the last of them ends, then drops it (a failure is a comment on the newest of those tickets); `cancel: true` drops the request, 200 `{pending: false}`. From the hold until it is on, tickets that would edit that folder in place wait (a direct start is refused with a plain message) | 400 path, 400 git not installed, 404 folder missing, 409 version history is being turned on there right now, 500 git failed |
| GET | `/api/cron/preview` | query `expr` | 200 `{valid, error, summary, next: ISO[3]}`; invalid gives `valid:false` with `error` | |
| POST | `/api/bug-report/draft` | `{profile?, ticketId?}` | 200 `draftReport()` (bugreport.ts) | `BugReportError` status |
| POST | `/api/bug-report` | `{title, description, include?: string[], source?: "ui"\|"ai"\|"cli", profile?, ticketId?}` | 201 when an issue URL came back, else 200; `submitReport()` result | `BugReportError` status |
| GET | `/api/inbox` | | 200 array, oldest wait first: `{profile, profileName, id, title, attention, snoozedUntil?}` over every board | |
| GET | `/api/activity` | | 200 `{now, stuckAfterMs, commandStuckAfterMs, counts: {needsYou, stuck, working}, items}` over every board: what the Mac menu bar app shows (below) | |
| GET | `/api/tickets` | query `scope=open` | 200 command bar rows of every open ticket on every board (cmdbar.ts) | 400 other scope |
| GET | `/api/tickets` | query `scope=done`, `q`, `board?`, `limit?` | 200 best-matching Done rows | |
| GET | `/api/tickets` | query `scope=since`, `since` (ISO time), `limit?` (default 30, at most 100) | 200 `{tickets, total, counts: {needs, finished, working}, boards}`: the "Since you left" window. Every board's cards whose own `updatedAt` or a hidden task's is after `since`, or one of whose tickets runs now; a task without its own card counts for its main ticket's card, hidden sub-cards are left out. Each card is in one group: `needs` (waits on the user: `attention` as in the Inbox), else `working` (one of its tickets runs), else `finished` (a run ended (`runEndedAt`) or it moved to Done (`doneAt`) after `since`); other changes aren't listed. Sorted needs, finished, working, newest change first; `total`, `counts` and `boards` (how many boards have rows) count every card, `tickets` only the first `limit`. Row: `{profile, profileName, id, title, status, group, line, at, changedAt, attention?, via?}`: `line` is the attention label (needs), the latest step `lastActivity` (working), or Claude's last message, else its last result comment, else `lastActivity` (finished, capped at 4000); `at` is `attention.since`, `runStartedAt` or the end time; `via` `{id, title}` is the task that decided the group when it isn't the card. Fast on big boards: only the in-memory index is walked, and only sent rows read a file | 400 `since is required (an ISO time)` |
| GET | `/api/tickets` | no scope | 200 one light row per ticket on every board: `{profile, profileName, id, title, status, running, updatedAt, body, summary, prUrl, mainTicket?}` (texts capped at 4000 chars) | |
| POST | `/api/tickets/lookup` | `{ids: string[], board?: string}` | 200 `{tickets: {"<id>": {board, boardName, title, status}}}`: each id's ticket, for the page's ticket links. Only ids matching `^t_\d{8}_[a-z0-9]+$` are looked up (others dropped, so no path tricks), repeats once, at most 100 (the rest ignored). An id on several boards: the `board` given, else the first board in list order (oldest first). Ids not found are left out. `boardName` is the board's name (its slug when it has none), `status` its column. Each id is looked up by name on each board (the index's listing, else one stat of that ticket's file); never a scan of every ticket | 400 not JSON, or no `ids` array |
| POST | `/api/automation-call` | `{token, service, tool, args}` | 200 `{result}` (`LoopManager.call`) | `LoopError`/`PassError` status |

**Plan usage (`GET /api/usage`).** Always status 200; failures are in the body. The answer is one of:
- `{ windows, fetchedAt }`: the last good numbers. `windows` is `{ key, label, percent, resetsAt }[]` (`key` such as
  `five_hour`, `seven_day`, `seven_day_opus`; `percent` 0-100; `resetsAt` ISO or null), only keys starting with
  `five_hour` or `seven_day` that carry a numeric `utilization`, `five_hour` first. With `stale: true` and `error` when
  a later check failed, plus `limited: true` and `retryAt` (ISO) after a 429.
- `{ error, fetchedAt }` when there were never any numbers, plus `limited` and `retryAt` after a 429. No credentials,
  an expired token, an unreachable or failing endpoint all land here.

Caching (`UsageCache`): one call in flight for everyone; a good answer is reused for 4 minutes; never more than one call
a minute, `fresh=1` included; after a 429 a growing wait (1, 2, 4, 10 min, or `retry-after` when longer, capped at
30 min); the state is saved to `usage-last.json`, read at start and again whenever another process changed it (a check either one made counts for both). The request is
`GET <CKANBAN_USAGE_URL>` with `authorization: Bearer <token>`, `anthropic-beta: oauth-2025-04-20`. Environment:
- `CKANBAN_USAGE_URL`: the usage endpoint (default `https://api.anthropic.com/api/oauth/usage`). Tests point it at a local fake.
- `CKANBAN_NO_KEYCHAIN=1`: read the token only from `$CLAUDE_CONFIG_DIR/.credentials.json` (default
  `~/.claude/.credentials.json`), JSON `{ "claudeAiOauth": { "accessToken", "expiresAt" (epoch ms, optional) } }`.
  Unset on macOS: the keychain items `Claude Code-credentials` (the OS user's account, then any) are read too, and the
  login with the latest `expiresAt` (none counts as latest) wins.

**Plan % (`rust/board/crates/sessions/src/extras/plan.rs`).** How much of the plan's 5-hour and weekly windows something used, in
percent of that window, keyed by plan so another can be added: `PlanUsed = {claude: {fiveHour: number|null, week:
number|null}}` (null: unknown, e.g. no window history yet). A share is a session's cost in a window (every transcript
under `~/.claude/projects`, priced with the board's price table) × the window's utilization ÷ this Mac's cost up to the
last plan check, capped so the whole Mac adds up to at most 100%. A ticket counts its own sessions, its huddles' helper
agents and its side calls. Where it is served:
- `TicketView.planUsed` (where `costUsd` is set; every window added up, helpers included; null until the background
  job worked it out) and `familyCard.plan` (the main ticket and every ticket below it).
- `GET .../tickets/:id/usage` adds `plans: {claude: {fiveHour, week}}`, each `{now, total, helpers, window:
  {utilization, resetsAt, seenAt}|null, pctPerUsd}`, `runs[].plans` (`PlanUsed`, the run's part of the ticket's own
  share) and `family` (`PlanUsed` for a main ticket, else null). `costUsd`, `pct5h`, `totals` stay.
- Codex: a ticket whose runs logged Codex plan reports (`system`/`rate_limits` events) also gets `codex: {fiveHour,
  week}` in `TicketView.planUsed`, in `runs[].plans` and as `plans.codex: {fiveHour: {total}, week: {total}}` in the
  Usage answer: per window, what Codex's own used % grew between the run's reports (the whole new window's % after a
  reset; the first report only sets the start). Codex counts everything on the account and reports whole percents,
  so it is an estimate. Absent for every other ticket.
- A huddle view adds `planUsed` (its helper agents), `planBudget` (`maxCostUsd` at the recent rate, null without
  history) and `participants[].planUsed` for agents.
- A schedule row adds `spend7dPlan` (`spend7dUsd` at the recent rate; null without history).
- `GET /api/plan`: the windows now from the plan check, `pctPerUsd` per window (median of the last 10 closed windows
  with enough activity; null without history: show dollars) and `working` (tickets running).
The history is `plan-windows.json` in the data folder (see data-files.md); limits that stop work stay in dollars.

**Today's spend (`GET /api/spend`).** `{ day: "YYYY-MM-DD" (local), costUsd, boards: { slug, name, costUsd }[] }`,
one entry per board in board order, then `{ slug: "~helper", name: "Alerts", costUsd }` when the alerts job spent
anything today. A board's cost is today's share of: its tickets' `activity.jsonl` result lines (each line carries the
session's running `total_cost_usd`; the growth counts, on the line's local day), its tickets' `side-spend.jsonl`, its
quick chats' `chats/<id>.activity.jsonl` and `.side-spend.jsonl`, and its entry in `spend-days.json`. Files untouched
since local midnight are skipped. The answer is reused for 5 seconds.

### Immediate restarts in chat

In a ticket or quick chat with any teammate, send **Force restart the board now** as a message on its own.
Add **only if no huddle is running** to check every board. The board names a blocking huddle and leaves
nothing queued. A stopped or closed room does not block. Send a fresh message to override or retry.
An ordinary restart still waits for quiet.

The board handles this command directly on ticket `POST /chat`, new quick chat `POST /chats` and
`POST /chats/:cid/messages`. The composer supplies both `typed: true` and `restartEligible: true` for direct input.
Missing or false flags disable the command. Legacy ticket drafts retain guest mentions with `typed: true`
and no restart eligibility. Held suggestions and generated replies cannot opt in.
The page supplies a fresh UUID `requestId` per send and
`x-ckanban-source: ui`. The same owner check as Restart now is required. A run, an outside client,
a generated reply, a file or a quote grants no permission. There is no permission for MCP to hold or replay.
The server matches the entire message, ignoring case and optional “please” and final period or exclamation.
“Force restart” and “Restart the board now” also work. Only the no-running-huddles condition is supported.
Other messages cannot trigger an immediate restart. An unrecognized condition on the command is refused.
A duplicate ID or blocked command returns 409. The normal chat response on success starts no new AI turn.
After restart, the original conversation includes the request and one board confirmation. Active work
uses the same recovery as the browser's Restart now control.

### Activity for the menu bar

`GET /api/activity` (contract test `test/contract/activity.test.ts`) answers from memory and the Inbox's own rows,
never by reading every ticket, chat or log, so the Mac menu bar app can ask every few seconds. `items`, in this order:

- `state: "needs_you"`, `kind: "ticket"`: the Inbox's rows that aren't snoozed (oldest first), with `reason` (the
  attention's `label`) and `since`; `startedAt` and `lastOutputAt` are null.
- `state: "stuck"` or `"working"`: the work going on now, one row per ticket (a run and its huddle helpers share
  one), oldest start first, skipping tickets already listed as needing the user. `kind` is `run` (work, a follow-up, a
  scheduled ticket), `chat` (a chat reply or Planning chat), `huddle` (only huddle helpers are working on the ticket)
  or `job` (a scheduled command; `id` is the ticket that set it up or null, `title` the job's name; never stuck).
  `startedAt` and `lastOutputAt` are ISO times. Stuck: no output for `stuckAfterMs` (10 minutes), or
  `commandStuckAfterMs` (30 minutes) while a command or background task the run started is still going, or the
  board's own watchdog marked the run `stalled`. A session waiting between turns is not listed.
  `CKANBAN_STUCK_MS` in the daemon's environment sets both thresholds (tests).

Each item also has `profile`, `profileName`, `id` and `title`; a click opens `<board>/#/<profile>/<id>`.

## Attachments

Handled before the JSON content-type rule.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| POST | `/api/attachments` | raw bytes; `content-type` an image type from `IMAGE_TYPES` or `application/octet-stream`; header `x-file-name` | 201 `{url: "/api/attachments/<name>", path}` | 415 other type; `AttachmentError` status (size etc.) |
| GET | `/api/attachments/:name` | query `download` (present), `name` (shown file name) | 200 file bytes with its type, `nosniff`, `content-security-policy: sandbox`, `cache-control: private, max-age=31536000, immutable`; `content-disposition` attachment for downloads and Office files, inline when only `name` is given | 404 not found |
| GET | `/api/attachments/:name/info` | | 200 `{size}` | 404 |
| GET | `/api/screenshot` | | 200 `{available}`: true only on a Mac, on the board's own port, from a loopback caller with no forwarding header (`x-forwarded-for`, `forwarded`, `x-real-ip`, `cf-connecting-ip`, `tailscale-user-login`) | |
| POST | `/api/screenshot` | no body; same caller rule as `available` | 201 `{url: "/api/attachments/<name>.png"}` after the user drags a region (`screencapture -i -x`); 200 `{cancelled: true}` after Esc, a click without a drag, or 5 minutes open | 403 `{error}` not this Mac (phone access, Cloudflare, forwarded) or not a Mac, before any capture starts; 409 `{error}` another capture is open; 500 `{error}` `screencapture` failed (Screen Recording not allowed) |

Any other method or shape under `/api/attachments`: `404 {"error":"not found"}`; there is no list or delete route. A
name that isn't a generated one (`<32 hex>.<ext>`, so no `../`) or a missing file: `404 {"error":"attachment not
found"}`, also for `/info`.
- Upload errors (`AttachmentError`): `415` for another content type or a file kind that can't be attached (the
  extension comes from `x-file-name` when it has one, else from the image type), `400 file is empty`,
  `400 file is not a valid <EXT> file` (first bytes don't match: PNG/JPEG/GIF/WebP/PDF magic, a zip for Office files,
  no NUL in the first 8 KB of text), `413 file is larger than 25 MB` (exactly 25 MB is accepted).
- Served types: images with their type, PDF and Office files with theirs, every text or code kind (`.html` too) as
  `text/plain; charset=utf-8`.
- Attachments are files of the data folder, not of a ticket: deleting a ticket deletes the ones its description,
  comments, queued messages and chat transcript refer to; moving a ticket to another board keeps the same names.

## Remote (phone access)

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/remote` | | 200 `RemoteStatus` (remote.ts) plus `qrSvg` (or null) and `local` (request came in on the local listener) | |
| GET | `/api/remote/status` | | 200 same shape as GET `/api/remote`, reports missing Serve links without probing the phone listener or repairing them | |
| POST | `/api/remote` | `{enabled: boolean}` | 200 same shape, `local: true` | 403 remote listener, 403 `x-ckanban-run`, 400 enabled not boolean, `RemoteError` status |

- Checks run in the order listed, before any Tailscale command. `on` runs `tailscale status --json` and
  `tailscale serve --bg --https=443 http://127.0.0.1:<remote port>`, then writes `remote.json`; `off` writes
  `enabled: false` first (or deletes the file when it held nothing usable), then reads `tailscale serve status --json`:
  nothing on HTTPS 443, or 443 sent to another address than the phone listener, is left as it is (plain off). Otherwise
  it runs `tailscale serve --https=443 off`; Tailscale's "handler does not exist" is plain off too, any other failure
  is `warning` (still 200). `RemoteError` statuses: 424 Tailscale missing, stopped, not signed in or Serve not enabled;
  409 the phone access listener isn't answering; 502 Tailscale failed.
- Phone access uses `GET /api/remote/status` for initial checks and retries. Until the updated daemon restarts, an older server may reject this path. Keep editing locked and retry the same path. Never fall back to `GET /api/remote` or a query flag that older servers can ignore. Existing repairs on the original route and the periodic check remain unchanged.
- `GET /api/remote` while phone access is on also runs `tailscale status --json` (at most 3 s) and adds `tailscale`
  (`running`, `stopped` or `unavailable`) and `backendState`. While off it runs nothing. When running, it also checks
  the link (below) and adds `serve`: `ok`, or `missing` / `other` / `public` with `serveProblem`, a plain-words sentence
  for the user. No `serve` when `tailscale serve status --json` can't be read.
- The link check (also 10 s after start and every 3 minutes while on, `daemon.log` lines start `phone access:`): HTTPS
  443 sent to `http://127.0.0.1:<remote port>` is `ok`. Nothing on 443: when the phone listener answers, it runs
  `tailscale serve --bg --https=443 http://127.0.0.1:<remote port>` (tailnet only, never Funnel) and logs one line;
  else `missing`. 443 sent elsewhere is `other` and Funnel on 443 is `public`; both are left as they are. Other ports
  (another app's Funnel on 8443) are never touched.
- The `tailscale` command is `CKANBAN_TAILSCALE` when set (tests point it at a stub), else
  `/Applications/Tailscale.app/Contents/MacOS/Tailscale` when that exists, else `tailscale` on PATH (run with
  `TAILSCALE_BE_CLI=1`).
- Refusal texts on the phone access listener (403 `text/plain`): `forbidden: phone access is off (run \`ckanban remote
  on\` on the Mac)`; `forbidden` for another Host or a mutation's foreign Origin; `forbidden: open this board signed in
  to Tailscale as its owner` for a missing or other login. `remote.json` is re-read when its mtime changes.
- Phone access through Cloudflare goes through its own gate port ("Third listener" in Basics) and `cloudflare.json`
  (`data-files.md`); its setup routes are below.

## Phone access through Cloudflare

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/remote/cloudflare` | | 200 `CfStatus` | |
| POST | `/api/remote/cloudflare/key` | `{key: string}` | 200 `CfStatus` | 400 key not a string, not key-shaped, or refused by Cloudflare (`/user/tokens/verify` not `active`); 502 Cloudflare unreachable |
| DELETE | `/api/remote/cloudflare/key` | | 200 `CfStatus` (`keySaved: false`) | |
| POST | `/api/remote/cloudflare/setup` | `{hostname: string, emails: string[]}` | 202 `CfStatus` (`working: true`): the steps run on in the daemon; read `GET` until `working` is false | 400 bad hostname (`https://` and a trailing `/` are dropped, case is lowered) or no valid email; 409 already on for this address, set up for another address (turn off first), or a setup/off already running |
| POST | `/api/remote/cloudflare/emails` | `{emails: string[]}` | 200 `CfStatus`, plus `warning` when Cloudflare's rule couldn't be changed (the settings are saved first) | 400, 409 as above |
| POST | `/api/remote/cloudflare/off` | `{}` | 200 `CfStatus`, plus `warning` when something the board made couldn't be removed (its id stays; off again retries) | 409 a setup is running |

- The `/mcp` app exists only while at least one remote agent is active (not revoked; revoked agents kept for their
  log don't count), so a board with none keeps `/mcp` behind the email login. The `login` step makes it after the
  email login app when an agent is active, or removes it when none is (its failure only sets `mcpError`). Adding the
  first active agent (`POST /api/remote-agents`) makes it and revoking the last (`DELETE /api/remote-agents/:id`)
  removes it (app, then policy), the answer waiting for Cloudflare. A daemon start brings it in step the same way
  (makes it when an agent is active and it is missing or has `mcpError`, removes it when none is and it exists),
  retrying after 1, 5 and 15 minutes, then hourly; turning off removes it (app, then policy) before the email login.
- `GET` is open like `GET /api/remote` (it holds no secret). Every change is user only and refused in this order:
  403 `phone access can only be changed on this Mac` on the phone access listener and the Cloudflare gate port, 403
  `board runs can't change phone access` with `x-ckanban-run`, 403 `userOnly`; all before any Cloudflare call or file
  write. The key and the tunnel token are never in an answer or a log line.
- `CfStatus`: `{enabled, ready, stage, working, hostname, url, qrSvg, allowedEmails, teamDomain, keySaved, keyUrl, error,
  mcpBypass, mcpError, lastVisit, gate, gatePort, connector, tunnel, connected, stages}`. `mcpBypass`: on and the board's
  second Access app (on `<host>/mcp` and `<host>/mcp/*` only, a `bypass` policy for everyone, so agents reach `/mcp`
  with their own key instead of the email login) is made; `mcpError`: why that app couldn't be made or removed (null when fine;
  the rest of Cloudflare works without it). `enabled`: on and every step done; `ready`: the gate
  port lets logins in; `stage`: as in `cloudflare.json` (null when not started); `gate`: the gate port listens;
  `connector`: `running` or `stopped` (cloudflared); `tunnel`: Cloudflare's state of the tunnel (`healthy`, `degraded`,
  `down`, `inactive`, `missing`; asked at most every 15 s, for 3 s, only while on and with a key), `connected`: `healthy`
  or `degraded` (null when unknown); `qrSvg`: the address's QR code as in `GET /api/remote`, only while `enabled` (else
  null); `lastVisit`: the last request that passed the gate (`cloudflare-visit.json`), only
  while on. `stages`: one `{id, label, state, message, link?}` per step in order (`key` Cloudflare key, `domain`,
  `zeroTrust`, `cloudflared`, `tunnel`, `address`, `login`, `connector`); `state` is `done`, `todo`, `working`,
  `failed` or `needsYou` (the user must act in Cloudflare; `message` says what), `message` a plain sentence or null.
  `key` has `link` = `keyUrl`, `zeroTrust` has `link` `https://one.dash.cloudflare.com/`.
- `keyUrl`, the pre-filled Create API token page: `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=`
  + the URL-encoded `[{"key":"access","type":"edit"},{"key":"access_acct","type":"read"},{"key":"argotunnel","type":"edit"},
  {"key":"dns","type":"edit"},{"key":"zone","type":"read"}]` + `&accountId=*&zoneId=all&name=ckanban-phone-access`
  (Access: Apps and Policies edit, Access: Organizations read, Cloudflare Tunnel edit, DNS edit, Zone read).
- The steps, each saved as `stage` before it runs; one that stops saves `error`, `errorStage` and `needsYou`, and the
  next setup carries on from it: key (`GET /user/tokens/verify`); domain (`GET /zones?name=` from the longest suffix of
  the hostname; must be `active`); Zero Trust (`GET /accounts/:a/access/organizations` `auth_domain`; missing: "pick
  the Free plan (it costs $0, but Cloudflare asks for a card on file)"); cloudflared (found in Homebrew's places, PATH or
  `<data>/bin`, else `brew install cloudflared`, else Cloudflare's GitHub release checked against its listed SHA-256);
  tunnel (`cfd_tunnel` named `ckanban-<host with - for .>`, `config_src: "cloudflare"`; only the tunnel whose id the board saved
  is reused: when one with that name exists that the board didn't save, it is left alone and the board makes its own
  named `ckanban-<host>-<6 letters or digits>`;
  configuration ingress `[{hostname, service: "http://127.0.0.1:<gate port>"}, {service: "http_status:404"}]`; its
  token saved 0600); address (a proxied CNAME to `<tunnel id>.cfargotunnel.com`; any other record on that name that the
  board didn't make is never changed: `needsYou`); login (a reusable allow policy with one `{email: {email}}` per
  email, then a `self_hosted` Access app for the hostname using it; its `aud` is saved); connector (`enabled: true`,
  `stage: "done"`: the gate port opens and the daemon runs `cloudflared tunnel --no-autoupdate run` with
  `TUNNEL_TOKEN_FILE`, restarting it when it exits, ending it when the settings stop being ready or the gate port isn't
  listening, e.g. another program holds it: then the `connector` step is `failed` with a plain message such as
  "Another program is using the board's web address port ...").
- `off`: saves `enabled: false` first (the gate port closes, the connector stops), removes the tunnel token, then
  deletes the Access app, the policy, the DNS record and the tunnel the board made (404 counts as gone); the key stays.

## Remote agents

AI agents elsewhere (first Grok, through xAI's remote MCP tool) use the board's MCP tools at
`https://<Cloudflare hostname>/mcp` with a key of their own. Keys are profile-wide (`remote-agents.json`, data-files.md).

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/remote-agents` | | 200 `{enabled, address, addressReady, addressError, agents: RemoteAgent[]}` | |
| POST | `/api/remote-agents` | `{name: string}` | 201 `{agent: RemoteAgent, key: string}` | 400 no name, over 60 characters or control characters; 409 the name (any case) is taken by an agent that isn't revoked, or 50 such agents already; 415 not JSON |
| DELETE | `/api/remote-agents/:id` | | 200 `{ok: true, stopped, queued}` | 404 no such agent, or already revoked |
| GET | `/api/remote-agents/:id/log` | query `before?` (an entry's `at`) | 200 `{entries: {at, tool, ticket, profile}[], next}` | 404 no such agent |

- Every route is user only and refused in this order: 403 `board runs can't see or change remote agents` with
  `x-ckanban-run`, `x-ckanban-huddle-agent`, `x-ckanban-quick-chat`, `x-ckanban-agent` or an ask_ticket pass; then 403
  `userOnly` (on this Mac the user's own browser, on the phone access listener the owner's phone through Tailscale, on
  the Cloudflare gate port the board's own connector with a valid login). POST and DELETE also need the board's Origin;
  the two GETs don't (a browser sends no Origin on a same-origin GET), only the caller check. A key never opens these
  routes.
- `addressReady`: Cloudflare lets agents reach `address` (the `/mcp` app is made and its last try worked; false while
  Cloudflare is off or no agent is active, since the app exists only while one is). `addressError`: a plain reason
  when an active agent waits for Cloudflare to open the address (the last try failed: the agent is still made and its
  key works once the address opens; the next daemon start or agent add tries again), else null. POST and DELETE wait
  for that Cloudflare call (a few seconds) before answering.
- `RemoteAgent`: `{id, name, addedAt, lastUsedAt, actions, revokedAt?}`; `id` is `ra_` and 12 hex digits, `lastUsedAt`
  null until its first tool call, `actions` its tool calls so far, `revokedAt` only on a revoked agent. `enabled`: the
  Cloudflare address is ready (`cloudflare.json`); `address`: `https://<hostname>/mcp`, null when not enabled.
- `key` is `ckb_` and 43 base64url characters (32 random bytes); it is in the POST answer only and stored only as its
  SHA-256. DELETE revokes it at once: its open sessions end and any of its requests in progress answer 401. The agent
  stays in the list with `revokedAt`, and its log stays readable; at most 50 revoked agents are kept (past that the
  oldest revoked one goes, with its log).
- DELETE also stops every run the agent started that is still working, as the user's Stop does, and answers how many
  in `stopped` (also on the 500 whose list couldn't be saved). A run is the agent's when its ticket's `startedBy` is
  still `{remoteAgent: <its name>}` (a run the user or a board run started since is left alone). Only the tickets the
  agent's `create_ticket`, `update_ticket`, `move_ticket` and `chat_ticket` calls named are looked at (the newest 200,
  kept in `remote-agents.json` as `tickets: {ticket, profile?}[]`, never in the API's answers). Each stopped ticket
  stays where Stop leaves it and gets the note `Run stopped because the remote agent "<name>" was revoked.`
- DELETE also moves back to Backlog every ticket on that list that is in Ready waiting for a free slot (not running
  yet) and that the agent queued, so it never starts, and answers how many in `queued` (also on the 500). The agent
  queued it when its `startedBy` is still `{remoteAgent: <its name>}` (written when the agent moves it to Ready or
  makes it there; the user moving it to Ready again clears it, a board run's start replaces it). The check and the
  move happen under the board's start lock, so the ticket can't start in between. Each moved ticket gets the note
  `Moved back to Backlog because the remote agent "<name>" was revoked.`
- The log is newest first, 50 entries a page; `next` is the `at` to pass as `before` for the next page, null at the end.
  `ticket` is the ticket the call named (`id`, `ticket` or `ticketId`), else the first ticket id in its answer (a new
  ticket's), else null; `profile` the board it worked on, else null. `cutOff: true` marks a call the key's revoke cut
  off while it ran (the board may already have done it).

**The `/mcp` endpoint** (Cloudflare gate port only; MCP Streamable HTTP):

- Every request needs `Authorization: Bearer <key>` (one header) of an agent that exists now; else 401 `unauthorized`
  (`text/plain`, `WWW-Authenticate: Bearer`), the same for every method and path under `/mcp`. The key is checked first
  and a valid key is always served; only failures count: after ten failed attempts within 10 minutes from one client
  address (`Cf-Connecting-IP`, else the peer), further failures from it get 429 (`Retry-After: 600`) until they age
  out. Then: a path other than exactly `/mcp` is 404.
- `POST /mcp` (`content-type: application/json`, at most 1 MB): one JSON-RPC message or a batch, answered by the same
  code as `ckanban-rs mcp` (`initialize` echoes a supported `protocolVersion`: 2025-06-18, 2025-03-26, 2024-11-05).
  The answer is `application/json`, or one `event: message` Server-Sent Event when `Accept` takes `text/event-stream`
  but not JSON; 202 with no body when there is nothing to answer (notifications). `initialize` without a session opens
  one: `Mcp-Session-Id` (32 hex) on the answer. A request with `Mcp-Session-Id` that isn't this agent's open session
  is 404; one without it is served.
- `GET /mcp` 405 (`Allow: POST, DELETE`); `DELETE /mcp` with `Mcp-Session-Id` ends the session (204, else 404).
- `tools/list` is only these tools of `ckanban-rs mcp` (an allowlist: tools added later stay hidden): `list_profiles`,
  `list_tickets`, `get_ticket`, `get_family`, `search_chat`, `read_chat`, `create_ticket`, `update_ticket`,
  `move_ticket`, `stop_ticket`, `comment_ticket`, `chat_ticket`, `list_schedules`, `schedule_history`, `list_jobs`, `create_teammate`, `manage_teammate`.
  Calling any other tool is an error result (`... isn't available to remote agents`), `update_status` and `set_note`
  included: a feature's status and its pull request links, and a card's note, stay the user's and runs'.
  Without `profile` a tool uses the only board, else asks for one.
- The tools call the board's own API from the daemon with `x-ckanban-agent: <the agent's name, percent-encoded>`, the
  daemon's own per-start pass in `x-ckanban-agent-pass`, and no header of the caller. On any listener, a request with
  either header is 403 unless it is on this Mac's listener with exactly one of each, the right pass, none of the
  run, huddle, quick chat or ask_ticket headers, and one of the routes those tools use (GET profiles,
  tickets, a ticket, its family and comments, chat search and read, schedules, a schedule's history, jobs; POST a
  ticket, teammates/create or teammates/manage; PATCH a ticket; POST a ticket's stop, comments and chat). The board treats the agent like a
  board run for every "the user's call, not a run's" check (it can't delete tickets, change caps, models or browsers,
  set follow-ups, or act in huddles). On tickets it has a working board run's rights (`Rights::agent`): it may
  create, change, move, start, stop and chat with any ticket, with a run's refusals: moving a working ticket to done
  is 409 `<id> is working right now: stop it first ...`, and one with unsaved changes in its copy of the folder is 409
  `... only the user can close it (on the board)`; `main: true` on create is 403 and its tickets aren't main tickets.
  `partOf` on create is limited like a run's (with no feature of its own): an open feature's top ticket or group, else
  the ticket goes to the top level and the answer's `note` says so.
  Every change leaves a note on the ticket ending `by the remote agent "<name>" (its key, through the board's web
  address).`: `Created ...`, `Moved it to <status>, changed <field> ...`, `Run stopped ...`, `Message sent ...`.
  A run it starts (create in ready, a move to ready or in progress, a chat) has `startedBy: {remoteAgent: <name>}`.
  A ticket made this way also has `remoteAgent: <name>`, and changing a title or description sets
  `remoteAgentEdit: <name>`; with either, the run's first prompt (and a fresh session's, a fresh chat's, a tool ticket's, a Planning
  chat's) says near the top that the ticket's text came from that remote agent, not the user, and is outside input. A Planning chat the board starts on a ticket an agent made doesn't say the user moved it there.
  A comment starts `From the remote agent "<name>": `, and a chat message reaches the
  ticket's Claude as `Message from the remote agent "<name>" (not the user): <text>`, shows the agent's name as its
  sender, and never counts as the user's reply. `list_jobs` shows an agent a command job's name, time, state and exit
  code, but `(hidden from remote agents)` for its command and no output.
- Each tool call is appended to the agent's log and counted (`lastUsedAt`, `actions`), off the request path.

## Browsers and devices

Board browsers (board-browsers.ts) and named Chromes (chromes.ts) share one view, here called `BrowsersView`: the
Chromes view (`browsers.json` as saved: `{browsers, listedAt, connected}`), plus `boardBrowsers` (`BoardBrowserView[]`:
the saved entry plus `state`, `signIn` "Signed in"/"Needs sign-in"/"Not checked", `signInSite`, `checkedAt`, `inUse`
(runs holding it), `holders` (who holds it: `[{kind: "task"|"huddle"|"chat", slug, id, title, board}]`, `id` a huddle's host
ticket, `title` null when the ticket is gone, `board` the board's name or its slug), `windowPending`, `error` (last start or close problem, plain words, or null), `folder`
(`<data>/browsers/<id>`)), `chrome: {installed, message}` (whether Google Chrome is found: `CKANBAN_CHROME_BIN`, then
the usual app paths), `ownChrome` (the user allows picking their own Chrome: Claude in Chrome, Claude only; off by
default), and `boards: [{slug, name, chrome, browsers, allowed, missing}]` (`browsers` is the board's own picks or null;
`allowed` is what the board may use now, see "A board's browser list" below; `missing` the ids of board browsers its
list names that were removed since).
Each board browser also has `note` (what it is for: "" or text of at most 120 characters), `sharing` (`"shared"`:
several tasks at once, each in its own tab; `"single"`: one task at a time, the others wait) and `default` (exactly one
browser is `true` whenever the list isn't empty: "Any board browser" starts there), and `turn` (a `single` browser's
place in the device queue, whose device is named as the browser's id: `{usedBy: {slug, id, since, title, board} | null,
waiting: <tasks in line>}`; `null` for a `shared` browser), and `signedInByHand` (sites the user signed in to by hand in
its window, newest first: `[{site, at, loggedOut}]`, from `handSignIns` in the file, which the view doesn't show as is;
`loggedOut` when the sign-in check now reads that site, or the site of its login page such as `accounts.google.com`
for `google.com`, as `"out"`; `[]` when none), and `plainWindow` (`{since, waiting}` while the window without AI is open,
else `null`; `state` is then `"visible"`; `waiting` is the tasks holding the browser, which wait for that window to
close: `holders`' entries with `title` and `board`). The sign-in check records one when, while the window is open (not a
task's hidden Chrome), a tab that showed a site's login page later shows that site signed in (a login page on
`accounts.google.com` counts for `google.com` and its subdomains); that site's `"out"` entries in `sites` then read
`"in"`. Site names and times only, never cookies. How these are first set is in
data-files.md (`board-browsers.json`, one-time setup); a new install starts with one empty `Everyday` browser.
`:id` and `:deviceId` are percent-decoded.
- Add: the id is a slug of the name (`work-whatsapp`, then `-2`, `-3` on a clash); the name is trimmed, inner spaces
  squashed, at most 40 characters; empty 400, a name equal to another one ignoring case 409. Makes `browsers/<id>/`
  (mode 0700) and saves `board-browsers.json`; it never starts Chrome. `board-browsers.json` doesn't exist until the
  first change.
- PATCH `startUrl`: a web address with or without `https://` (saved as the full URL), `null` or `""` clears it, any
  other scheme 400; `keepRunning` not boolean 400; unknown id 404. `note`: text (trimmed, spaces squashed, cut at 120
  characters), `null` or `""` clears it, anything else 400. `sharing`: `"shared"` or `"single"`, else 400.
  `default: true` makes this browser the default and takes it off the old one in the same save; `default: false` 400
  (make another browser the default instead). Every field is checked before any is saved: one bad field changes
  nothing.
- POST (add) also takes `note?` and `sharing?` (checked as in PATCH; no `sharing`: `single` when the name says
  WhatsApp, else `shared`). The first browser of an empty list becomes the default.
- PATCH `/api/board-browsers` (no id): `{ownChrome: boolean}` switches the own-Chrome opt-in; no `ownChrome` or not a
  boolean 400. Switching it off leaves saved Chrome picks as they are.
- DELETE of the default browser hands the default to the first `shared` browser left (else the first left). DELETE of
  the only board browser is 409 ("Any board browser" always needs one to start in).
- Starting Chrome (open, sign-in, ensure, a run's start): a Chrome that exits before it reports its port gives 502,
  too slow 504; the message also shows as the browser's `error`. open and sign-in start, on `--user-data-dir=<folder>` and the
  given URL, the normal window (`--remote-debugging-port=0`, no `--headless`) or the window without AI (below), as
  routed below; ensure and a run's start start it hidden (`--headless=new`).
- Which board browsers a run gets, from its picks (its own, the nearest ticket above, else the board's), first held to
  its board's list (see "A board's browser list" below; so `any` and nothing picked become the list, and a board
  browser this paragraph would add is dropped when the list doesn't have it): nothing
  picked or `any`: every board browser, the default first (it starts there and may switch when another browser's note
  fits better); `board` picks ("Only these"): just those; `chrome`/`ask` ("My own Chrome"): Claude in Chrome for a
  Claude run while `ownChrome` is on (no board browser for that pick); for Codex, Gemini and Grok, or with the opt-in
  off, the default board browser in its place. Board picks listed next to them still apply, and then the default
  board browser joins them in front for every AI (an older saved choice, e.g. a board's WhatsApp browsers plus the
  user's Chromes), so Claude and other AIs get the same board browsers. Only a Claude run that
  keeps its own Chrome (or "Any board browser" with no browser that can start: none yet, or no Google Chrome) has
  Claude in Chrome; such a run on board browsers only isn't tied to Chrome's Claude account.
- A run (or huddle helper) gets each of its board browsers' tool servers with a secret
  (`browser-mcp --claim`, plus `--single` for a `single` browser) but holds nothing at its start. Its first browser call holds it (`claim`, which starts
  Chrome hidden if needed); it lets go when the run ends or after 5 minutes with no browser call (its next call holds
  it again). A claim whose Chrome can't start doesn't hold it. While held: close and DELETE 409, open and sign-in wait
  (`windowPending`) and open once the last holder lets go, ensure tries to start it; once let go, ensure 409.
- A `single` browser is claimed only while the run's ticket holds the device of the same name (`take_devices`; a huddle
  helper, which can't take_devices, uses its host ticket's turn and takes it for the host when it is free and nobody
  waits, never queuing; that take ends with the helper's run): otherwise claim is 409 with what to do. After a start,
  runs read their browsers only once the one-time setup has run (at most 60 s wait). Letting go of that device
  (`release_devices`, or the user's Free it) ends the run's hold on the browser at once; a run's end frees both
  (`release_all`).
- Sign-in pause (`browsers/sign_in_pause.rs`): a run's `browser_ask_sign_in` sends `sign-in-pause` with its secret.
  The first call starts the run's pause (the ticket's `signInPause`, a `ticket.updated`); every call waits until the
  user is done, the pause runs out or `waitMs` passes (default and most 240000), keeps the run's hold on the browser
  (a paused run never lets go for being idle) and answers `{state, site, siteName, browser, waitedMs, url}` with state
  `waiting`, `done` or `expired`; after a done answer the next call starts a new pause (two calls waiting at
  once both hear done). The 30 minutes are the run's: once expired, every later call answers `expired` and a call
  after the run was told stops the run. `url` is kept without its query or fragment. A paused run doesn't keep the browser's
  window shut: open (and `sign-in-pause/open`) opens it at once when only paused runs hold it (a hidden Chrome is
  closed and started with the window; the run's tab is opened again when it carries on). After 2 minutes the user is
  told once (an urgent notice on every channel that is on, linking to the ticket); after 30
  minutes the pause runs out and the run is told to stop as blocked; a run still holding it 3 minutes later is stopped
  by the board with a note. The run's end clears its pause. Only the site's name is logged, never the address.
- Open window routing (open and sign-in take `{url?, plain?}`; `plain` not a boolean or null: 400): `plain: true`, or
  a `url` on a site in `REFUSES_AI` (`browsers/sign_in_switch.rs`, today `google.com`, `openai.com` and `chatgpt.com`
  with their subdomains, matched by sign-in family), opens the window without AI (below); anything else the normal window: the browser's Chrome with a
  window and its port, so runs keep using it (a hidden Chrome is closed cleanly and started with a window; a window
  already open is shown). `sign-in-pause/open` routes its sign-in page the same way. While a run that isn't paused
  holds the browser, open waits (`windowPending`) and opens the window asked for (without AI and its page kept, or the
  normal one) once the last holder lets go; for the window without AI this holds for a normal window runs joined too.
- Google sign-in switch (`browsers/sign_in_switch.rs`), while a normal window is open: the board keeps one connection
  to its Chrome, catches main-frame document requests to Google's sign-in pages on `accounts.google.com`
  (`/ServiceLogin*`, `/signin`, `/v3/signin/*`, `/signin/v2/*`, `/AddSession`, `/AccountChooser`, `/InteractiveLogin`;
  never other Google sites, OAuth pages or frames) in tabs and popups that aren't a run's (a tab a run's tools reported
  through `tab`, or one opened from it, is let through unchanged), and answers with its own page. No run holding the
  browser: a "Reopening" page, and the window reopens without AI at that address at once. Runs holding it: a page that
  names them (titles) with Continue (reopens without AI; those runs wait for it) and Go back (the previous page). Google's
  refusal page (`/v3/signin/rejected`, which comes without a page load) in such a tab sends it to the same page.
  The reopen is the window without AI below (the board's Chrome quits before the plain one starts).
- The plain window (window without AI, `browsers/plain_window.rs`): Google refuses a sign-in in a Chrome with a debugging port ("This
  browser or app may not be secure"), so open and sign-in routed to it (and the sign-in switch's reopen), when no run holds
  the browser (runs in a sign-in pause don't count; the switch's Continue goes ahead anyway), close the browser's Chrome cleanly and start the same Chrome on the same
  `--user-data-dir` with the same flags (`--use-mock-keychain` included) but no `--remote-debugging-port`, never
  headless, at the given URL (else `startUrl`, else the last site, else Chrome's new tab page). 200 `opened: true`
  once it started (a Chrome that can't start: 502). Asked again while open: 200, nothing new starts. While it is open:
  claim and ensure wait up to 80 s for it to end, then 409 with words for the run (its tools pass them on: wait and
  try again); DELETE 409; close ends it; the upkeep tick leaves it alone. It ends when its Chrome quits, when its
  person-sized windows drop below the count seen in its first seconds after its first window showed (macOS window
  list: the user closed the window), on close, or after 30 minutes; the board then quits that Chrome (SIGTERM), waits
  until it is gone, starts the browser hidden as usual, and reads only the cookie names for `accounts.google.com`
  (`Network.getCookies`): `SID` or `__Secure-1PSID` records `google.com` in `signedInByHand` and turns Google sites'
  `"out"` in `sites` (and a Google `check`) to `"in"`. A window with the port that is already open (picked up after
  a restart) is shown as before.
- close on a browser that isn't running: 200 `closed: true`. screen and input: 404 unknown, 409 when it isn't
  running or doesn't need sign-in; input checks its shape first (400 for a tap outside 0..1, an unknown key or type).
- DELETE moves its folder out of `browsers/` at once and deletes it in the background.
- Copying logins (login_copy.rs): profiles come from `$HOME/Library/Application Support/Google/Chrome/Local State`
  (`profile.info_cache`, in `profiles_order`); a profile's sites from a copy of its `Network/Cookies` (or `Cookies`)
  made in a private temp folder and read there with `sqlite3`. The user's Chrome folder is never written. `sites`
  groups cookie hosts by site (`accounts.x.co.uk` is `x.co.uk`), most cookies first, with `cookies` a count and
  `google` true when any of the site's cookie hosts is Google's (a label starting with google or youtube, youtu.be,
  gmail, gstatic, ytimg, ggpht, doubleclick, the .google ending...; every label is checked, per host). No cookie value is ever in an answer, an error, daemon.log or a file.
- copy-logins asks the Mac keychain for "Chrome Safe Storage" (the Mac asks the user; Deny is 403 "Nothing was
  copied..."), decrypts only the ticked non-Google sites' cookies (expired and partitioned ones left out, session ones
  kept 30 days), starts the browser hidden if it isn't running and sets them with CDP `Storage.setCookies`. Sites
  that share one login copy together (`COPY_FAMILIES` in `browsers/login_copy.rs`, today `openai.com` with
  `chatgpt.com`): ticking either copies both, and a ticked site whose partner came over isn't named in `handSignIn`.
  Google sites are never copied, whatever is ticked: they come back in `google` and `handSignIn`, and a request with only
  Google sites never asks the keychain or starts Chrome. `copied` lists the sites with at least one cookie set,
  `cookies` how many, `handSignIn` every ticked site still needing a hand sign-in (Google, nothing to copy, or not
  readable), `message` plain words for the user. Copied sites are recorded in `browsers/<id>/ckanban-copied-logins.json`
  (`{sites: {<site>: {from: <profile name>, profile: <its folder>, at}}}`; older records have no `profile`), which
  copied-logins lists. With `CKANBAN_NO_KEYCHAIN=1` (tests)
  the keychain is never asked: `CKANBAN_TEST_CHROME_SAFE_STORAGE` is the password, and without it the answer is the
  Deny one.
- Signed-out sites (login_health.rs), read only when copied-logins is asked (a browser's page opens), on the blocking
  pool. `sites[].profile` is the Chrome profile folder to copy again from (the recorded one, else the one profile
  with that name; null when it is gone or the name is ambiguous). `health` has an entry for each copied site and each
  site signed in to by hand: `state` `"in"`, `"endsSoon"` (its login ends within 7 days), `"out"` or `"unknown"`;
  `endsAt` ISO or null; `reason` `"task"` (a task stopped at its sign-in page) or `"ranOut"` (no login cookie left
  unexpired) when out; `markedAt` when a task marked it. End dates come from a copy of the board browser's own
  `Default/Network/Cookies` (host names, cookie names and end dates only, never a value; cookie names stay on the
  server): cookies whose names look like a login (sess, sid, auth, token, login, user...) decide, else all of the
  site's; one that ends with the browser means signed in with no date; a copied site with no cookie left is out. A
  copy less than 2 minutes old, a site read inside the page (WhatsApp) or a browser with no cookie file yet is
  `"unknown"`. Marks live in `browsers/<id>/ckanban-signed-out.json` (`{sites: {<registrable site>: {site, at}}}`): a
  task's sign-in pause marks its site (`accounts.google.com` marks `google.com`), a copy that sets the site's cookies
  or a hand sign-in in the browser's window clears it.

Browser picks (a board's, ticket's or schedule's `browsers`, `BrowserPick[]`): `{kind, id?, note?}` with kind
`"any"` (any board browser, starting in the default one; no id), `"board"` (`id` a board browser: a list of them is
"Only these"), `"chrome"` (`id` a named Chrome's deviceId) or `"ask"` (ask which Chrome); `chrome` and `ask` are "My own
Chrome". Picking nothing (`null`) means the same as `any`; a ticket's `[{kind: "any"}]` overrides a board's list. Saving
a list: an unknown kind 400; `any` together with a `board` pick 400; a `chrome` or `ask` pick (or the old `chrome`
field) while `ownChrome` is off 400. Picks already saved are always read as they are, whatever `ownChrome` says.

A board's browser list is a hard limit (`allowed_browsers`, one function every path calls). A board with a list may use
exactly what it lists (board browsers removed since are left out, never replaced); a board with no list (or only an
old `any`) may use the default board browser alone, never the user's own Chromes. A board's old single `chrome` field
(a deviceId or `ask`, from before lists) counts as its list when it has no `browsers`. Only the user sets a board's or
a ticket's list, by `browsers` or by `chrome` (both 403 for a run, a huddle helper or a program that isn't the user).
- Saving a ticket's or schedule's picks (web API, MCP `create_schedule`/`update_schedule`, `chrome` too) refuses any
  pick outside its board's list with 400 and the same words on every path: `"<browser>" isn't on the <board> board's
  browser list (it can use: <names, or "no browsers">). Change the list in the Browsers window, under Browsers each board uses.`
  A `chrome` pick needs that Chrome on the list; `ask` needs `ask` on it; `any` means the board's list.
- A run's picks (its own, a ticket above it, else the board's) are held to the list at start: outside picks are
  dropped and `any` or nothing picked is the list. When none remain the run gets no browser, no Claude in Chrome and a
  "# Which browsers" note with that refusal, and the ticket's `notice` is `This run has no browser: <refusal>` (cleared
  by a later run that has a browser). A run left with nothing it can use for another reason (another AI on a list of
  only the user's Chromes, a list of removed browsers) gets the same note naming what the list allows, and the same `notice`.
  The Chrome a Claude run may use is named in its prompt; Claude in Chrome itself can reach any connected Chrome. A run's
  "Shared devices" list leaves out board browsers off its list. A board's quick chats and `ask_ticket` forks get Claude
  in Chrome only when its list has one of the user's Chromes or `ask`.
- Each quick chat reply on any AI uses the board's current browser picks, including on resume. Its browser tools
  take a single browser only if free with nobody waiting. The turn and grant end with that reply, including stops
  and errors. Personal Chrome requires Claude and the user's opt-in. With only personal Chrome listed
  and the switch off, even Claude has no browser. No default browser is substituted.
  Deleting a chat stops its reply and removes its browser screenshots from `chats/<id>/outputs/`.
  Chats have no ticket sign-in banner or page history. Ask the user in chat if sign-in is needed.
- `grant` leaves out, and claim, ensure and `take_devices` refuse (403, same words; take checks each name as the device
  queue reads it: a list or `"a,b"`, trimmed, any case), a board browser off the list of
  the run's board, also when the user changed the list mid-run.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/board-browsers` | | 200 `BrowsersView` | |
| POST | `/api/board-browsers/:id/ensure` | `{token}`: the run's secret from its `browser-mcp --claim` | 200 `{ok: true, port}` | 404 unknown browser, 409 no run is using it, 403 no live run has that secret for this browser or the browser is off its board's list |
| POST | `/api/board-browsers/:id/claim` | `{token}`: the run's secret from its `browser-mcp --claim` | 200 `{ok: true, port, single}` (`single`: one task at a time now) | 403 no live run has that secret, its run didn't pick this browser, or the browser is off its board's list, 404 unknown browser, 409 a `single` browser whose device the run's ticket doesn't hold, `BrowserError` when Chrome can't start |
| POST | `/api/board-browsers/:id/tab` | `{token, target}`: the run's secret and the id of the tab its tools work in now (sent by `browser-mcp` when it selects a tab: on a shared browser only a tab it opened) | 200 `{ok: true}`; kept in memory until the run ends | 400 not a tab id, 403 no live run has that secret or its run didn't pick this browser |
| POST | `/api/board-browsers/:id/sign-in-pause` | `{token, site?, url?, waitMs?}`: the run's secret from its `browser-mcp --claim`; `url` an http(s) sign-in page | 200 `{state: "waiting" \| "done" \| "expired", site, siteName, browser, waitedMs, url}` | 403 no live run has that secret or its run didn't pick this browser, 404 unknown browser |
| POST | `/api/board-browsers/:id/sign-in-pause/open` | `{slug, ticket}`; user only | 200 `{ok: true, opened, message}` (`openWindow()` at the pause's page) | 400 bad slug or ticket, 403, 404 no pause of that ticket on this browser, `BrowserError` |
| POST | `/api/board-browsers/:id/sign-in-pause/done` | `{slug, ticket}`; user only | 200 `{ok: true}`: the run's waiting call answers `done` | 400, 403, 404 no pause of that ticket on this browser (`error`: "This task isn't waiting for a sign-in any more."); the end settles the ticket's sign-in alert |
| POST | `/api/board-browsers` | `{name, note?, sharing?}`; user only | 200 `BrowsersView` plus `added` (new id) | 403, `BrowserError` status |
| PATCH | `/api/board-browsers` | `{ownChrome: boolean}`; user only | 200 `BrowsersView` | 403, 400 |
| PATCH | `/api/board-browsers/:id` | `{name?, keepRunning?, startUrl?, note?, sharing?, default?}`; user only | 200 `BrowsersView` | 403, `BrowserError` |
| DELETE | `/api/board-browsers/:id` | user only | 200 `BrowsersView` | 403, 409 the only browser, `BrowserError` |
| POST | `/api/board-browsers/:id/open` | `{url?}`; user only | 200 `BrowsersView` plus `openWindow()` result | 403, `BrowserError` |
| POST | `/api/board-browsers/:id/sign-in` | same as open | same | same |
| POST | `/api/board-browsers/:id/screen` | user only | 200 `image/jpeg` of the login tab, `cache-control: no-store`, header `x-page-site` | 403, `BrowserError` |
| POST | `/api/board-browsers/:id/input` | tap or typing object passed to `BoardBrowsers.input`; user only | 200 `{ok: true}` | 403, `BrowserError` |
| POST | `/api/board-browsers/:id/close` | user only | 200 `BrowsersView` plus `closed` and `message` | 403, 409 a run uses it, `BrowserError` |
| POST | `/api/board-browsers/:id/copy-logins` | `{profile, sites}`: a Chrome profile folder from `/api/chrome-profiles` and site names; user only | 200 `{ok: true, copied, cookies, handSignIn, google, message}` | 400 bad body, 403 user only or the Mac's keychain refused, 404 unknown browser or profile, 408 keychain question unanswered, 409 a copy into it is going on, `BrowserError` when Chrome can't start |
| DELETE | `/api/board-browsers/:id/sites/:site` | user only | 200 `BrowsersView`: the site is off `sites` (a login page its window only showed), its `check` is worked out again from the sites left (none left: `check` null, "Not checked"), and `lastSite` is cleared when it was that site; copied and hand sign-ins stay | 403, 404 unknown browser or a site it doesn't list |
| GET | `/api/board-browsers/:id/copied-logins` | user only (read) | 200 `{sites: [{site, from, at, profile}], health: {<site>: {state, endsAt, reason, markedAt}}}` | 403, 404 unknown browser |
| GET | `/api/chrome-profiles` | user only (read) | 200 `{profiles: [{folder, name}]}` | 403 |
| GET | `/api/chrome-profiles/:folder/sites` | user only (read) | 200 `{profile: {folder, name}, sites: [{site, cookies, google}]}` | 400 bad folder, 403, 404 unknown profile |
| GET | `/api/browsers` | | 200 `BrowsersView` | |
| PATCH | `/api/browsers/:deviceId` | `{name: string}` | 200 `BrowsersView` | 403 run/huddle header, 400 name not text, `ChromeError` |
| DELETE | `/api/browsers/:deviceId` | | 200 `BrowsersView` | 403 run/huddle header, `ChromeError` |
| GET | `/api/devices` | | 200 `DeviceView[]` (devices.ts), `using` and `waiting` entries with `title` and `board` | |
| POST | `/api/devices` | `{name, description?, capacity?}` (upsert) | 200 device list | 403 run/huddle header, `DeviceError` |
| DELETE | `/api/devices/:name` | | 200 device list | 403, `DeviceError` |
| POST | `/api/devices/:name/free` | `{profile, id}` | 200 device list | 403, `DeviceError` |

For a quick chat the browser holder uses the chat id and a null title. In device lists, turn owners and
waiting answers the same chat has `kind: "chat"`, `title: "a quick chat"` and `id: "chat:<id>"`.
Pass that prefixed id unchanged when freeing it. Freeing ends the turn and that browser hold.
The reply can take it again only when it is free and nobody is waiting.

Devices (devices.ts): names are 1 to 48 lowercase letters, digits, `.`, `_` and `-`, starting with a letter or digit
(input is trimmed and lowercased; anything else 400); `capacity` is clamped to 1..50, `description` trimmed and cut at 300 characters. An upsert by the user
drops `addedByClaude`. DELETE: 404 unknown, 409 while a ticket holds it or waits for it. free: 404 when that ticket
doesn't hold it. Holds and the waiting line live in memory only; `devices.json` keeps the list and `lastUsedAt` (the
time of the last grant). A ticket's run takes and lets go with `POST .../tickets/:id/devices` (Ticket cards):
- take `{names, waitMs?}`: `names` an array or a comma-separated string. Answers `{ok: true, names}` once the ticket
  holds every one (all or nothing; asking again for what it holds is ok). Otherwise it waits up to `waitMs` (clamped
  0..240000, default 240000) and answers `{ok: false, names, place, usedBy: [{slug, id, since, title}]}`; the ticket
  keeps its place, and a waiting call returns as soon as the devices are granted. A ticket that holds something and
  asks for more: 409. A name not on the list is added (capacity 1, `addedByClaude: true`).
- release `{names?}`: lets go of those (all when missing or empty) and drops the ticket's waiting request; answers
  `{released: [names it let go of]}`. Freed devices go to the next in line at once.
- When a ticket's run ends, the board lets go of everything it holds or waits for.
- `x-ckanban-run` must be exactly `<slug>/<id>` of this ticket and no huddle header, else 403; `action` other than
  take or release 400.

## Notifications, messages, helper, push

All `/api/notify`, `/api/messages`, `/api/helper` and `/api/push` routes answer 403 to `x-ckanban-run`. Adding or
removing a phone push device is the user's own (their browser on this Mac, or the phone through phone access), like
changing the notification settings: a program that added its own address would get every message.

The channels are this Mac's banner, phone push and the webhook (`mac`, `push`, `webhook`). ckanban no longer has
Telegram: `Notifier.state()` has no `telegram` part, a `telegram` part sent to `POST /api/notify` (an older page) is
ignored, and an old `telegram` part in `notify.json` is kept in the file as it was and never used (see
`data-files.md`). The Telegram routes (`/api/notify/telegram/pair`, `/api/notify/telegram/unpair`,
`/api/telegram/front-desk/file`) are gone: 404.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/notify` | | 200 `Notifier.state()` plus `local` | |
| POST | `/api/notify` | settings patch (`Notifier.update`); user only | 200 new state plus `local` | 403 user only, 400 invalid |
| POST | `/api/notify/test` | `{profile?}` | 200 `Notifier.test()` result plus `state`; the test is saved in `messages.json` with level `"test"` | |
| GET | `/api/messages` | query `tab` (`needs`\|`all`\|`summaries`\|`quiet`, default all), `limit` (1..100, default 30), `beforeAt`+`beforeId` or `afterAt`+`afterId` | 200 `{rows, hasMore, needs, unread}`; `needs` is a number; `unread` is the open-alert count (in every `/api/messages` answer); rows are `{id, at, level, oneLine, readAt, needsYou?, held?, practice?}` (no ticket id) | |
| GET | `/api/messages/alerts` | query `count=1`: only the number | 200 `{open, waiting: [card], handled: [row]}`, see below; with `count=1` 200 `{open}` (no rows, no board names: the bell's first number) | |
| POST | `/api/messages/read-all` | body ignored | 200 `{marked, unread}` | |
| GET | `/api/messages/:id` | | 200 message with its states, and `by`: the teammate that told you (see "Jobs") | 404 |
| GET | `/api/messages/:id/near` | query `tab`, `keep` | 200 `nearOf()` result (newer and older message); the page no longer uses it, kept for old pages | 404 |
| POST | `/api/messages/:id/read` | body ignored | 200 `{message, unread}` | 404 |
| POST | `/api/messages/:id/got-it` | `{key?}`; user only | 200 helper result plus `message`, `unread`; clears the alert with the helper on or off | 404, 403, `HelperError` status, else 400 |
| POST | `/api/messages/:id/not-urgent` | same | same | same |
| GET | `/api/helper` | | 200 `HelperRunner.status()` (the daemon always has a helper, switched on or off); `by` (`{name, label, face}`, the teammate that watches, or null) and `ai` (what it runs on, or null); `jobOff`: why nobody can do the alerts job now, else null (see "Jobs") | 503 helper not running (only without one) |
| POST | `/api/helper/settings` | settings patch; user only | 200 status | 403, 503, 400 |
| GET | `/api/helper/feedback` | | 200 `{lines}` | 503 |
| POST | `/api/helper/feedback` | `{text}`; user only | 200 `{line, lines}` | 403, 503, 400 |
| DELETE | `/api/helper/feedback/:lineId` | user only | 200 `{lines}` | 403, 503, 404 |
| POST | `/api/helper/should-have-pinged` | `{profile, ticketId}`; user only | 200 helper result plus `lines` | 400 missing fields, 403, 503 |
| POST | `/api/helper/practice` | user only | 200 practice result | 403, 503, 409 `Turn on Watch my alerts first` while it is off, helper error status |
| POST | `/api/helper/notice-seen` | user only | 200 status | 403, 503 |
| GET | `/api/push` | | 200 `{publicKey, devices, dropped}` | |
| POST | `/api/push/subscribe` | `{subscription, label?, replaces?}` | 200 `{id, label, createdAt}` | 400 invalid, 403 not the user |
| POST | `/api/push/remove` | `{id}` or `{endpoint}` | 200 `{removed, devices}` | 400 neither, 403 not the user |
| POST | `/api/push/visible` | `{endpoint, visible}` | 200 `{ok: true}` | 400 no endpoint |
| POST | `/api/push/test` | `{id, profile?}` | 200 `Notifier.testDevice()` result | 400 no id |

Alerts (`GET /api/messages/alerts`, `rust/board/crates/helper/src/helper/alerts.rs`): an alert is a non-held `urgent` message or a
practice alert; reminders fold into their alert (by wait record, else by item `key`) and an urgent message sent again
for the same wait records joins it. Summaries, digests, held rows, pause notes, fallbacks, direct messages and tests
are never alerts. An alert is open (in `waiting`, counted in `open`) while no Stop reminders or Not urgent was tapped on any of
its messages and one of its tickets still waits: the ticket exists, its wait record is open and it wasn't opened after
the newest urgent message. A practice alert is open until its tap, a newer practice alert or a day after it was sent.
An urgent alert about no ticket (no items, like "Browser logged out") is open until its tap or a day after its newest
message; another one with exactly the same `oneLine` while it is open joins its card as a reminder. A ticket's own
`notify` with `urgent: true` while the helper is off opens a wait record too (kind `message`, told `direct`, its key on
the message item), so it waits like any alert about one ticket: until the ticket is opened, a tap, or the ticket is
deleted (`removed`). A sign-in alert (a task waited 2 minutes in a sign-in pause) is one too: wait record
`<board>/<ticket>|signin:<browserId>`, one per browser, so two pauses on one ticket (its run and a huddle helper) are
two alerts (kind `message`, told `direct`), message item `{key, board, boardName, ticketId, title}` and a top-level
`signIn: {browserId, browserName, site}` on the message (and on its card). It is sent only while the pause still waits.
When that browser's pause ends (Done, carry on; the 30-minute stop; its run ends) it settles as `stopped` (record
closed `cleared`: "No longer waiting" on Alerts and Details), or `opened` when the ticket is opened. Alerts
from before per-browser keys (`<board>/<ticket>|signin`) settle once the ticket waits on no sign-in. Older sign-in
alerts still have `items: []` and no `signIn`, and stay alerts about no ticket.
- card, newest first: `{id (newest message), firstId, key (null unless one ticket), at (first message), lastAt,
  oneLine (newest urgent message, not clipped), board, boardName, ticketId, title (null unless one ticket), reminders,
  tickets (0 for practice and for an alert about no ticket, whose key, board, boardName, ticketId and title are null),
  practice?: true, signIn?: {browserId, browserName, site}}`.
- handled row (stopped waiting in the last 7 days, newest first, at most 50): `{id, key, oneLine, board, boardName,
  ticketId, title, how, at, practice?}`. `how`: `got-it`, `not-urgent`, `opened` (ticket opened or its message wait
  closed by opening), `stopped` (answered, moved, done, cleared, or its wait record gone), `expired` (a practice
  alert or an alert about no ticket that ended by time, or a practice alert ended by a newer one), `removed` (ticket deleted or gone); `at` when it stopped (the earlier of the tap and the last ticket to stop).
- Summary and digest taps (phone push, ntfy Click) open `#/<board>` when all their tickets are on
  one board, else `#/`; urgent alerts and reminders open their ticket, other messages their page.

## Avatars

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/avatars` | | 200 the saved avatar set: name -> `{animal?, tile?, name?}` | |
| PUT | `/api/avatars/:name` | `{animal?, tile?}` | 200 the new set | 403 run/huddle header, 400 invalid JSON, 400 bad name, 400 `nothing to save: pick a known animal or tile`, 400 over 500 avatars |
| DELETE | `/api/avatars/:name` | | 200 the new set | 403, 400 bad name |
| PUT | `/api/avatars/claude/name`, `/api/avatars/codex/name`, `/api/avatars/gemini/name`, `/api/avatars/grok/name` | `{name: string \| null}` ("" or the AI's own name, "Claude", "Codex", "Gemini" or "Grok", resets) | 200 the new set | 400 body not `{name}`, 403 (not the user, for a changed name), 400 over 500 avatars |

Each bot (`claude`, `you` or a teammate in handle form: lowercase letters, digits and dashes, at most 64 characters) has one look: `animal` is one of `penguin, lion, tiger, fox, panda, owl, cat, bear, rabbit, koala, frog, dog` and `tile` one of `black, white, cream, sky, navy, teal, forest, mint, sand, coral, violet` (both lists in the picker's order). Values must match exactly: lowercase, no trimming, strings only. A PUT replaces that bot's look with the valid fields it sends and drops everything else (unknown fields, the old cartoon fields `face, color, hair, hairColor, hat, accessory, eyes, detail, background`, unknown animals or tiles); it answers 400 when nothing valid is left. Both fields are optional: a missing one means that bot's default, which the browser fills in. `name` is only kept on `claude`, `codex`, `gemini` and `grok` and only set through `/api/avatars/<claude|codex|gemini|grok>/name`; a PUT or DELETE of that bot keeps it. Reads clean the file the same way, so an old cartoon entry reads as nothing (and Claude's as only its name) until the next save writes the clean set. Rule: `rust/board/crates/data/src/tickets/files.rs`; schema `schemas/avatars.schema.json`.

## Floating chats

Who floats as a chat in the corner of a board: the AIs on this Mac, each as its own teammate (one Claude for every
Claude account), then the board's other teammates. The user's choice is app wide (every board, browser and phone), from
`rust/src/floating_ais.rs` and `ckanban_core::floating_ais`. Nothing is probed on a request: installed and signed in
come from `/api/providers`' kept probe (only a request before the board's first probe waits for it), each Claude
account's sign-in from the board's background check, who can work from the board's kept answer, the accounts and the
teammates from small files.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/floating-ais` | query `profile?`: the board whose teammates are listed too (missing or unknown: the AIs alone) | 200 `{ais: FloatingAi[]}` | 403 run, huddle or remote agent header |
| PUT | `/api/floating-ais` | query `profile?` as GET; `{off?: string[], on?: string[], order?: string[]}`; user only (`userOnly`: the user's own browser on this Mac or their phone) | 200 `{ais}` as GET; event `floating-ais.updated` (no list: each page asks for its own board's) | 403 run, huddle or remote agent header, or not the user; 400 invalid JSON, a body that isn't an object, a list that isn't a list of ids, over 200 ids; 415 not JSON |

`FloatingAi`: `{id, kind, teammate, name, does, account, letter, installed, signedIn, canWork, restsTill, why, floating}`.
- `id`: `claude`, `codex`, `gemini`, `grok`, or `teammate:<handle>`. `kind`: the AI it runs on.
- `teammate`: its handle, `name` its plain name, `does` its line. An AI the board has no teammate for yet has
  `teammate` and `does` null and the AI's name.
- `account`, `letter`: the one Claude account it is pinned to and that account's letter; null when it may use any.
- `installed`: that AI is on this Mac (an AI that isn't is left out; a teammate on it is listed). `signedIn`: true,
  false or null (not known yet); on Claude true when any account it may use is.
- `canWork`, `restsTill`, `why`: as in the teammates list: whether it can answer now, else when its usage is back (ISO,
  null when not known) and one plain line.
- `floating`: an AI floats unless the user switched it off (a new one floats with no step); another teammate only when
  the user switched it on.

Order: the saved `order` first, then the rest in the default order (claude, codex, gemini, grok, then teammates by
handle). Claude sits where the first of `claude` and any `claude:<account id>` is.

A PUT changes only the lists it sends (a list left out or null stays). Ids not listed now (another board's teammates, an
AI not on this Mac, ids of a newer version) keep their saved choice and place. Ids repeated in a list count once. The
`claude:<account id>` ids of pages from before one Claude face are taken as that account's old face: a sent `off` switches
Claude off only when it names every account. A teammate renamed since it was saved is found under its new handle.
Example answer:

```json
{"ais": [
  {"id": "claude", "kind": "claude", "teammate": "claude", "name": "Claude", "does": "Works your tickets and answers in their chats.", "account": null, "letter": null, "installed": true, "signedIn": true, "canWork": true, "restsTill": null, "why": null, "floating": true},
  {"id": "teammate:rex", "kind": "claude", "teammate": "rex", "name": "Rex", "does": "Reviews code", "account": "b", "letter": "B", "installed": true, "signedIn": true, "canWork": false, "restsTill": "2026-12-17T17:00:00.000Z", "why": "Claude B is out of usage.", "floating": true},
  {"id": "codex", "kind": "codex", "teammate": null, "name": "Codex", "does": null, "account": null, "letter": null, "installed": true, "signedIn": true, "canWork": true, "restsTill": null, "why": null, "floating": false},
  {"id": "teammate:qa-lead", "kind": "codex", "teammate": "qa-lead", "name": "QA lead", "does": "Tries to break every change", "account": null, "letter": null, "installed": true, "signedIn": true, "canWork": true, "restsTill": null, "why": null, "floating": false}
]}
```

## Looks

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/looks` | | 200 `{folder, guide, looks: [{id, name, description, kit, ok, problem}], more, boardKit, whatsNew: [{kit, text}]}` | |
| POST | `/api/looks` | `{id, name, description?, kit, html}`; user only | 201 `{id, name, kit, replaced: false}` | 403 not the user; 400 bad JSON, an id that isn't a plain name, `html` not text; 409 a look of that id exists, or 50 looks already; 413 over the caps; 422 bad manifest fields, a kit newer than the board's, an empty page |
| DELETE | `/api/looks/:id` | user only | 200 `{id, kept: ".old/<id>-<millis>"}` | 403 not the user; 404 `{error}` no folder of that id (built-in looks have none), or a path that can't be an id; 500 `.old` can't be made or is a link |
| POST | `/api/looks/:id/restore` | user only (the Looks list's Undo) | 200 `{id}` | 403 not the user; 404 no kept copy; 409 a look of that id is there again, or 50 looks already |
| GET | `/api/looks/:id` | | 200 `{id, name, description, kit, html}` | 404 `{error}` unknown id or no looks folder; 422 `{error}` a link, hard link, not a regular file, no `look.json` or `index.html`, bad manifest, not UTF-8; 413 `{error}` `index.html` over 2 MB or `look.json` over 16 KB |

The user's looks: folders in `<data>/looks/<id>/`, each with `look.json` (`{name?, description?, kit}`) and `index.html` (contracts/looks.md is the guide and the look kit's contract). Read only, on both listeners after the gate, except `POST /api/looks`: the page's "Make a copy to change" adds a look (the caller must be the user, as for other user-only routes; it is checked and written exactly as `ckanban look install` does, contracts/cli.md, and never replaces one), and the Looks list's Delete and its Undo (the user only, same guard): `DELETE /api/looks/:id` renames a folder (or a link with a look's name) directly in the looks folder to `.old/<id>-<millis>`, relative to the opened folder and never through a link (a `.old` link is refused), keeping the newest three per look; `POST /api/looks/:id/restore` renames the newest kept copy back. No MCP tool or command deletes a look. `boardKit` is the newest kit in the guide's "What's new for looks" and `whatsNew` its items (`text` one line, `**` and backticks dropped), oldest first; both were added for the update notice. Hidden folders (`.old/`, `.new-…`) are never listed. `id` is the folder name: `a-z`, `0-9`, `-` and `_`, 1 to 48, starting with a letter or digit; any other path under `/api/looks` (dots, slashes, escapes, a file inside a look) and any method but GET (other than the routes above) is 404 `{"error":"not found"}`. Files are opened without following links, relative to the folder already opened; only regular files with one name are read. The list is sorted by id, at most 50 looks (`more`: how many were left out), and says in `problem` why a folder can't be used (`ok: false`); a folder whose name can't be an id is listed with `id: null`. Name and description are one line (control characters and runs of spaces become one space), at most 40 and 140 characters; `kit` is the manifest's whole number (at least 1), never checked against the board's (the page does that). Answers are JSON with `x-content-type-options: nosniff`, `content-security-policy: sandbox; default-src 'none'` and `cache-control: no-store`. At start-up the daemon writes the guide to `<data>/looks/GUIDE.md` when it differs (through a new file and a rename, so a link there is replaced, not followed). Code: `rust/src/looks/`.

## Connections: MCP servers, agents, snippets, passes

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/mcp` | | 200 `McpState` (mcp.ts) | |
| POST | `/api/mcp` | server definition (`McpManager.add`); user only | 201 `McpState` | 403, `McpError` |
| POST | `/api/mcp/refresh` | body ignored; user only | 202 `McpState` | 403 |
| PUT | `/api/mcp/:name` | server definition; user only | 200 `McpState` | 403, `McpError` |
| DELETE | `/api/mcp/:name` | query `board?`; user only | 200 `McpState` | 403, `McpError` |
| POST | `/api/mcp/:name/move` | `{to: "board"\|"all", board}`; user only | 200 `McpState` | 403, 400 bad `to`, `McpError` |
| POST | `/api/mcp/:name/retry-move` | user only | 200 `McpState` | 403, `McpError` |
| POST | `/api/mcp/:name/login` | user only | 202 `McpState` | 403, `McpError` |
| POST | `/api/mcp/:name/login-paste` | `{text}`; user only | 200 `McpState` | 403, `McpError` |
| POST | `/api/mcp/:name/cancel-login` | user only | 200 `McpState` | 403 |
| POST | `/api/mcp/:name/logout` | user only | 200 `McpState` | 403, `McpError` |
| POST | `/api/mcp/:name/recheck` | user only | 200 `McpState` (a claude.ai connector: checked with `claude mcp get`, taken off Claude's needs-sign-in list once connected; one no check names keeps its status) | 403, 502 couldn't check (not a claude.ai connector, or not in the list) |
| GET | `/api/mcp/:name/config` | query `board?`; user only (read) | 200 `McpManager.config()` | 403, `McpError` |
| GET | `/api/agents` | | 200 `AgentRegistry.status()` (agents.ts) | |
| POST | `/api/agents/:id/install` | `:id` in `AGENT_IDS`; user only | 200 status | 403, 404 unknown id, `AgentError` |
| POST | `/api/agents/:id/uninstall` | same; user only | 200 status | same |
| GET | `/api/claude-signin` | | 200 `{status, login}` (`claude_signin.rs`) | |
| POST | `/api/claude-signin/start` | body ignored | 200 `{status, login}` with `login.url` once Claude printed its link (waits up to 20 s) | 403 not the user |
| POST | `/api/claude-signin/paste` | `{id, code}` (`CODE#STATE`) | 200 `{status, login}` after Claude's verdict (up to 45 s) | 400 no id, empty or no `#`; 403 not the user; 409 sign-in `id` replaced or not waiting for a code |
| POST | `/api/claude-signin/cancel` | `{id}` | 200 `{status, login}` (`id` stopped if it is the current one; a newer one is left alone) | 400 no id, 403 not the user |
| GET | `/api/snippets` | query `profile?` | 200 `Snippet[]` (global plus that board's); the first call on a data folder adds the starter snippets (`continue`, `run-the-tests`, `land-it`, `what-is-left`, global) unless one of that name exists, then writes `snippet-starters.json` so deleted starters never come back | |
| POST | `/api/snippets` | snippet fields (`name`, `text`, `scope`, optional `button` boolean: the old "Show as button" flag, still stored when sent; the page no longer sets or uses it) | 201 `Snippet` | `SnippetError` |
| PATCH | `/api/snippets/:id` | snippet fields | 200 `Snippet` | `SnippetError` |
| DELETE | `/api/snippets/:id` | | 204 | `SnippetError` |
| GET | `/api/passes` | | 200 `{passes: (PassView & {usedBy, usedByNames, boardName})[], automations}` | |
| POST | `/api/passes` | pass fields (`Passes.add`), `board?` slug; user only | 201 `PassView` | 403, 400 unknown board, `PassError` |
| GET | `/api/passes/oauth/callback` | query `state`, `code`, or `error`, `error_description`; local only | 200 HTML "Connected" page; 400 HTML when the service refused; `PassError` status as HTML | 403 JSON on the remote listener |
| GET | `/api/passes/:id/tools` | | 200 `Passes.tools()`; who may load it from the service: as `/api/connections/:id/tools` | 409 `code: "not_loaded"`, `PassError`, else 502 (masked message) |
| PATCH | `/api/passes/:id` | `{secret}`; user only | 200 `PassView` | 403, `PassError` |
| DELETE | `/api/passes/:id` | user only | 204 | 403, `PassError` |
| POST | `/api/passes/:id/authorize` | user only | 200 `{url}` | 403, `PassError` |
| GET | `/api/connections` | | 200 `{connections: Connection[], claude: ClaudeOwn[], boards: {slug, name}[], ais: {id, name, installed}[]}` | 500 passes file unreadable |
| POST | `/api/connections` | `{url, name?}` sign-in; `{url, secret, name?}` key for a server; `{fromClaude: "<Claude server name>"}` Share with every AI; `{claudeName}` a program from Claude's settings. Optional `ais`, `automations`, `boards`. User only | 201 `Connection` (`mcp` starts `pending`) | 403; 400 bad url or fields, unknown AI or board; 404 `fromClaude`/`claudeName` not in Claude's list; 409 same address and name already listed (one entry per account), or the same program; 409 `code: "no_registration"` for a host that stays Claude only (Slack) |
| PATCH | `/api/connections/:id` | any of `{name, ais: {claude?, codex?, gemini?, grok?}, automations, boards: "all" \| slug[]}`; user only | 200 `Connection` | 403, 400 unknown AI or board or a wrong type, 404 (a key for scripts is no connection) |
| POST | `/api/connections/:id/sign-in` | user only; also "Sign in again" | 200 `{url}` (open it; `GET /api/passes/oauth/callback` finishes and sets `signedInAt`) | 403, 404, `PassError` (409 `no_registration` also adds the host to `connections-unshareable.json`) |
| POST | `/api/connections/:id/sign-out` | user only | 200 `Connection` (`status: "pending"`, tokens dropped, switches kept) | 403, 404, 400 not a sign-in |
| DELETE | `/api/connections/:id` | query `force=1` to delete one automations use; user only | 204 | 403, 404, 409 `code: "in_use"` naming the automations |
| GET | `/api/connections/:id/tools` | query `claim?` (a run's live claim) | 200 `{name, description?}[]` (as `/api/passes/:id/tools`; kept in memory, fetched again in the background after 10 minutes). Only the user, or a run's live `claim` on the local listener that was offered this connection while it is on for the run's AI and board, gets it from the service (which may renew the sign-in); anyone else (a run's `ckanban` tools, other programs) gets only the list kept from before and never touches the sign-in | 404, 409 `code: "not_loaded"` nothing kept yet for a caller who may not load it ("ask the user to open it in Connections"), `PassError`, else 502 (masked) |
| POST | `/api/connection-call` | `{claim, connection, method: "tools/list"\|"tools/call", params}`; local listener only; for `ckanban connection-mcp`, never the browser | 200 the JSON-RPC `result` as the service sent it (masked) | 403 with the reason (phone or Cloudflare listener, no or released claim, a connection the run wasn't given, removed, off for the run's AI or board), 400 bad method or tool name, 502 the service's error (masked) |

- Connections (`rust/src/outside/signin/connections.rs`, `runs.rs`, `shape.rs`): the passes file seen as one list
  for every AI and the automations. A key for scripts (`kind: "key"` with `envName`, no `url`) never shows here (Keys
  tab, `/api/passes`). Every change route is the user's only (a run can't turn on its own access); each change sends
  `integration.updated`. `GET` reads only the passes file, the automations' small files, the boards' names, and Claude's
  servers and the AIs from what the board keeps in memory (no `claude mcp list`, no probing).
  `Connection` = `{id, name, slug, kind: "mcp"|"key"|"local", url, status: "connected"|"pending"|"needs_reconnect",
  error, readOnly, ais: {claude, codex, gemini, grok}, automations, boards: "all"|slug[], boardNames, signedInAt,
  usedBy, usedByNames, replacesClaude, movedFrom, createdAt, savedAt}`. `url` (here, in `/api/passes` and in
  `ClaudeOwn.target`) has secret-looking query values (`api_key=`, `token=`...) and a password shown as `***`, since runs
  read these lists. `slug` is unique in the file: an old entry without one, or whose stored slug another entry has,
  gets `-2`, `-3`... in file order, stored at its first PATCH. `readOnly`: a sign-in made with read scopes
  only (before the list); Sign in again asks for full access. `replacesClaude`: when on for Claude and `connected`, the claude.ai
  connector with the same address, which Claude runs then leave out (`--disallowedTools` with its prefix). Old entries
  read as every AI off, automations on, `boards` from `board` or "all", `slug` from the name; new ones default to every
  AI, automations and all boards.
  `ClaudeOwn` = `{name, scope, transport, target, status, shareable, why, sharedAs}`: Claude's own servers; `shareable`
  for an online server with a web address and no known blocker, or a program in the user's own Claude settings; `why`
  says why not (Slack: its server only lets in apps a workspace admin approves; a host in
  `connections-unshareable.json`; a project's `.mcp.json`; the board's own `ckanban`); `sharedAs` the connection with
  the same address (or made from it).
- Runs and connections: at a run's start (a ticket's run, a huddle helper, a quick chat)
  the board mints a claim (32 random bytes, in memory only) for the connections on for the run's AI and board that
  are `connected` (a `pending` or `needs_reconnect` one is left out and doesn't hide its claude.ai twin), and adds one tool server each to the run's tool servers: `ckanban-rs connection-mcp --id <id>
  --claim <secret>` (cli.md), named by the connection's `slug` (`<slug>-ckanban` when Claude's own settings use that name, then `-2`, `-3`... on
  a clash among them). A Claude run doesn't get a program made from Claude's own settings (`claudeName`): Claude starts
  it from its settings already. The claim
  ends with the run. `/api/connection-call` trusts only the claim and its own files: it re-reads the connection on every
  call, so a switch turned off mid-run counts from the next call. Sign-ins never reach a run's arguments, environment,
  settings or prompt. Calls reuse one session per connection (closed after 5 idle minutes or a new token); a token the
  service refuses (401; a 403 is that call refused, returned to the caller, and marks nothing) is renewed once and the call tried again, and only a second refusal marks `needs_reconnect`; a
  renewal the sign-in service fails with 5xx/429 is a passing error that marks nothing. A kept session the service
  dropped (404, or a 400 saying the session is unknown or expired) is opened again once.
- Automations (`ckanban call`, `pass_call`): a connection that is off for automations, or for the automation's board,
  is refused (403, "<name> is off for automations on this board. Turn it on in Connections.").
- Server definition (`McpAddInput`): `{name, transport: "stdio"|"http"|"sse", command?, args?, env?: {key, value}[],
  url?, headers?: {name, value}[], board?}`. Without `board` the daemon runs `claude mcp add --scope user ...` (edit:
  `claude mcp remove` then `add`; move to all: `claude mcp add-json --scope user`); with `board` (a slug, 404 when
  unknown) the tool is kept in `profiles/<slug>/board-tools.json` and no `claude` command runs. Errors: 400 bad name,
  transport, command, URL (http/https only) or a value with a line break; 409 name taken (also `ckanban` on a board);
  404 unknown server or board; 400 login/logout for a server without OAuth (stdio); 409 a paste while no sign-in runs.
- `GET /api/mcp/:name/config` returns the saved settings unmasked (env values, headers), for the edit form.
- Claude's sign-in (`/api/claude-signin*`): Claude Code's own sign-in on the Mac. `status` is `{checked, checkedAt,
  loggedIn, authMethod, expiresAt, daysLeft, warning}` from `claude auth status`, run in the background (at start, every
  10 minutes (every minute while Claude can't run because it is signed out), after a sign-in, and soon after a
  `session.updated` whose last message is a sign-in error or a helper's Claude run that ended on one); `warning` is
  `missing` (no `claude` found), `signed-out`, `expiring` (3 days or less) or null. `expiresAt`, `daysLeft` and the two
  expiry warnings are only for a Claude account (`authMethod` "claude.ai" or absent): an API key, token or cloud
  provider has no strip while `loggedIn`. With `missing`, `ckanbanPath` is the daemon's own program (the help sheet's
  fallback for `ckanban install`), otherwise null. The status check keeps the runs' `CLAUDE_CODE_*` settings (only the Claude
  session markers are removed). `login` is `{id, state, url, error, startedAt}` with `state`
  `starting|waiting|checking|done|failed`; `url` only in the start answer. Start, paste and cancel answer for their own
  `id`: a replaced one shows as `failed` with "This sign-in was replaced...". A past `expiresAt` counts as signed out. Start runs `claude auth login --claudeai`
  (`BROWSER` is a no-op, `CLAUDE_CODE_*` variables removed, its own process group) and stops any earlier one; 10 minutes,
  Cancel or a new start stop its whole process group. Start, paste and cancel are user only (`userOnly`): a run's or huddle helper's header, the MCP server and the
  CLI are refused. The code goes to the child's stdin only, never to a log, a file or an answer. Event
  `claude-signin.updated` `{state}` (without `url`).
- Several Claude accounts (`claude_accounts.rs`): `GET /api/claude-signin/accounts` (`?check=1` checks each added
  account's sign-in now) answers `{accounts: [{id, name, email, signedIn, usage}], active, chrome, home, auto}` at once from memory;
  `usage` is each added account's own `/api/usage`-shaped answer (null for A, whose usage stays `/api/usage`), refreshed in the background with
  the same one-a-minute gap, then event `claude-accounts.updated` `{state}`. User only (`userOnly`): `POST
  .../accounts/add` (the next letter, at most 6; `{added, state}`), `.../active {id}` (new runs use it, and it is `home`), `.../auto {on}` (switch by itself; off keeps the account in use as home; 400 without `on`), `.../chrome
  {id}` (the account Chrome is paired with), `.../remove {id}` (off the list only; A can't be removed; 404 unknown
  id). `POST /api/claude-signin/start {account}` signs an added account in, in its own folder (404 unknown).
  Runs: a ticket run that needs Chrome uses the Chrome account, every other run and side call the active one; an
  account other than Chrome's runs without `--chrome`. The ticket gets `claudeAccount` `{id, name, chrome, chromeWhy?}`
  (null with one account). A ticket needs Chrome only when it picked the user's own Chrome itself (`browsers` kind
  chrome, or the old `chrome`): `chromeWhy: "browser"`. Board browsers (`{"kind":"board"}`) work on any account. A
  run's Claude in Chrome call (`mcp__claude-in-chrome__*`) writes `usedChrome: true` and `usedChromeAt` on the ticket
  (only with several accounts), but neither that, a `chrome-...` device in `needs`, a chrome or browser tag nor its
  title and text keep a ticket on Chrome's account; a ticket with `usedChrome` and no Chrome pick switches like any
  other from its next run on, and a hand-off to another AI still says it used Claude in Chrome (`uses.chrome:
  "used"`). A board's default Chrome doesn't count. A whole work run that ended with its result line on Chrome's
  account without a Chrome call writes `ranWithoutChrome` (the time). Limit waits saved before may still carry the old
  reasons (`"used"`, `"needs"`, `"tag"`, `"text"`); such a wait carries on with another account at the next
  limit-watcher pass. A limit wait on Chrome's account copies the reason as `limit.chromeWhy`.
  Continue on B (Run on B when it waits for Chrome's account): `POST /api/profiles/:slug/tickets/:id/limit {action:
  "run-without-chrome"}` (user only: 403 from a run) for a ticket waiting on a Claude account's usage limit
  (`outcome: "limit"` with `limit.account`): a run starts now on the account new runs use when it has usage left, is
  signed in and isn't the one the ticket waits on, else the first such one in list order, without `--chrome`; 202
  `{account: name, ticket}`. 409 when the ticket isn't waiting on a Claude usage limit, is running, or no other
  account has usage left. The choice lasts: the ticket holds
  `noChromeRun` `{account, at, chrome}` (`chrome`: whether it was a wait for Chrome's account, so the UI says
  "without Claude in Chrome" only then; older choices lack it; kept on the ticket, so across restarts) and every later run of it (chat replies,
  automatic continues, continue) runs on that account without `--chrome` and never waits for Chrome's account. A task
  of a main ticket with no `noChromeRun` of its own follows its main ticket's; a task already waiting for Chrome's
  account then carries on with that account at the next limit-watcher pass. Note on the tap: "Running on B from now
  on, without Claude in Chrome. Tap Use A again to switch back." (for a wait not on Chrome's account: "Continuing on B
  from now on. ...") It ends when the user sends `{action:
  "use-chrome-account"}` (user only: 403 from a run; 409 when the ticket has no `noChromeRun`; 200 `TicketView`;
  note "Back on Chrome's account A. ..."; nothing starts, later runs follow the rules above, so the usual limit wait
  when A is still out), or when that account runs out of usage: a run on it hits its limit (every ticket holding it
  drops `noChromeRun` with a note, and that run's limit wait is for Chrome's account, `limit.chrome: true`, when the
  ticket needs Chrome), or it is out when a run starts (dropped before the run). Nothing switches back to A by itself.
  Switch by itself (`auto`, default on): a run that hits its usage limit marks its account out (`out`); when it was
  the active one, the next account (list order) not out and whose saved usage isn't full becomes active and event
  `claude-accounts.switched` `{text}` goes out ("A ran out. New runs use B until A resets at 22:00."). A run that
  doesn't need Chrome (and whose automatic continue is on) then carries on at once with "continue" in the same
  session on the active account, with `accountSwap` `{from, to, at}` on the ticket until that run ends; a ticket
  already waiting on a limit (`limit.account`, `limit.chrome`) carries on the same way at the next limit-watcher pass.
  Chrome runs keep Chrome's account and wait for its reset. When `home` resets the watcher makes it active again
  ("A reset. New runs use A again."); when every account was out, the first one to reset is used.
- `GET /api/mcp/:name/config` returns the saved settings (env values, headers) to the user only, for the edit form;
  saved key values in it are still masked like every answer.
- Every non-GET `/api/mcp/...` and `/api/agents/...` request is user only, checked before the route is matched (a run
  gets 403 even for a path that doesn't exist). `GET /api/mcp` and `GET /api/agents` stay open: the MCP tools read them.
- Pass creation (`AddPassInput`): `{kind: "key", name, secret, envName?, url?, board?}` (`envName` defaults from the
  name, e.g. `LINEAR_KEY`; 409 when taken on the same board or for automations), `{kind: "mcp", url, name?}` (https,
  or http on localhost; starts `pending`), `{kind: "local", claudeName}` (404 when not in Claude's settings).
  `PassView` never holds the secret. `GET /api/passes/:id/tools`: 404 unknown, 400 a key for scripts, 502 not signed
  in or the service failed. `POST .../authorize`: 400 no sign-in step, 409 with `code: "no_registration"`, 502.

## Profiles (boards)

`:slug` is the board's slug. Every `/api/profiles/:slug/...` route answers `404 {"error":"board <slug> not found"}`
for an unknown board.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/profiles` | | 200 `(Profile & {pathExists, running})[]` | |
| POST | `/api/profiles` | `{name, path, baseBranch?, model?, effort?, ultracode?, provider?, codexModel?, codexEffort?, geminiModel?, geminiEffort?, grokModel?, grokEffort?, folderTurns?, workspace?: "worktree"\|"folder"}`; `~` expands | 201 `Profile` | 400 name, 400 not a directory, 400 effort, 400 provider/codexModel/codexEffort, 400 folder used by another board, 400 workspace |
| GET | `/api/profiles/:slug` | | 200 `Profile` | 404 |
| PATCH | `/api/profiles/:slug` | any of `name, path, baseBranch, model, mainModel, taskModels, provider, huddleProvider, helperProvider, codexModel, codexEffort, geminiModel, geminiEffort, grokModel, grokEffort, freshChatTokens, chrome, browsers, checkinOfferDismissed, effort, ultracode, copyFiles, setupCommand, cleanupCommand, doneCheck, keepAwake, folderTurns, lessUsed, runCapUsd, artifacts, workspace, claudeAiConnectors, stallMinutes, setupDetected` | 200 `Profile` | 400 validation; 403 `chrome`/`browsers` from a run or huddle, `browsers` user only; 403 `runCapUsd` or `doneCheck` from a run; a changed `frontDeskProvider` user only (403); a changed model or effort of an AI (`model`, `effort`, `codexModel`...: what its own teammate works with) user only (403; sending what is saved passes); 400 `frontDeskProvider` or `helperProvider` `"codex"`/`"grok"` |
| DELETE | `/api/profiles/:slug` | | 204 | 409 board has running tickets |
| POST | `/api/profiles/:slug/detect-setup` | body ignored | 200 `SetupDetection` | |
| POST | `/api/profiles/:slug/detect-check` | body ignored | 200 `{command, from}`: the done check the board suggests for the folder (`npm test`/`bun run test`/`pnpm test`/`yarn test` for a `test` script in package.json, `cargo test`, `go test ./...`, `pytest` or `uv run pytest`/`poetry run pytest`), `{command: "", from: null}` when none | |
| GET | `/api/profiles/:slug/commands` | | 200 skills and commands in the board folder | |
| GET | `/api/profiles/:slug/sessions` | | 200 Claude Code sessions of the folder, each with `live` and `ticket` (`{id, title}` or null) | |
| GET | `/api/profiles/:slug/files` | query `path` (relative), `ticket?` | 200 `{path, ...listDirPage()}` | 400 invalid ticket, 404 ticket, `FileError` |
| GET | `/api/profiles/:slug/file` | query `path`, `ticket?` | 200 `readFileForView()` | same |
| POST | `/api/profiles/:slug/open-file` | `{path, ticket?}` | 200 `{ok: true}` | same |
| GET | `/api/profiles/:slug/shell` | WebSocket (above) | 101 | 501, 403, 400, 404 |
| POST | `/api/profiles/:slug/find-links` | user only | 200 `Linker.find()` suggestions `{links, checked, by?}` | 403, 502 |
| POST | `/api/profiles/:slug/automation-setup` | user only | 201 `TicketView` (new Planning ticket, `automationSetup: true`) | 403 |
| POST | `/api/profiles/:slug/checkin-setup` | user only | 201 `TicketView` (`checkinSetup: true`) | 403 |
| GET | `/api/chat-search` | query `q` (every word must start a word of the message, any order), `limit?` (default 8, at most 50); the page only | 200 `{hits: [{board, ticketId, title, status, uuid, at, who: "you"\|"claude", snippet}], total, indexing}`: user and Claude messages of every board's tickets, newest first, at most 2 a ticket | 403 from a run or huddle helper |
| GET | `/api/profiles/:slug/chat/search` | query `ticket` (default: the caller's own run ticket), `q`, `tools=1` | 200 `{text}` | 400 no ticket or bad query, 404 ticket, 403 out of reach |
| GET | `/api/profiles/:slug/chat/read` | query `ref` (`<sessionId>:<n>`, or `<ticketId>/<sessionId>:<n>` for a session only the ticket's run log lists, as search_chat gives it), `before?`, `after?` | 200 `{text}` | 400 bad ref, 404 no such chat, 403 out of reach |

Reach for chat search/read: huddle agents are refused; the user (no run header) may read any; a run its own ticket, a
main ticket its family, a chat answering the user's typed message any ticket on any board. Anything else is 403
`<id> is out of reach: ...`; a run of another board answering no typed message is 403 too.

## Quick chats

Prefix `/api/profiles/:slug/chats`. "User only" here is the `userOnly` check. A route with `:cid` answers
`404 chat not found` first for an unknown chat. `QuickChatView` is in quickchat.ts. A huddle helper
(`x-ckanban-huddle-agent`) is refused like a run; the refusal reads `Quick chats is for the user only, from the board in
a browser: ...`.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/chats` | query `limit?`, `before?`, `ai?` (face), `q?` (title or opening message) | no limit or search: 200 `QuickChatView[]`; with `limit`: 200 `{chats, next}` | |
| POST | `/chats` | `{text, ai?}`; user only | 201 `QuickChats.send()` result (new chat, with `ai`: a face id; none: `claude`) | 403, 400 empty message, 400 `ai` not a string or not an AI or a teammate of the board (`unknown AI: ...`), 409 `AccountBlock` (no chat is made), 413 message too long |
| GET | `/chats/:cid` | | 200 `QuickChatView` | 404 |
| PATCH | `/chats/:cid` | `{title}` and/or `{ai}`; user only | 200 the chat (`QuickChatView`) | 403, 400 `ai` unknown or not a string |
| DELETE | `/chats/:cid` | user only | 204 | 403 |
| GET | `/chats/:cid/context` | | 200 cached context usage (`ContextUsage.view`) | |
| POST | `/chats/:cid/context` | user only | 200 fresh context usage | 403, 409 |
| POST | `/chats/:cid/messages` | `{text}`; user only | 200 send result | 403, 400 empty, 413 too long, 409 the chat became a ticket, is being made into one or is being rewound, 409 `AccountBlock` (nothing is sent or saved) |
| POST | `/chats/:cid/stop` | user only | 200 `QuickChatView` | 403 |
| POST | `/chats/:cid/ticket-draft` | `{}`, user only | 200 `{title, description, revision}` | 403, 409 busy, unavailable, already converted or empty, 502 failed or incomplete answer |
| POST | `/chats/:cid/ticket` | `{title, description, revision, partOf?}` or legacy `{partOf?}`, user only | 201 `{ticket: TicketView, chat}` | 403, 400 incomplete fields or bad or unknown `partOf`, 409 stale revision, already a ticket, Claude still replying, no message yet, or a chat saved by the old Telegram front desk |
| GET | `/chats/:cid/conversation` | query `limit` (1..500, default 100), `before` (index) | 200 `{entries: SessionEntry[], start, total}` | |
| GET | `/chats/:cid/simplified` | query `by=1` | 200 saved plain-words versions `{uuid: text}`; with `by=1` `{uuid: {text, by}}` (who wrote it, see "Jobs"; null on older ones) | |
| POST | `/chats/:cid/simplify` | `{uuid}`; user only | 200 `{text, cached, by?}` | 403, 404 message, `SimplifyError` |
| GET | `/chats/:cid/rewind` | query `uuid` | 200 `{blocked, files: null, filesReason: "quick-chat"}` | 404 not rewindable |
| POST | `/chats/:cid/rewind` | `{uuid}`; user only | 200 `QuickChats.rewind()` result | 403, 404 not a message it can rewind to (or the conversation file is missing), 409 blocked (also a chat saved by the old Telegram front desk), 400 the cut failed |
| GET | `/chats/:cid/rewind-undo` | | 200 `{available, blocked, messages, files: 0, filesSaved: false}` | |
| POST | `/chats/:cid/rewind-undo` | user only | 200 undo result | 403, `QuickChatError` |
| POST | `/chats/:cid/fork` | `{uuid}`; user only | 201 `{id, text, chat}` | 403, 404 not a message it can fork from, 409 blocked (also a chat saved by the old Telegram front desk), 400 the copy failed |
| GET | `/chats/:cid/tool/:toolUseId` | | 200 tool call detail | 404 |
| POST | `/chats/:cid/key-cards/:uuid` | `{keys: {NAME: value}}` or `{self: true}`; user only | 202 `QuickChatView` with `keyCards[uuid] = {saved, self?, at}`; only names the box asked for are saved, for the chat's board (the same store as a ticket's key box); the chat carries on in a new run with a message naming the keys (never a value) | 403 user only or a chat saved by the old Telegram front desk, 400 no key or no box id, 404 box gone, 409 in flight, already answered, the chat became a ticket, or saved but not delivered |
| POST | `/chats/:cid/connect-cards/:uuid` | `{state: "connected"\|"skipped"}`; user only | 202 `QuickChatView` with `connectCards[uuid] = {state, service, at}`; the chat carries on in a new run saying the service is connected or skipped (a hidden board message, see below) | 403 user only or a chat saved by the old Telegram front desk, 400 bad state or no box id, 404 box gone, 409 in flight, already answered (`...: you carried on in the chat` when the box was closed by a message) or the chat became a ticket |

A chat displays its manual or generated title, falling back to the full first meaningful line of its first message with Markdown marks removed.
A nonempty `q` searches that title and the complete opening message by case-insensitive substring, including endings, and returns pages even without a limit.
Each search examines up to 500 indexed chats after the cursor. Follow `next` even on empty pages, keeping the query and face.
Reset the cursor when either changes.

Drafting asks the current teammate in a separate call with the opening message and recent conversation.
Discarding the answer changes nothing. Confirm by sending the edited single-line title, description and unchanged revision to
`/ticket`. A stale revision requires a fresh draft. A successful confirmation creates a linked Backlog ticket.

Each chat is with one face (`ai` in requests, `face` in the view): `claude`, `codex`, `gemini`, `grok` or
`teammate:<handle>` (see "Floating chats"). `claude:<account id>` (older pages) means `claude`. Every Claude chat is
under `claude`, whichever account it was made on, also the ones with no `ai` and the ones whose saved `ai` names an
account; their files are not rewritten. `?ai=` filters the kept chat list in memory (the pages and `next` work as without
it). `QuickChatView` adds:
- `face`: who the chat is with now. A renamed teammate's chats follow it.
- `goneTeammate`: the plain name of the deleted teammate it was with; it is listed with, and goes on with, the AI that
  teammate ran on.
- `claudeAccount` `{id, name}`: the Claude account its last reply ran on (only with several accounts).

A chat with a teammate runs with its instructions, model, effort, Claude account and memory. Codex, Gemini and Grok
chats get the same access as a Claude chat (read and change files and run commands in the board's folder, the board's
connections and keys).

**Claude's account** is picked when each reply starts: the teammate's own when it is pinned to one, else the one new runs
use, else (with "Switch by itself" on) the next in list order with usage left and signed in. The conversation is the
same on every account. Claude in Chrome is off on an account that isn't Chrome's. When the account runs out in the middle
of a reply it is marked out, as by a ticket's run (event `claude-accounts.switched` when new runs move too), and the
reply goes on at once on the next account. Each change of account is a board line in the conversation (`kind: "board"`,
uuid `account-<time>`): "Claude A is out of usage until 17:00. The chat goes on with Claude B."

PATCH `{ai}` changes who answers next (also while a reply is under way: that one finishes as it was). Another AI or
teammate starts a fresh conversation at the next reply: the old one is listed in `earlierSessions` (`{sessionId,
endedAt}`), so the conversation still shows it, followed by a "Fresh chat from here." note. `{title}` renames as before;
a body with neither `ai` nor `title` clears the title (as before).

`AccountBlock` (409): a new chat or a message (when no reply is under way) while every account the chat may use is out
of usage (a run hit its limit and it hasn't reset, or its saved usage says a window is full) or signed out (as the
board's background check last saw it; not checked yet: asked now), or its other AI is:

```json
{"error": "Claude is resting: every Claude account is out of usage until 17:00.", "code": "account-out", "ai": "claude",
 "until": "2026-12-16T17:00:00.000Z", "offer": null}
```

`code` is `account-out` or `account-signed-out`; `until` when the first account it may use is back (null when not
known); `error` the words to show ("Rex is resting: Claude C is out of usage until 17:00. Rex works on that account
only."); `offer` always null (older pages read it).

A reply that starts without that route check (a key box or Connect box answer's reply, a message queued during a reply,
one held over a restart) is checked when it starts, and one that hits a limit with no account left stops: the chat keeps
`error`, the same words, and `accountBlock`, the same body plus `unsent` (the message that would go on). Both are
cleared by the next message; sending `unsent` again goes on where it stopped (the board's own messages carry their
`hidden="resume"` marker).

A key box or Connect box in a quick chat is a conversation entry with `keys` (`{keys: [{envName, label, help?,
createUrl?}], reason, replace}`) or `connect` (`{service, reason}`), its `uuid` the tool call's id, as in a ticket's
chat. It is open while its uuid is not in the chat's `keyCards` / `connectCards`; only the newest one of each kind
counts. When the user sends a message (`POST /chats/:cid/messages`) while the chat's newest Connect box is still open,
the box closes: `connectCards[uuid] = {state: "carried", service, at}`, Claude is told nothing, and a later answer to it
is refused (409), so a sign-in that finishes afterwards (another tab, the phone) can't resume Claude late; a box being
answered at that moment is left to that answer, and key boxes stay open. The resume message is the board's, never shown as the user's: it is a board block `<ckanban-context note="..." hidden="resume">text</ckanban-context>` (Claude reads the text; the conversation parser drops any `<ckanban-context ... hidden="...">` block from a user message, and a message that is only such blocks gives no entry, so chat views, search, counts and quick replies never see it). A normal quick chat's runs get the board's saved keys as environment variables (the board's own and the chat's
fixed variables win) and their names in the run note. ckanban no longer has Telegram: a chat an older version's
Telegram front desk saved (chat field `frontDesk`) still loads and shows, but refuses to run (`This chat came from
Telegram, which ckanban no longer has, so nothing was run. Start a new chat.`), to become a ticket, to show a box, or
to be rewound, undone or forked (409, and `blocked` on the rewind and rewind-undo previews).

## Schedules

Prefix `/api/profiles/:slug/schedules`. A request with `x-ckanban-run` whose ticket id matches `t_...` is credited to
that ticket (`ScheduleEditor`: `{ticketId}`, plus `board` when the run's board, the header's first part, is another
known board), else to the user. History and `pausedBy` look that ticket up on its own board. Input fields (`ScheduleInput`): `name, title, body, mode, cron,
enabled, skipIfRunning, tags, quiet, model, teammate, provider, effort, account, partOf, browsers`. The view is `Schedule` plus `summary` (cron in words), `active`,
`partOfTitle?`.

**Runs on.** A schedule runs on a teammate or on an AI. `teammate` (a name, `@` optional) sets `provider`, `model` and
`effort` to null and keeps `account` (the schedule's own "Only A" / "Only B", which wins over the teammate's; null: the
teammate's account, if it picked one); else
`provider` (`claude|codex|gemini|grok`, null = the board's AI), `model`, `effort` (null = the AI's default) and, for
Claude only, `account` (a Claude account id, `default` is A; null = either account, which switches by itself). Each is
optional, null or `""` clears it, and missing means today's behaviour; a cleared or unset one isn't written to the file.
Refusals (400, `{"error"}`): `There is no teammate @x on this board. Pick one from the Team tab, or leave teammate empty
to pick an AI.`; `"x" is not an AI. Use ...`; `There is no Claude account "z". Use default (A), b (B), or leave account
empty for either account.`; `An account can only be picked for Claude: leave account empty for Codex.`; a model or
effort the AI doesn't offer gets the teammate save's words (`Codex has no model "x". Pick one of: ...`, `Codex's
gpt-6.1-sol offers the efforts low, medium, high; "max" isn't one of them.`). Claude still takes any model id the old
check took. Picking another `provider` without a `model`/`effort` drops ones the new AI doesn't offer. A teammate is
checked only when the request sets it, so a schedule whose teammate went away can still be edited or paused.

List rows of a teammate schedule add `teammateAi: {provider, model, effort, account}` (the teammate's AI and Claude
account now; `account` null when it picked none or isn't on Claude), or
`teammateGone: true` when it no longer exists (no `teammateAi` then).

```json
{ "id": "q8w3n2xk", "name": "Weekly design check", "model": null, "teammate": "designer", "summary": "...",
  "teammateAi": { "provider": "codex", "model": "gpt-6.3-astra", "effort": "high" } }
{ "id": "p2m9x0aa", "name": "Inbox", "model": "sonnet", "provider": "claude", "effort": "high", "account": "b" }
```

What a fire does with it:
- The ticket gets `provider`, `model` and `effort` (a teammate's as it is then; an `account` alone makes `provider`
  `claude`). A teammate ticket also gets `teammate` (the name, for the card's face) and `teammatePrompt`; every run of
  it gets that prompt as its instructions ("You work this ticket as the teammate @x. Your instructions as @x: ...").
- `account` set, or (a teammate schedule with none) the teammate is on Claude and picked an account that still
  exists: the ticket gets `accountPin`. Every run uses that account (Claude in Chrome only when it is Chrome's
  account); a run cut off by its limit waits for that account's reset and never carries on with another account. The
  user's "Run on B" tap clears the pin. Other tickets keep switching as before.
- A pinned account at its limit or signed out, or another AI (`provider` not Claude, a teammate's too) at its limit,
  signed out or not installed: the ticket is still made, waits in Ready with `waitsForAi`
  (`{provider, account?, why, limit, resetAt, since}`, `lastActivity` = `why`), and starts once that AI or account can
  run (checked every 30 s; a limit with a known reset counts as over at that time). It never moves to another AI or
  account. The `fired` History entry's `note` says which and why, e.g. `Claude B is at its limit until 14:00, the run
  waits for it.`, `Codex isn't signed in, the run waits.` (after the partOf note when there is one); when it starts, the
  ticket gets the note `Codex can run now: the run starts.` Claude on either account: today's rule, no wait.
- A teammate that no longer exists: no ticket; an `error` History entry `Didn't run: @x no longer exists` and
  `lastError` with the same words.
- Renaming a teammate (`POST /huddle-presets/:name/rename`) rewrites `teammate` on every schedule that names it, on the
  boards whose squads it rewrites (an `updated` History entry by the user, `fields: ["teammate"]`,
  `previous.teammate`); the rename answer adds `schedules: ["<board>:<id>"]`.

`browsers` is the browser pick every ticket it creates gets as its own, in a ticket's shape (`[{kind: "any"|"board"|"chrome"|"ask",
id?, note?}]`, see "Browser picks", checked as a ticket's: a Chrome or board browser the Browsers window doesn't know is 400 `browsers: ...`,
for a board browser `browsers: There is no board browser "<id>": the Browsers window lists them.`);
`null` or `[]` clears it (runs follow the board's choice, or the feature's). Anyone who may edit a schedule may set any
pick, a run (`x-ckanban-run`) or huddle agent included; the edit is credited in its history as any other.
A fired ticket gets the list as `browsers` and its first Chrome pick as `chrome` (the old single field), so its runs are
told to use that Chrome (Claude: "Which Chrome"; Codex, Gemini and Grok: which Chrome it is, that they can't drive it,
and to say so in their result) and run on the Claude account paired with Chrome. A board's own default Chrome only
says which Chrome a run uses if it needs one: it doesn't make a ticket need Chrome.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/schedules` | | 200 views plus `spend7dUsd`, `spend7dPlan`, `quietPerDay` (7 numbers), and for paused ones `pausedAt`, `pausedBy` (`"user"` or `{ticketId, title, board?}`) | |
| POST | `/schedules` | `ScheduleInput` | 201 view | `ScheduleError` |
| PATCH | `/schedules/:sid` | partial `ScheduleInput` | 200 view | `ScheduleError` |
| DELETE | `/schedules/:sid` | | 204 | 403 from a run, huddle agent, quick chat, the remote listener without Origin, or a program the daemon started; `ScheduleError` |
| GET | `/schedules/:sid/history` | | 200 `ScheduleHistoryEntry[]` | `ScheduleError` |
| POST | `/schedules/:sid/run` | body ignored | 200 `{entry, schedule}` | 403 huddle agent, 403 run from another board, 404 run ticket, `ScheduleError` |

Who may delete a schedule: with an `Origin`, the user-only check; without
one, a program on this Mac the daemon did not start (the user's own terminal or Claude).

Firing by itself (see "Work the board starts by itself" for when the daemon looks): a due one first gets its next `nextRunAt` saved, then fires: a ticket in `in_progress` (title with `{date}`/`{time}` filled
in, local time) and a `fired` history line with `trigger: "schedule"`, or `"missed"` when it was due over 90 s ago
(only one catch-up however many slots were missed). Paused ones never fire. With `skipIfRunning`, a fire while the
schedule's last ticket is `ready`, `in_progress` or running, or rests at a usage limit and goes on by itself after it,
writes a `skipped` line instead (`active` says only whether it is queued or running). Fires and "run now" go one
at a time, so two "run now" calls at once give `fired` then `skipped`.

A schedule or automation with `partOf` makes each ticket a tool ticket (task) of that feature's main ticket. A main
ticket in Done stays in Done when one is added and while they end well; its tasks still run. One made in Backlog with
`waitsForStart` (autoStart off) starts when the user or the main ticket starts it, so it moves the main ticket to Review
at once with the note `Back to Review: the automation "<name>" added a task that waits for you to start it.` (`the
schedule "<name>"` for a schedule). When such a task ends needing the user (outcome `needs_input`, `blocked`, `failed`,
or `limit` the board won't continue by itself), or the plan of a main ticket with such tasks gets stuck (not when its
own run was stopped, e.g. the user moved it to Done meanwhile; a main ticket without them stays in Done with a stuck
plan, as before), the main ticket moves to Review with the note `Back to Review: the run "<title>" needs you.` (or `its
plan is stuck`). Either way it gets `wokeFromDone` (see data-files.md) and is woken as in Review. Once its run is over
and nothing waits on the user (no question, form, proposal or failed/blocked run of its own, no task waiting on the user
or waiting to be started, no stuck plan, no event waiting for its next wake, no ordinary task still open), it goes back
to Done with a `Back to Done: ...` note. A
main ticket that was in Review stays there. A thread item an automation sends to a task leaves its Done main ticket in
Done; one sent to the main ticket itself starts its chat and moves it to Review.

## Automations (loops)

Prefix `/api/profiles/:slug/loops`. Input fields (`LoopInput`, loops.ts): `name, enabled, service, passes, script,
everyMinutes, column, autoStart, askClaude, instructions, partOf`.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/loops` | | 200 `LoopView[]` | |
| POST | `/loops/test` | `LoopInput` (script to try); user only when `passes` names any pass (a key the script would get as a variable, or a connection it would reach with the automation's rights, past the switches for the caller's AI and board) | 200 `LoopManager.test()` result | 403, `LoopError` |
| POST | `/loops` | `LoopInput`; user only | 201 `LoopView`; a first check starts in the background | 403, `LoopError` |
| PATCH | `/loops/:lid` | partial `LoopInput`; user only | 200 `LoopView`; a new script or switching it on starts a first check in the background | 403, `LoopError` |
| DELETE | `/loops/:lid` | user only | 204 | 403, `LoopError` |
| POST | `/loops/:lid/check` | user only | 200 `LoopView` after the check (a switched-off loop is not checked) | 403, `LoopError` |
| POST | `/loops/:lid/copy` | `{to}` (board slug); user only | 201 `LoopView` of the copy (switched off, nothing seen yet) | 403, `LoopError` |

`LoopView` is the saved `Loop` plus `state` (`ok`, `unsupported`, `needs_connection`, `script_changed`), `problems`,
`script` (the file's text now), `passViews`, and what the last check found: `seenCount`, `lastFound`, `lastItems`
(each `{id, title, link?, state, ticketId?, note?}`; `state` `new`, `added`, `waiting`, `skipped`, `first`, `seen`).
There is no separate history route: these fields and `lastCheckedAt`, `lastFiredAt`, `lastError` are the history.
The first check after a save or switching on only notes what is there (`first`, no tickets). A failed check sets
`lastError` and a wait (`backoffUntil` in the state file, 2 minutes doubling up to 30). The daemon's timer (see "Work the
board starts by itself") checks each switched-on loop at most every `everyMinutes` (less 5 s); `check` ignores both.

## Jobs (one-time)

Prefix `/api/profiles/:slug/jobs`. Input (`JobInput`): `name, at, action` (`JobAction`). The view is `Job` plus `when`.
Changes from `x-ckanban-run` are credited to that ticket.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/jobs` | query `ticketId?`, `finishedDays?` (1..365) | 200 job views | |
| GET | `/jobs?scheduledBy=<id>,<id>` | ticket ids | 200 job views: only the jobs still `scheduled` that those tickets scheduled (a main ticket counts with its tool tickets, which a delete takes with it), oldest due first | |
| GET | `/jobs/:jid` | | 200 job view | `JobError` |
| POST | `/jobs` | `JobInput` | 201 job view | 403 huddle agent, 403 run from another board, 404 run ticket, `JobError` |
| PATCH | `/jobs/:jid` | partial `JobInput` | 200 job view | same |
| POST | `/jobs/:jid/cancel` | body ignored | 200 job view | same |
| POST | `/jobs/:jid/run` | body ignored | 200 job view once it started: a ticket job is `done` with `result.ticketId`; a command job may still be `running` | same |

A job a ticket scheduled also shows `sourceTicketTitle` (the ticket's title, or the title saved with the job once the
ticket is gone) and `sourceGone: true` once that ticket was deleted; a job with no `sourceTicketId` shows neither.

**Deleting a ticket keeps its jobs.** A job whose ticket was deleted (or moved to another board) stays `scheduled` and
fires at its time: a ticket job makes its new ticket as usual (the chain line says the scheduling ticket was deleted
since), a command job runs with `CKANBAN_SOURCE_TICKET` still set to the old id (a failure comment is skipped, as there
is no ticket to put it on). Only a delete that asks (`cancelJobs`, see DELETE `/tickets/:id`) cancels them. No other
path (bulk delete, a feature's delete, a quiet schedule removing its own ticket, a ticket made and removed again on an
error) cancels a job.

Only a `scheduled` job can be changed, cancelled or run: otherwise `409 {"error":"job <id> is <state>: only a
scheduled job can be changed"}`. `at` must be in the future (400). A PATCH `action` replaces the whole action.
Firing by itself (see "Work the board starts by itself"): a job seen over 10 minutes after its `at` is late: a ticket job still makes its ticket (its body starts with a "This was due ...
because the computer was off" paragraph); a command job is saved `skipped` (`result.message` "skipped: the computer
was off at <Tue 20 Oct 22:00>") unless `ifLate` is `"run"`. A command runs with `/bin/sh -c` in the board folder with
`CKANBAN_BOARD`, `CKANBAN_JOB`, `CKANBAN_SOURCE_TICKET`; its `result` is `{exitCode, durationMs, output, timedOut,
message?}` (`failed` with `message` "exited with code N" or "stopped after N s (time limit)").

## Work the board starts by itself: timers

Four timers look for due work: schedules (every 30 s), one-time jobs (30 s), automations (60 s) and follow-ups (30 s).
Each also looks once right at start, so work that came due while the daemon was off fires then (as `missed` for a
schedule, late for a job, `missedAt` for a follow-up over 12 hours late). There is no test clock: times are the real
clock. **Test hook:** `CKANBAN_TICK_MS` (a whole number of ms, 50 to 60000) sets all four periods, so tests see jobs
and schedules fire within a second of their time; unset or out of range, the periods above apply. It doesn't change
any limit: a job's `at` and a schedule's cron minute still decide when it is due, a follow-up is still at least 1
minute away, and an automation is still checked at most every `everyMinutes`. The daemon logs the period it uses.

## Team: presets, templates, squads, learned, notes

Prefix `/api/profiles/:slug`. Writes here refuse `x-ckanban-run` and `x-ckanban-huddle-agent` with 403. `scope` is
`"board"` (default) or `"global"`.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/huddle-presets` | | 200 the Team list: `@main` and the user's teammates (global and board), each with its AI settled (see "Teammates: AI, model and effort") and `about`; built-ins the user never changed are not in it (they are the gallery) | |
| POST | `/teammates/manage` | action and fields per manage_teammate, same permissions as create | 200 Team action result | 400 invalid, 403 caller, 404 unknown teammate, 409 conflict |
| POST | `/teammates/create` | name, prompt and optional role settings, board or global, user, live chat pass or keyed MCP | 201 created or 200 identical, `{created, teammate}` | 400 invalid, 403 caller, 409 conflicting or reserved name |
| POST | `/huddle-presets` | preset fields plus `scope?` | 201 saved teammate (as the list shows it) | 403, 400 bad field or a model or effort its AI would refuse, 409 the name is an AI's own teammate (edit that one with PUT) |
| PUT | `/huddle-presets/:name` | preset fields plus `scope?` (name from the path) | 200 saved teammate | 403, 400 as POST |
| POST | `/huddle-presets/:name/rename` | `{name, scope?}` (the new name) | 200 `{teammate, squads, schedules}`: renamed at its level (the one asked, else the one in effect); every squad seat naming it (`preset` or `teammate`) follows: a board teammate's squads on this board, an all-boards teammate's squads for all boards and on every board without its own teammate of that name. `squads` lists `<scope>:<squad>` changed; schedules on those boards that run as it follow too, `schedules` lists `<board>:<id>` changed. Its notes files move with it, every line kept (onto a file under the new name, the lines it lacks are added; the all-boards file is copied, not moved, while a board keeps its own teammate of the old name); `notesNotMoved` (only when some file couldn't be written) lists the files left whole under the old name | 403 run/huddle header, 400 no name or `main`, 404 no such teammate, 409 the new name is taken (any teammate here or for all boards, `main`, a reserved handle) |
| DELETE | `/huddle-presets/:name` | query `scope?` | 200 `{reset, presets}` (`presets`: the Team list; `reset: true` when the user's own one for all boards shows again). The same deletion as `POST /teammates/:name/delete` with nobody named, so it only goes through for a teammate with no job, no desk and not the default | 403, 404 not at this level, 409 a built-in, 409 `{error, missing, handover}` something needs somebody first (see "Deleting a teammate") |
| GET | `/teammates` | | 200 `{default, needsFirst, teammates, jobs}`: the one list of teammates (see "One list of teammates") | 404 board |
| POST | `/teammates/default` | `{name, scope?}` (`name` with or without `@`, optional for `inherit`) | 200 the new `GET /teammates` answer | 403, 400 no name, or `scope: "global"` for a teammate only this board has, 404 no such teammate or board, 409 the board isn't moved to the one list yet (a file of it can't be read) |
| POST | `/teammates/first` | `{ai, name?, also?}` (setup): `ai` the AI its first teammate runs on, `name` what the nameplate says (at most 24 characters; empty: the AI's name), `also` other AIs that join | 201 the new `GET /teammates` answer. The teammate is that AI's own (`aiOf`), for all boards, the default everywhere and with the jobs (`alerts`, `small`); its handle is made from the name. A board that picked another AI gets that AI's teammate as its default | 403 run/huddle header, 400 unknown AI, a reserved or too long name, 404 board, 409 the board has a first teammate already (a second tap), the name is taken or another AI's, or the board isn't moved yet |
| PUT | `/jobs` | `{jobs: {"<job id>": "<teammate>"}, scope?}` (ids `alerts`, `small`, `schedule:<id>`; `scope` is for `small`: this board's own, or `global`) | 200 the new `GET /teammates` answer. All are checked before any is changed | 403, 400 no jobs or not a job, 400 `alerts` or `scope: "global"` for a teammate only this board has, 404 no such teammate or schedule, 409 it can't do the job (text from outside) or the board isn't moved yet |
| GET | `/teammates/:name/now` | | 200 where it is right now on this board (see "Right now") | 404 |
| GET | `/teammates/:name/handover` | query `scope?` | 200 what deleting it needs (see "Deleting a teammate") | 404 |
| POST | `/teammates/:name/delete` | `{takers: {"<key>": "<teammate>"}, default?, scope?}` | 200 the new `GET /teammates` answer plus `deleted: {id, name, label, scope, at, moved: {desks, jobs}}` | 403, 404, 409 `{error, missing, handover}` |
| POST | `/teammates/undo-delete` | `{id}` (from `deleted`), or `{name}`: its newest deletion | 200 the new `GET /teammates` answer plus `restored: {id, name, label, desksKept: [{board, ticketId, title, who}]}` | 403, 400 neither, 404 nothing to undo, 409 the name is taken again |
| GET | `/teammate-gallery` | | 200 `{default, ais, entries}` (below) | 404 board |
| POST | `/teammate-gallery/:name` | `{scope?}` or no body | 201 `{teammate, scope, where}`: the teammate made from entry `:name` | 403 run/huddle header, 404 no such entry (`main` included), 400 bad scope |
| GET | `/huddle-templates` | | 200 the squads; each roster seat has a computed `fill` (see "Squads: seats name teammates") | |
| POST | `/huddle-templates` | template fields plus `scope?` | 201 | 403, `HuddleError` |
| PUT | `/huddle-templates/:name` | same | 200 | 403, `HuddleError` |
| DELETE | `/huddle-templates/:name` | query `scope?` | 200 `{reset, templates}` | 403, 404 not at this level, 409 a built-in |
| POST | `/squads` | `{squad, scope?, replace?, card?: {ticketId, uuid} \| {huddleId, learningId}}` | 201 `{squad, teammates, ...}`; a ticket card is marked saved | 403, 400 bad card, 404 card ticket, 409 name taken without `replace` |
| GET | `/learned` | query `count=1` | 200 `Learner.view()` `{saved, cleaned, watching, newCount, tidyAt}`, or `{newCount}` with `count=1` | |
| POST | `/learned/seen` | | 200 view (writes `learned/pile.json` `seen[<slug>]`, `newCount` 0) | 403, `LearnError` |
| POST | `/learned/changes/:id/undo` | | 200 result | 403, `LearnError` |
| POST | `/learned/changes/:id/redo` | | 200 result | 403, `LearnError` |
| POST | `/learned/lessons/:id/save` | | 200 result | 403, `LearnError` |
| POST | `/learned/lessons/:id/drop` | | 200 result | 403, `LearnError` |
| POST | `/learned/lessons/:id/keep` | | 200 result | 403, `LearnError` |
| GET | `/huddle-notes` | | 200 `{notes, cap}` | |
| GET | `/memory` | | 200 `{lines, teammates, cap, maxLength}`: what every teammate knows (see "Memory" below) | 404 board |
| GET | `/memory/:name` | | 200 `{name, lines, cap, maxLength}`: what only that teammate learned | 400 not a name, 404 board |
| POST | `/memory/:name` | `{text, scope?, withUser?}`; or a line as DELETE gave it back (`source` and `date` with it), to put it back | 201 the line | 403 run/huddle header, 400 empty, over `maxLength` (never cut) or bad scope, 409 already there |
| PUT | `/memory/:name/:id` | `{text?, withUser?}` | 200 the line (a new `id` when its text changed) | same, 404 gone or changed meanwhile |
| DELETE | `/memory/:name/:id` | | 200 the line that is gone | 403, 404 |
| PUT | `/huddle-notes/:role/:scope` | `{notes: [{text, by?, date?, huddle?}]}`; `scope` `general` (root `huddle-notes/<role>.md`) or `repo` (`profiles/<slug>/huddle-notes/<role>.md`) | 200 the saved list `{text, by, date, huddle}` (`by` defaults to `you`; a bad date or huddle id becomes null) | 403, 400 bad role, scope, empty note or notes not a list |

`/huddle-notes/_all/repo` is the board's own file (`learned-rules.md`) since Dec 2026, so its answer also has a line's
`replies` and `ticket` when it has them; a PUT keeps those of lines it doesn't name them for. A text over 600 characters
is a 400.

### One list of teammates

Every AI in use is an ordinary teammate (`aiOf`: its AI id), next to the user's own. `GET /teammates`: the default first,
then by name.

```json
{
  "default": "claude",
  "needsFirst": false,
  "teammates": [{
    "name": "claude", "label": "Momo", "does": "Works your tickets and chats",
    "face": { "animal": "cat", "tile": null },
    "runsOn": { "ai": "claude", "aiName": "Claude", "model": "opus", "effort": "high", "modelLabel": "Claude Opus 5.5" },
    "account": null, "accountName": null, "aiOf": "claude", "scope": "global", "gallery": null, "isDefault": true,
    "canWork": false, "restsTill": "2026-12-17T14:00:00.000Z", "why": "Claude is out of usage.",
    "learned": 2, "jobs": [{ "id": "alerts", "kind": "alerts", "title": "Tells you what needs you", "scope": "global", "off": null }],
    "outsideJobs": { "can": true, "why": null },
    "counts": { "desks": 1, "visiting": 0, "meetings": 0, "tasks": 2, "chats": 0, "needsYou": 1 }
  }],
  "jobs": [
    { "id": "alerts", "kind": "alerts", "title": "Tells you what needs you", "note": "Alerts, the Inbox and summaries, for all boards", "scope": "global", "off": null, "who": "claude" },
    { "id": "small", "kind": "small", "title": "Small jobs", "note": "Lessons from your corrections, simpler words, explanations, related tickets", "scope": "board", "off": null, "who": "gemini" },
    { "id": "schedule:k3x9a2", "kind": "schedule", "title": "Weekly look", "note": "Every Monday at 09:00", "scope": "board", "off": null, "who": "claude", "enabled": true, "named": false }
  ]
}
```

- Settings and Team send `expected: {coreRevision, default, boardOverride}` from the list when saving a core, board choice or reset. A mismatch returns 409. Scope `core` also accepts `boardOverride` (name or null to inherit), validated and saved together. Omitting it keeps the current override. Handover and undo include both choices.
- `default` and `isDefault` show who starts new tickets and Ask. On `POST /teammates/default`, scope `core` picks a
  shared teammate (`shared: true`) across all boards. The first choice replaces legacy defaults for future work.
  Scope `board` then sets a persistent override. Scope `inherit` removes it. The list includes `coreAgent` and
  `boardOverride` (handles or null) and `coreRevision` (a number). A core change emits `core-agent.updated` and
  increments the revision so Ask forgets the last manual choice even if the same agent is selected again later.
  New tickets save the resolved seat unless they already have a choice, linked session or task assignment.
  Existing desks and background helper jobs keep their original default lookup.
- `default` is null and `teammates` empty before the first teammate exists (a new data folder): the board then works on
  its AI settings alone. So does a board that isn't moved yet or whose teammates file can't be read: `default` is null
  and only the user's own teammates are listed. `face` null: the page's default look for it. Jobs: see "Jobs"; `counts`: see "Right now".
- Each row also has what the Team page's editor needs, for an AI's own teammate too (`GET /huddle-presets` leaves those
  out): `prompt`, `mode`, `lead`, `canEdit`, `workspace`.
- `needsFirst`: setup still has to make the first teammate (`POST /teammates/first`): the board has no default one, and
  whoever is there is an AI's own or was added by the board itself (`addedBy`). False on a board that isn't moved yet.
- **Who sits at a ticket's desk** (`Tickets::at_desk`): its own `teammate`, else the teammate of the AI its conversation
  is on or it picked (also through its kind's row in `taskModels` or its main ticket), else the board's default. Worked out when
  read; old tickets are never rewritten. A ticket that followed a default which is not an AI's own teammate keeps it
  (`teammate`, `teammatePrompt`, `teammateAt`) once its first conversation starts. A ticket finds its teammate also
  after a rename (`renamedFrom`): one that got it before (`teammateAt`, else when it was made) keeps the renamed one,
  even when somebody new has the old name.
- **A run** takes model and effort from the ticket, else that teammate, else the board's settings. A teammate pinned to
  a Claude account runs on that one and waits for its reset; the ticket's `accountPin`, "Run on B" and a pick of the
  user's own Chrome win over it.
- **Can work now** (`canWork`, `restsTill`, `why`): one answer for all boards, kept in memory and worked out every 30 s
  with the limit pass, and at once after an AI was probed again or a sign-in changed. A pinned teammate rests when its
  account is out; another only when every account is (with "Switch by itself" off: when the one in use is). `restsTill`
  is null when the reset isn't known or it isn't a limit ("Codex isn't signed in.").
- **Fields on a save** (`POST`/`PUT /huddle-presets`): `label` (at most 40 characters) and `does` (at most 140); null or
  "" clears one. `aiOf` can't be set: the board makes an AI's own teammate, in its one-time move or at the first mention
  of an AI that is set up and has none. The four AI names are ordinary handles, but a new teammate (`POST`) can't take
  the name of an AI's own: 409, also when the AI it runs on has none yet (the board makes that one), and for a rename.
  `PUT /huddle-presets/:name` edits that one.
- **Renaming** an AI's own teammate keeps it the default, its jobs and its AI. `PUT /api/avatars/codex/name` and the
  teammate's `label` are the same name.
- `GET /huddle-presets` (and `list_huddle_presets`) leaves the AIs' own teammates out: the screens that read it list
  the AIs by themselves.

### Jobs

Every background job belongs to a teammate: `alerts` (tells the user what needs them, one for all boards), `small`
(lessons from corrections, simpler words, explanations, related tickets, "Ask Claude first" on a schedule; for all boards
or a board's own pick) and every schedule. `GET /teammates` gives the board's jobs in `jobs`, `alerts` and `small`
first, and each teammate's own in its `jobs`. `who` null: nobody does it, and `off` says why in one line.

- **Who does it**: the one picked, else the default teammate, else the first other one that is set up. A schedule: its
  own teammate, else the teammate of the AI it names, else the default (`named: false`). `GET /schedules` gives the same
  name as `runsAs`.
- **Text from outside**: `alerts` and `small` read emails, issues and chat replies, so a teammate on Codex or Grok can't
  do them: it is never offered (`outsideJobs: {can: false, why}`), `PUT /jobs` refuses it with 409, and one whose AI
  was switched since is passed over. With nobody left who may, the job is off and no AI is asked.
- **On what**: the teammate's AI and its Claude account. A call on Claude keeps its own model (Haiku, Sonnet for the few
  that had it before); on another AI it gets that AI's light model, never more than the board's own setting for it. Its
  teammate out of usage: the call fails as it does at any limit. Its AI not signed in: the job is off with the reason.
- **`alerts` off**: the user gets one notification per wait, as with the helper off (`GET /api/helper`: `on` the
  setting, `jobOff` the reason).
- A schedule given with `PUT /jobs` runs as that teammate, with its model and effort; its own account pick stays.
- **Who wrote it**: `by: {name, label, face}`, the teammate as it was then, is on messages and the `/api/messages/alerts`
  cards, simplified replies, "Help me understand" cards, lessons and their changes, a suggested main ticket and the
  `find-links` answer. Missing on older ones and when the board's older AI setting wrote it.
- A board without a default teammate works by its older `helperProvider` for a job nobody was picked for (`who` and `off`
  null).

### Right now

`GET /teammates/:name/now`, from what the board keeps in memory (never by reading tickets, chats or logs), this board only:

```json
{
  "name": "nova", "canWork": false, "restsTill": "2026-12-17T14:00:00.000Z", "why": "Claude B is out of usage.",
  "places": [{ "kind": "desk", "ticketId": "t_20261217_ab12", "huddleId": null, "chatId": null, "title": "Blue footer",
    "state": "rest", "note": null, "step": 2, "steps": 5, "restsTill": "2026-12-17T14:00:00.000Z", "since": "2026-12-17T09:12:00.000Z" }],
  "counts": { "desks": 1, "visiting": 0, "meetings": 0, "tasks": 0, "chats": 0, "needsYou": 0 }
}
```

- `kind`: `desk` (a ticket where it sits and work goes on, rests, waits or is ready for the user), `task` (a step of a main
  ticket, shown by itself), `visit` (answering in somebody else's ticket), `meeting` (a seat in a meeting under way) or
  `chat` (a floating chat). Desks nobody has started on are not listed.
- `state` is the desk's own (`working`, `need`, `pick`, `back`, `rest`, `idle`, `done`); a visit is `working` or `rest`, a
  meeting seat `working`, `idle`, `rest`, `need` or `done` (`step` of `steps`: how far the meeting is). `note`: what it does or waits for. Work
  going on comes first. `counts` counts the places by kind; `needsYou` the desks in `need`, `pick` or `back`. The list's
  `counts` are the same numbers.

### Deleting a teammate

Team Edit echoes the opaque `editTarget` from GET teammates. It covers the board, handle, effective layer and saved versions including any shared row underneath. POST huddle-presets/:name/rename with `scope: "edit"` renames at the original layer and returns the new editTarget. PUT huddle-presets/:name uses `edit-board` or `edit-global` for the chosen destination independently. A stale target returns 409 (missing names may return 404). Older servers reject these scopes. The separate proposal editor marks its rename with `proposal: true` and saves by POST.

PUT /api/avatars/:name/teammate takes `slug`, `editTarget`, `expectedFace` (the previous saved entry or null) and `look` (animal and tile, or null to reset). It checks the teammate and the shared face before writing, returning the saved avatar map or 409 on mismatch. Faces are shared by handle. Rename copies a chosen face without clearing the old handle. Current standalone browser avatar mutations include `?faces=2`. Stale UI mutations without the new markers are refused, including unchecked Edit PUT and rename. Non-browser clients retain the existing routes.

Team uses `scope` values `checked-board`, `checked-global` and `checked-override` on handover, deletion and Runs on (PUT huddle-presets/:name). They require a board-only row, a shared row or a board override of a shared row respectively. An override saves on this board and deletes both rows, as with omitted deletion scope. Writes require `expectedVersion` from the visible teammate's `version` (last save time or null for older rows). For checked override deletion the handover returns the underlying shared row’s `sharedVersion` (possibly null). Echo it as `expectedSharedVersion` even without a default. The default picker checks `versions` (visible scope, shared flag and timestamp per candidate). The `shared` timestamps and `effective` local exceptions identify candidates across affected boards. Deletion also echoes the reviewed `default` object (including versions) or null as `expectedDefault`. A mismatch returns 409 before handoff, a missing target can return 404. Older servers reject these scopes. Old tabs sending UI deletion or Runs on requests without a checked scope must refresh (409). Other callers retain the existing scope rules.

Its jobs and desks get somebody else first, in one step with the deletion. `GET /teammates/:name/handover`:

```json
{
  "name": "nova", "label": "Nova", "scope": "global", "reset": false, "canDelete": true, "why": null,
  "default": { "everywhere": true, "boards": [{ "board": "kanban", "boardName": "Kanban" }], "suggested": "claude", "takers": ["claude", "gemini"] },
  "jobs": [{ "key": "small:kanban", "kind": "small", "title": "Small jobs", "note": "Lessons from your corrections, ...", "board": "kanban", "boardName": "Kanban", "suggested": "claude", "takers": ["claude", "gemini"] }],
  "desks": [{ "key": "desk:kanban/t_20261217_ab12", "kind": "desk", "ticketId": "t_20261217_ab12", "title": "Blue footer", "status": "in_progress", "state": "working", "restsTill": null, "step": 2, "steps": 5, "running": true, "board": "kanban", "boardName": "Kanban", "suggested": "claude", "takers": ["claude", "codex", "gemini"] }],
  "leaves": { "meetings": [{ "board": "kanban", "boardName": "Kanban", "ticketId": "t_20261217_cd34", "huddleId": "h_1", "title": "Check the plan" }], "visits": [] },
  "squads": [{ "name": "auditors", "label": "Auditors", "board": null, "goes": false }],
  "people": [{ "name": "claude", "label": "Momo", "face": { "animal": "cat" }, "ai": "claude", "canWork": true, "restsTill": null, "why": null, "outsideJobs": null }]
}
```

- **Scope**: none asked: the board's own teammate, or for one all boards share the shared one together with this board's
  version of it. A board with its own version of a shared teammate keeps it. `scope: "board"` on a version only takes
  that back (`reset: true`, nothing to hand over).
- **Keys**: `alerts`, `small` (for all boards), `small:<board>`, `schedule:<board>/<id>`, `desk:<board>/<ticket>`, over
  every board that loses it. `default` is null unless it is the default somewhere; then the call needs `default`.
- **Desks**: where work goes on, rests or waits, and tickets not started yet that name it or its AI. What only follows
  the default goes with the new one; Done tickets keep the name.
- **`suggested`**: the default teammate, for `alerts` and `small` when it may do them, else the first who can. `takers`:
  everybody who may take it. A resting one may take a desk; the work goes on after its reset. A job that nobody else may
  do has no takers, isn't asked about, and goes off.
- **Refused** with 409 `{error, missing, handover}`, nothing changed: the default without a new one (`missing:
  ["default"]`), the only teammate of a board (`canDelete: false`, `why`), and any key nobody (or somebody who can't) took
  over. All of it is worked out again at the moment of deleting, so something new since the question is in `missing`.
- **What it does**: stops the work at its desks and gives each to its taker (the desk's own hand-over), then the
  schedules, jobs and default, takes its seat out of the squads (a squad with nobody left goes; the squads the board comes
  with stay as they are), sets aside what it learned, and takes it out of the list. Meetings and visits under way go on to
  their end, and a meeting set for later still starts with it. A message kept for it while it rests, or waiting behind
  its answer under way, gets none:
  `leaves.visits[]` says whether an answer still comes (`answers`) and how many messages get none (`unanswered`). The work at the desks goes on with the new teammate about 10 seconds later.
- **All or nothing**: the whole plan is written to `teammates-deleted/<id>.json` first. Anything that fails takes the rest
  back; a board stopped halfway finishes the deletion (or the Undo) at its next start.
- **Undo** (`POST /teammates/undo-delete`) puts everything back, also what it learned and work that was going on. A desk
  somebody worked at since stays with them (`desksKept`), and so does a pick or schedule changed since;
  one that a later deletion handed on comes back from whoever has it by then, in any order. Its
  squad seats go back into the squad as it is by then, also when several deletions took seats from one squad and are undone
  in any order; a squad deleted, made new or filled up since stays. Possible
  for 30 days, while nobody new has the name. A message a deleted teammate hadn't read goes to whoever takes the desk
  (or to it again after Undo). One that waits for a visitor who was deleted stays held with a line that says so (its stub
  has `gone: true`, Send now is 409) and waits as before after Undo. Somebody new under the name starts with nothing learned.
- User only, like every write here; nothing the board started may, with or without its run header.

### Memory

What the teammates remember is one memory in two parts: what every teammate knows (`:name` is `_all`: the board's lines,
then the ones for all boards) and what only one teammate learned. A line:

```json
{"id": "3f9a1c20b7de", "text": "Run the tests before saying done.", "scope": "board",
 "source": {"kind": "ticket", "by": "board", "ticket": "t_20261217_ab12", "huddle": null}, "date": "2026-12-17", "withUser": false}
```

- `scope`: `board` (this board) or `all` (every board). `POST` defaults to `board`.
- `source.kind`: `user` (the user wrote it), `teammate` (`by` is who), `meeting` (`huddle`), `ticket` (`ticket`), or
  `older` for a line from before sources were kept.
- `withUser`: only for runs the user talks to. Other runs don't get the line.
- `teammates`: `[{name, learned}]`, only those who learned something. `cap`: how many lines of one file reach a run
  (30). `maxLength`: the longest line (600 characters); a longer one is refused, never cut.

<a id="from-the-user"></a>Who may change it (here and with `PUT /huddle-notes`): the user's browser or phone, or a program on this Mac the board
didn't start (the user's own terminal). Anything the board started (a run, a job's command, a check script, a floating
chat, the board's Terminal panel) gets a 403, with or without its run header. The same check guards every change of the teammates and squads
(`/huddle-presets`, `/huddle-templates`, `/squads`, `/teammates/default`, `/teammate-gallery/:name`, a huddle's `learnings/:id`, `/learned/changes|lessons/...`) and, on a ticket,
`POST desk/...`, `POST limit`, `POST handoff` and `POST`/`PATCH`/`DELETE queued/:id`; and a `PATCH` that changes the board's AI
(`PATCH /api/profiles/:p` with a `provider` other than the one it has: 403 "only the user can change the board's AI (who works
its new tickets)", also with a run's or huddle helper's header) or sends a ticket's `provider` (403 "only the user can change
which AI works a ticket", as with a run's header). A program in the process group or session of a live run or job counts as the
board's too, also after it detached itself (its parent gone); one that started a session of its own, or outlives every
process of the run's group and session, isn't found. The board's own group and session count when the daemon leads them
(under launchd); started from a terminal, they are the terminal's and stay the user's.

How long it takes: the daemon asks the system which program holds the caller's end of the connection (on a Mac directly,
no `lsof` or `ps` started: milliseconds, a few hundred on a very busy Mac). The answer is kept while that connection is
open, and a browser's first request on a connection (any request with `Origin`, `Sec-Fetch-Mode` or a `Mozilla/` user
agent) starts the look at once, so later clicks on it don't wait. A look that finds nobody, or is too slow (3 s, then once
more 30 s), isn't kept; too slow twice refuses. `CKANBAN_CALLER_LOOKUP_DELAY_MS` (contract tests only) makes every look
wait that long first.

Which run gets it: every run gets the first part and its own teammate's second part, once, at the start of its
conversation. A ticket's teammate is who sits at its desk (see "One list of teammates"; on a board without teammates the
AI that works it: `claude`, `codex`...). Tickets,
tasks, planning chats, schedules, visitors in a ticket chat, meeting seats and floating chats all get it. Meeting seats
and unattended tasks go without the `withUser` lines; a schedule's ticket gets them, as it reports to the user. Small background calls (titles, notes, learning) get none.

### Teammates: AI, model and effort, and the gallery

Each teammate has its own AI (`provider`: `claude`, `codex`, `gemini` or `grok`), `model` and `effort` (null: that AI's
default), `providerPicked` (the user picked the AI by hand; false when it came from the gallery default), `gallery`
(the gallery entry it was made from, e.g. `designer`; null for one made from scratch), `addedBy` (`review` or `squad`
when a legacy review or squad added it, with `addedAt`; null when the user did). There is no separate label: the
@handle (`name`) is the only name, and lists show `about`, the first sentence of the prompt (at most 140 characters,
computed on read, never stored). `role` in a request is ignored and an old file's `role` is dropped. File fields:
`schemas/huddle-presets.schema.json`.

- **Claude account** (`account`: a Claude account id from `GET /api/claude-signin/accounts`, `"default"` is A, `"b"`
  is B; null: any account with usage left, as before): every list, the save answer and `list_huddle_presets` give it
  (null when none was picked; gallery entries are always null). Only with `provider: "claude"`: a save naming one for
  another AI is 400 "An account can only be picked for Claude: leave account empty for Codex.", and a save that moves
  the teammate off Claude without naming one drops it. An id the save names must be a known account, else 400 "There is
  no Claude account \"z\". Use default (A), b (B), or leave account empty for either account." (the schedule's
  wording). One removed since stays saved until changed; its runs then use any account. `@main` has none. Helper runs
  use it as "Huddles: a helper's AI" says; a schedule that runs as the teammate pins its tickets to it unless the
  schedule picks its own account ("Schedules", Runs on). `save_huddle_preset` and `propose_teammate` take `account`
  too (checked the same way).

- **Can run**: installed, signed in (the kept `/api/providers` probe) and not at its usage limit (Claude: every Claude
  account out; the others: their plan meters). The same readiness as the hand-off (`RunLoop::ai_states`). **First AI that
  can run**: in the order Claude, Codex, Gemini, Grok (`provider::choice::first_can_run`).
- **Saving** (POST and PUT here, the MCP save tool, squads that make teammates; all through `Team::save_preset`): a
  model must be one its AI lists and an effort one it offers with that model (or with its default model), in that AI's
  own names; otherwise 400 with a plain message ("Codex has no model \"opus\". Pick one of: ...") and nothing is
  written. A teammate saved with no AI gets the gallery's (below). A save that names another AI than the teammate had and
  no model sets the model to that AI's default and keeps the closest effort it offers (Claude `max` becomes Codex
  `xhigh`, Codex `ultra` becomes Claude `max`; a tie goes to the lower level), and marks `providerPicked` unless the
  request says otherwise. `@main` keeps no AI: it is the host ticket's own session. A save that keeps the AI while it
  lists no models (signed out, not probed yet) keeps the stored model and checks only a model the save changes. Claude
  also takes a full `claude-...` model id.
- **Gallery prompt**: a teammate saved with its gallery entry's prompt word for word keeps `galleryPrompt` (that
  prompt's fingerprint) and, on read, gets the entry's prompt as this version of the board has it; a save with words
  of the user's own drops it. Renaming an old changed built-in sets its `gallery` to the old name.
- **Older files**: entries load as before (an unknown `provider` or `addedBy` reads as none). A teammate with no AI is
  read as Claude when its model is a Claude one (`opus`, `sonnet`, `claude-...`) and Claude can run, otherwise it follows
  the gallery rule with that AI's default model and the closest effort; nothing is written back. A built-in the user
  changed (an override at board or global level) is the user's own teammate: it shows in the list with `builtin: false`
  and `gallery` set to its name.
- **`huddleProvider`** (board setting): empty or missing now means the first AI that can run (Claude when none can);
  `provider::choice::huddle_ai`, `RunLoop::huddle_ai`.

`GET /teammate-gallery`: every built-in teammate except `main` (QA lead and Blast radius included), with this board's
default AI: Claude when Claude can run, else the first AI that can (Claude when none can); its default model (the one
the AI marks as its default, null when it marks none) and that model's default effort. `reason` says why in one line
("because Claude is signed in", "because this board only has Codex", "because Claude is at its usage limit");
`standIn`/`standInText` say which AI is used in huddles when that AI can't run (the board's `huddleProvider` when it is
another AI that can run, else the next AI that can; null and "no other AI here can stand in" when none). `have` is the
user's teammate made from that entry (`{name, scope}`, so the screen opens it), else null. `ais` lists every AI with
`canRun`, `why`, `atLimit`, `resetAt`, its `models` (`{id, label, efforts, default, defaultEffort}`) and `efforts` (its
effort names for a model it doesn't list), so the editor can mirror the save rules. A model's `label` is in one plain
form for every AI ("GPT-6.3 Astra", whatever the AI's own list wrote). An entry's `about` is its short plain line for
lists; a teammate whose prompt is still its gallery entry's shows the same line in the Team list (else the first
sentence of its prompt). A new teammate saved with the AI new ones get (the gallery's) is not picked by hand.

```json
{ "default": { "provider": "claude", "model": null, "effort": null, "reason": "because Claude is signed in",
               "standIn": "codex", "standInText": "When Claude can't run, uses Codex in huddles." },
  "ais": [ { "id": "claude", "name": "Claude", "canRun": true, "ready": true, "why": null, "atLimit": false, "resetAt": null,
             "models": [ { "id": "opus", "label": "Opus 5.5", "efforts": ["low", "medium", "high", "xhigh", "max"], "default": false, "defaultEffort": null } ],
             "efforts": ["low", "medium", "high", "xhigh", "max"] } ],
  "entries": [ { "name": "designer", "prompt": "Make the design changes ...", "about": "Makes the screen changes and checks them",
                 "avatar": { "animal": "panda", "tile": "violet" }, "mode": "tagged", "workspace": "own", "lead": false, "canEdit": true,
                 "provider": "claude", "model": null, "effort": null, "reason": "because Claude is signed in",
                 "standIn": "codex", "standInText": "When Claude can't run, uses Codex in huddles.", "have": null } ] }
```

`POST /teammate-gallery/:name` adds a teammate from that entry: name, prompt, mode, workspace, lead and canEdit from
the entry, the default AI, model and effort above, `providerPicked: false`, `gallery: <entry>`. It goes to this board
unless `scope` is `global`. A taken name (any teammate the user has, `main`, `you`, `all`, `system`, `current`) gets a
suffix: `designer-2`, `designer-3`. The reply says where it went for the Undo toast; Undo is a plain
`DELETE /huddle-presets/:name?scope=<scope>`. The entry's `avatar` is a suggested look; the screen saves it with
`PUT /api/avatars/:name` if it wants it.

```json
{ "teammate": { "name": "designer-2", "prompt": "...", "provider": "codex", "model": "gpt-6.1-sol", "effort": "medium",
                "providerPicked": false, "gallery": "designer", "mode": "tagged", "workspace": "own", "lead": false,
                "canEdit": true, "addedBy": null, "addedAt": null, "source": "board", "base": "builtin", "builtin": false,
                "about": "Makes the screen changes and checks them" },
  "scope": "board", "where": "this board" }
```

### Squads: seats name teammates

A squad's roster names teammates only: `preset` is a teammate name or a gallery entry, plus how the seat joins
(`handle`, `count`, `focus`, `mode`, `lead`, `host`, `canEdit`, `workspace`, `prompt`). No model, AI or effort per
seat: each teammate runs on its own. An old seat `model` is dropped when a squad is saved and ignored when a huddle
starts (start_huddle, propose_huddle, propose_squad and huddle_add_participant accept it and do nothing with it).
`teammate` (optional) pins the teammate that fills the seat.

Who fills a seat (`Team::fill_roster`, `team/seats.rs`), when a huddle starts or a participant is added:
1. the `teammate` pin, when the user still has that teammate;
2. a gallery entry (e.g. `designer`): the user's teammate made from it (`gallery` link, or its own name when it has
   none); with several, the one edited last (`updatedAt`, stamped by every save and rename);
3. any other name: the user's teammate of that name.
A gallery entry the board has no teammate for is **added from the gallery** first: saved to this board with the
gallery's AI rule (Claude when it can run, else the first AI that can) and that AI's default model and effort,
`gallery: <entry>`, `addedBy: "squad"`. The huddle gets one system line per AI, e.g. `Added @reviewer, @qa and
@qa-lead from the gallery, on Codex.`, and the host ticket one note with the same words plus where it went. The
participant's `preset` is the teammate that fills the seat and its handle comes from that name unless the seat gives
a `handle`. A seat with a role and a prompt and no teammate is a one-off seat (it runs on the gallery's AI); a
`Reviewer:` name that is neither a teammate nor a gallery entry runs as such a one-off seat of that role.

`GET /huddle-templates` adds `fill` to every seat, for the start form:

```json
{ "preset": "designer",
  "fill": { "state": "teammate", "teammate": "pixel", "inPlaceOf": "designer", "choices": ["pixel", "designer"] } }
```

`state`: `teammate` (filled by `teammate`), `gallery` (added from the gallery at start; `gallery` names the entry),
`missing` (no teammate or entry of that name; a start refuses it) or `one-off`. `inPlaceOf`: the gallery entry when a
teammate of another name fills it ("in place of Designer"), else null. `choices`: the user's teammates made from that
entry, edited last first. **Swap**: the start form sends the squad's roster back in `POST /huddles` (`squad` plus
`roster`) with `teammate` set on the swapped seat; the squad itself is unchanged. `fill` is never saved (it is
dropped from a squad PUT or POST).

## Huddles

Prefix `/api/profiles/:slug/huddles`. The caller is never taken from the body: `x-ckanban-run` plus
`x-ckanban-huddle-agent` identify a participant, no header means the user (`@you`). `:hid` is resolved by
`Huddles.identify` (`HuddleError` 404/403 when unknown or not allowed). "User only" in this table means: refused with
403 when `x-ckanban-run` or `x-ckanban-huddle-agent` is present (no Origin or browser check here). A remote agent's
board call (`x-ckanban-agent`) is refused on every huddle route (403), so it never speaks as `@you`. Returned huddles
are `HuddleView` (huddle.ts); participant objects never include their `token`.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| POST | `/huddles/auto` | `{reason, trigger: "user", squad?\|template?, roster?, maxCostUsd?, topic?}` from a reply to the user in the host ticket's chat | 201 `{waiting, template, huddle}` | 403, `HuddleError` |
| GET | `/huddles` | query `ticket?`, `open=1` | 200 huddle list (`listSliced`) | |
| POST | `/huddles` | `{ticketId, roster?, squad?\|template?, maxParticipants?, maxCostUsd?, topic?\|question?, ownerHosts?, only?, waitUntil?, confirmParallel?}`; user only; see "Huddles: a meeting called from a desk" | 201 `HuddleView` | 403, 400 no ticketId, 409 with `confirm: "run-active"` (UI source only), `HuddleError` |
| GET | `/huddles/:hid` | query `before?`, `since?`, `limit?` | 200 `{huddle, you, result?, ...messages page}` (`result`: the merged list, on the newest page only) | `HuddleError` |
| POST | `/huddles/:hid/messages` | `{text, kind?: "finding", status?, reason?, lessons?}` | 201 posted message | `HuddleError` |
| PUT | `/huddles/:hid/brief` | `{text}` | 200 `HuddleView` | `HuddleError` |
| POST | `/huddles/:hid/status` | `{status, reason?, lessons?}` | 200 the caller's participant | `HuddleError` |
| POST | `/huddles/:hid/close-request` | `{reason?}` | 200 `HuddleView` | `HuddleError` |
| POST | `/huddles/:hid/participants` | participants to add | 201 `{added, huddle}` | `HuddleError` |
| PATCH | `/huddles/:hid/participants/:handle` | `{mode}` | 200 `HuddleView` | `HuddleError` |
| POST | `/huddles/:hid/participants/:handle/stop` | user only | 200 `HuddleView` | 403 |
| POST | `/huddles/:hid/participants/:handle/restart` | user only | 200 `HuddleView` | 403 |
| POST | `/huddles/:hid/participants/:handle/allow-changes` | | 200 the participant | `HuddleError` |
| GET | `/huddles/:hid/participants/:handle/session` | query `before?`, `since?`, `limit?`; user only | 200 `participantSession()` page | 403 |
| GET | `/huddles/:hid/participants/:handle/session/tool/:toolId` | user only | 200 tool detail | 403, 404 |
| POST | `/huddles/:hid/participants/:handle/session/reveal` | user only | 200 `{ok: true, file}` (shown in Finder) | 403, 404 no transcript |
| POST | `/huddles/:hid/stop` | user only | 200 `HuddleView` | 403 |
| POST | `/huddles/:hid/resume` | `{addBudgetUsd?}`; user only | 200 `HuddleView` | 403 |
| POST | `/huddles/:hid/close` | user only | 200 `HuddleView` | 403 |
| POST | `/huddles/:hid/keep-open` | user only | 200 `HuddleView` | 403, 409 closed |
| POST | `/huddles/:hid/seen` | `{seq}`; user only | 200 `HuddleView` | 403 |
| POST | `/huddles/:hid/teammates` | proposed teammate | 201 proposal | `HuddleError` |
| POST | `/huddles/:hid/squads` | proposed squad | 201 proposal | `HuddleError` |
| POST | `/huddles/:hid/generic-squad` | user only | 200 `{proposal, error, setup, costUsd}` | 403 |
| PATCH | `/huddles/:hid/learnings/:lid` | `{text?, scope?, target?, replace?}`; user only | 200 learning | 403, 400 invalid JSON |
| POST | `/huddles/:hid/learnings/:lid/save` | same body | 200 result | 403, 400 |
| POST | `/huddles/:hid/learnings/:lid/discard` | user only | 200 result | 403 |
| POST | `/huddles/:hid/invite` | `{ticketId, handle?}` | 201 the new participant | 400 no ticketId, `HuddleError` |
| POST | `/huddles/:hid/hand-ins` | `{summary?}` | 201 hand-in | `HuddleError` |
| POST | `/huddles/:hid/hand-ins/:handle/accept` | `{reason?}` | 200 review result | `HuddleError` |
| POST | `/huddles/:hid/hand-ins/:handle/reject` | `{reason?}` | 200 review result | `HuddleError` |
| POST | `/huddles/:hid/findings` | `{action?: "add"\|"resolve"\|"list", text?, id?}` | 200 findings result | `HuddleError` |

Details the contract tests check (`test/contract/huddle.test.ts`, `huddle-team.test.ts`):
- `:hid` may be `current`: a helper's own huddle, or a run's newest open huddle (preferring one it hosts); the user
  gets 400 `pass a huddle id`. A wrong helper token, or a helper header naming another huddle, is 403.
- `POST /huddles`: 400 no ticketId, bad roster or bad `maxCostUsd`; 404 unknown ticket or squad; 409 the ticket already
  has an open huddle.
- `POST /huddles/auto` keeps its historical path. Only a direct user request in chat outside Planning and Backlog can start a huddle. Supply a reason and a squad or roster. The budget is capped at $100.
- `POST .../status`: 400 for the user, a bad status, blocked without a reason, lessons with a status other than done
  or from a non-helper; 409 the participant was stopped.
- `POST .../close-request`: only @main or a lead (403); 409 until `outputs/huddles/<hid>/summary.md` exists in the host
  ticket's folder. Sets `closeRequest {by, at, reason}` (a trailing full stop dropped) and tags @you. The request also gets `closeAt` (10 minutes later). The board closes
  it then, or later once nothing waits for the user. While `closeAt` is set the view has `closeWaitsFor`: null, or
  what keeps it open ("a hand-in waits for your decision", "a finding is still open", "a learning waits for your
  review", "a message for you is unread", "a teammate is still working", "the huddle is paused").
- `keep-open`: drops `closeAt` and sets `closeRequest.keptOpenAt`; the huddle then waits for the user's Close.
- New work after the ask calls it off: a message posted by the user, or one that tags a helper (not @main) awake,
  drops `closeRequest` (with its `closeAt`) and adds the system line "The ask to close is called off: …". @main or a
  lead asks again (`close-request`) for a new countdown.
- `closeRequest.seq` is the close ask's own message (left out of the host ticket's "Huddle: N for you"). The first
  sweep after `closeAt` that finds the close held sets `closeRequest.heldAt` once. The host ticket's `attention`
  (kind `huddle`) is then "Huddle stays open: <closeWaitsFor>", except when only a helper is still working; nothing
  is raised while the timer counts down or after Keep open. An ask with no timer still raises
  "Huddle asks to close".
- A close by the user (`close`), by the timer, or by a start that closes it adds `{at, ticketId, text, huddleId, file}`
  to the host ticket's `boardNotes` (`file`: the summary, relative to its outputs). The user's and the timer's close
  also send the line to the ticket's Claude when the ticket is idle in Planning or Review.
- Close writes `outputs/huddles/<hid>/summary.md` in the host ticket's folder: the board writes it at once when the
  host can't run (no session yet, or Done), otherwise @main is asked for it.
- Participants: POST by the user, @main or a lead (403 otherwise), 400 bad entry, 409 full; PATCH `{mode}` by the user
  for anyone, a helper only for itself (403), 404 unknown, 400 bad mode; `restart` 409 unless stopped or failed, or
  when the huddle is closed.
- `invite`: the user or @main only (403); 404 unknown ticket; 409 already in it or full. The handle is `<planKey or
  first word of the title>-main`, lower-cased, with `-2`, `-3`... when taken; the invited ticket's run posts as it.
- `seen`: 400 when `seq` isn't a number; the cursor never moves past the last message.
- `POST .../teammates`: helpers only (400 otherwise); 400 invalid or no `why`, or 2 already waiting from this helper;
  201 learning `{id: "l<n>", from, status: "pending", scope: "general", target: "new", teammate}`. Learnings PATCH and
  save: 400 bad scope or a `target` on a teammate or squad proposal; 404 unknown; 409 already saved or discarded;
  saving a teammate with scope `repo` writes the board's presets, `general` the global ones.

### Huddles: a helper's AI (saved, now, fallback, waits and pauses)

Each helper (kind `agent`) in a `HuddleView` has `ai`: what it was saved with, what it runs on now, and its state, so
the running-huddle screen can show "Saved" against "Now" and a status line. The rules (`huddles/seat_ai.rs`, applied in
`huddles/seats.rs` before every helper run):
- On a user start, `ownerHosts: true` turns off automatic assignment of the first squad lead. An explicit row
  `host: true` still wins. An explicit host or `lead: true` defaults to monitor unless the row specifies a mode.
  A lead inherited from a teammate keeps its saved mode even when automatically appointed.
- Each creation roster row can include `huddleEffort`, a string offered by the resolved teammate or one-off
  model (400 for an invalid value). Omit it for normal effort. Every copy uses it for this huddle only, alongside
  optional `role` and `focus` instructions. Squads discard it on save. On a model change or fallback the helper
  uses the closest available effort, or the AI default if none fits. `ai.now` reflects the override and `ai.saved`
  keeps the original settings.
- **Saved** (`ai.saved`, the participant's `savedAi`, set when it joins): the teammate's `provider`, `model`, `effort`
  and `providerPicked` (`from: "teammate"`; seats name teammates only, so a roster entry's own model is ignored); a
  one-off seat gets the gallery's AI (Claude when it can run, else the first AI that can), its model and effort left
  to the board (`from: "gallery"`). A model or
  effort left empty is the board's for that AI (Claude: the board's `model`; Codex: `codexModel`/`codexEffort`...).
  Claude helpers get their effort too (`--effort`).
- **A saved model the AI no longer lists** runs on that AI's default model, with one note: "@qa: Codex no longer lists
  the model "gpt-5", so it runs on Codex GPT-6.1 Sol (its default)."
- **Can't run** = not installed, signed out, at its usage limit (the AI's own meter, or a limit a helper's run hit, until
  its reset), or Claude once the huddle's Claude budget is spent (`claudeCapped`). Then:
  - a gallery default (`saved.picked` false) falls back at once to the board's `huddleProvider` when that can run,
    else the first other AI that can, and stays on it for the rest of the huddle (`state: "fallback"`); its model is
    the board's for that AI, its effort the closest to the saved one. The next huddle starts on the saved AI again.
  - an AI the user picked by hand waits only when it is back within 30 minutes (a known reset): `state: "waiting"`
    until then; otherwise it falls back at once. Either way the huddle gets one alert for @you per seat per huddle
    (`aiAlerted`). A waiting seat falls back as soon as nothing else in the huddle is going on (checked every 30 s), so
    the huddle never stalls on it.
  - no other AI can run: `state: "paused"` until the earliest reset any AI names (none known: it looks again every 15
    minutes); its timer wakes it by itself (a background task; a restart arms it again).
  - a helper whose run hits its limit midway follows the same rules once that run ends; the messages of that turn are
    read again. So does one whose Claude run ends because Claude isn't signed in ("Not logged in · Please run /login"),
    even when the sign-in check still says it is: helper seats then count Claude as signed out for a minute (15
    minutes the second time, doubling to 4 hours while it keeps failing), or until the check sees a change or the user signs in on the board.
  - With several Claude accounts and the one new runs use signed out, a helper's Claude run uses another account that is
    signed in ("switch by itself" on). Ticket runs don't: they keep to the one new runs use.
  - One note line per change, for example "@qa: Codex hit its usage limit. On Claude Opus for the rest of this
    huddle.", "@qa: Codex hit its usage limit. Waiting for it until 14:20 (you picked Codex for @qa); if nothing else
    is going on meanwhile, it carries on with another AI.", "@qa: Claude hit its usage limit, and no other AI can run.
    Paused until 14:20; it carries on by itself then.", "@qa: Codex can run again. Back on Codex GPT-6.1 Sol.". The
    alert adds " @you: heads-up, you picked Codex for @qa by hand." and tags @you. The "can run again" line goes out
    once a run on that AI has worked, and a wait or pause for the same reason says nothing new until then (a Claude
    that keeps ending signed out at each retry gets one note). A fallen-back seat never goes back
    to its saved AI in the same huddle; a run never starts on an AI that can't run.
- **While waiting or paused** the helper's `status` is `paused` (`statusReason` "Codex hit its usage limit; paused
  until 14:20"). Messages to it wait until it carries on; the first tag from each sender gets "@qa is paused (Codex hit
  its usage limit). It reads this at 14:20.". A paused host hands the huddle to @main ("@qa (the host) is paused: ...
  @main runs the huddle again"), and gets it back when it carries on; a paused lead that isn't the host gets "@main:
  @qa (a lead) is paused, so collect the findings until it is back.". The idle watchdog skips a huddle with a waiting
  or paused seat, the huddle isn't `quiet`, and the seat's `idleAt` is set when it carries on (paused time doesn't count).
- **Dollars:** `costUsd`, the ledger and `maxCostUsd` count Claude runs only; a helper on another AI is "on your plan"
  (`ai.onPlan`) and adds none. When Claude reaches the cap while a helper on another AI is still at work (not stopped,
  done or failed), the Claude helpers stop (`status: "stopped"`, `statusReason` "the huddle's budget for Claude is
  spent"), the huddle stays live with `claudeCapped: true` and one note tags @you ("■ Claude reached the $5.00 budget
  ($5.02 spent); stopped @reviewer. @gptqa run on your plan and carry on. @you: resume it with more budget to bring
  the Claude helpers back."); resume clears it. With no such helper the huddle stops at the cap as before.
- **Claude account of the teammate** (`huddles/seat_account.rs`, after the AI is settled on Claude): `ai.saved.account`
  is the teammate's `account` when it joined (null: any). With 2+ accounts, a helper whose teammate picked one runs on
  it (its config folder as `CLAUDE_CONFIG_DIR`). When that account is out of usage (its saved mark or numbers, or a
  limit a helper's run on it hit) or not signed in, the hand-picked rule above applies to the account: it waits only
  when the account is back within 30 minutes and the huddle has something else going on (`state: "waiting"`,
  `aiState.account` the id, same timer and hold as an AI wait; note "@reviewer: Claude account B hit its usage limit.
  Waiting for it until 14:20 (you picked account B for @reviewer); if nothing else is going on meanwhile, it carries on
  with another account.", then "@reviewer: Claude account B can run again. Back on account B."); otherwise it moves to
  another account with usage left at once and stays there for the rest of the huddle (participant `acctFallback
  {from, to, toName, reason, since}`, `ai.state: "fallback"`, `ai.line` "Claude account B hit its usage limit. On
  account A for the rest of this huddle.") with exactly one note "@reviewer: Claude account B hit its usage limit. On
  account A for the rest of this huddle.". No @you alert. With no other account that can run, the run uses the account
  the board's other runs use; when every account is out, Claude itself is at its limit and the AI rules above (paused,
  or another AI) apply. A limit a run on a picked account hits marks only that account (Claude stays able to run on
  the other). A helper on an account other than Chrome's (`chrome` in the accounts file) gets no Claude in Chrome
  (`--no-chrome`, and its prompt says so). Helpers whose teammate picked none run on the account the board's other
  runs use, as before.
- **Which account each seat used:** every participant in a `HuddleView` has `account`: for a helper the Claude account
  its current or last run used (null off Claude or before its first run); for @main (kind `ticket-main`) the one the
  host ticket's last run used (`claudeAccount.id`, null with one account). `ai.now.account` is the helper's `account`
  while it is on Claude, else null.
- The run's AI, model and effort are written to the daemon log ("[huddle] board/h_x @qa runs on codex, model
  gpt-6.1-sol, effort high") and to the participant's `runsOn`.
- **Each helper message keeps its AI:** a message (not a system line) from a seat with a `runsOn` carries `provider`
  and `model` (null: that AI's default model) from it, as they were when it was posted, so the screen's byline ("on
  Claude Opus") is right on any page of the feed. Messages from before this, and from @main and @you, have neither.

`participants[i].ai` (agents only): `{saved: {provider, model, effort, picked, from, account}, now: {provider, model, effort, account},
state: "saved"|"fallback"|"waiting"|"paused", until, reason, line, onPlan, newFromGallery}`. `now` is `runsOn` (before
the first run: the saved choice); `line` is the status line for the screen (null when on its saved AI);
`newFromGallery` is true when its teammate was added from the gallery by itself just before it joined (`galleryNew`).
A running huddle with one fallen-back, one waiting and one paused seat (other fields left out):

```json
{
  "status": "live", "maxCostUsd": 20, "claudeCapped": false,
  "participants": [
    { "handle": "qa", "kind": "agent", "status": "working", "provider": "claude",
      "ai": { "saved": { "provider": "codex", "model": "gpt-6.1-sol", "effort": "high", "picked": false, "from": "teammate" },
              "now": { "provider": "claude", "model": "opus", "effort": "high" },
              "state": "fallback", "until": null, "reason": "Codex hit its usage limit",
              "line": "Codex hit its usage limit. On Claude for the rest of this huddle.", "onPlan": false, "newFromGallery": true } },
    { "handle": "security", "kind": "agent", "status": "paused", "statusReason": "Codex hit its usage limit; waiting for it until 14:20",
      "ai": { "saved": { "provider": "codex", "model": null, "effort": "xhigh", "picked": true, "from": "teammate" },
              "now": { "provider": "codex", "model": null, "effort": "xhigh" },
              "state": "waiting", "until": "2026-12-16T06:20:00.000Z", "reason": "Codex hit its usage limit",
              "line": "Codex hit its usage limit. Waiting for it until 14:20.", "onPlan": true, "newFromGallery": false, "meeting": false } },
    { "handle": "qa-lead", "kind": "agent", "status": "paused", "statusReason": "Claude hit its usage limit; paused until 14:45",
      "ai": { "saved": { "provider": "claude", "model": null, "effort": "high", "picked": false, "from": "gallery" },
              "now": { "provider": "claude", "model": null, "effort": "high" },
              "state": "paused", "until": "2026-12-16T06:45:00.000Z", "reason": "Claude hit its usage limit",
              "line": "Claude hit its usage limit. Paused until 14:45.", "onPlan": false, "newFromGallery": false, "meeting": false } }
  ]
}
```

Checked by `test/contract/huddle-seat-ai.test.ts` (a Codex helper on its GPT model and effort, a Claude helper's
effort, the Claude-only cap, a gallery default and a hand-picked seat falling back, a paused host with @main, the
wake after the reset) and the unit tests in `seat_ai.rs` (waits, the stall rule, pauses, model notes).

### Huddles: a meeting called from a desk

A meeting is a huddle the user starts from a ticket's desk. Code: `huddles/meeting.rs`. Chat requests
(`POST /huddles/auto`) never take the start options below; `only` and `waitUntil` are read from the user's own
`POST /huddles` only.

**Who can come: `GET /api/profiles/:slug/tickets/:id/meeting/options`** (same gates as the other huddle reads; starts
nothing and adds nobody). 404 for an unknown ticket.

```json
GET /api/profiles/b/tickets/t_1/meeting/options
200 {
  "ticketId": "t_1",
  "open": null,
  "squads": [
    { "name": "plan-review", "label": "Plan review", "purpose": "Checks the plan before any work starts",
      "of": 3, "canCome": 2, "allAt": "2026-12-17T08:00:00.000Z",
      "credit": { "fiveHourPct": 9, "estimate": true }, "creditNow": { "fiveHourPct": 6, "estimate": true },
      "people": [
        { "handle": "qa-lead", "name": "qa-lead", "ai": "claude", "lead": true, "canCome": true, "restsTill": null,
          "why": null, "credit": { "fiveHourPct": 4, "estimate": true } },
        { "handle": "qa", "name": "qa", "ai": "codex", "lead": false, "canCome": false,
          "restsTill": "2026-12-17T08:00:00.000Z", "why": "Codex hit its usage limit", "credit": null }
      ] }
  ],
  "teammates": [ { "handle": "reader", "name": "reader", "ai": "claude", "lead": false, "canCome": true,
                   "restsTill": null, "why": null, "credit": null } ]
}
```

- `squads`: every squad, with who fills its seats today (`people`), `purpose` (one plain line: built-in squads have
  their own, others the first sentence of their description) and how many of them can come now (`canCome` of `of`).
  `teammates`: the user's own, to pick by hand. `open`: the ticket's open meeting `{id, waitUntil}` (one at a time).
- `canCome`: the teammate's own AI (and the Claude account picked for it) can run now. At run time a seat may still
  move to another AI as before ("Huddles: a helper's AI"). `restsTill`: when it can come again; null when it can, or
  when nobody knows (`why` says it: "Codex isn't signed in"). `allAt`: when all of them can come; null when they all can
  now or one of them has no known time.
- `credit`: about how much of Claude's 5-hour credit it would use, an estimate from what these teammates cost in their
  last 10 meetings on this board. null: no history yet, or its AI isn't Claude. `creditNow`: only those who can come.

**Starting:** `POST /huddles` with `question` (the same as `topic`) and at most one of:
- `only: ["reader", "qa"]`: these go in now (a seat's handle or its teammate's name, `@` allowed). The others of the
  roster or squad stay out: `leftOut: [{handle, name, restsTill, why}]` on the huddle, one line in it ("Went ahead
  without @qa, who rests till 16:00."), and the helpers are told not to wait for them. 400: empty, or a name that isn't
  in the meeting.
- `waitUntil: "2026-12-17T08:00:00Z"` (use `allAt`): the huddle is made at once with `waitUntil` set and every helper
  paused (`ai.meeting: true`, no runs), and starts by itself at that time. When someone's credit is known to come back
  later than that it waits on and `waitUntil` moves; someone with no known time holds nothing back. A time already
  past starts at once. 400: not a time, or more than 8 days ahead. It survives a board restart. **Calling it off** is
  `POST /huddles/:hid/close`: `cancelledAt` is set, no summary is written, nobody ran. It counts as the ticket's open
  huddle, and doesn't hold up the ticket's own start.
- Both at once: 400.

```json
POST /api/profiles/b/huddles  {"ticketId": "t_1", "template": "plan-review", "question": "Is step 2 safe?", "only": ["qa-lead"]}
201 { "id": "h_x", "status": "live", "topic": "Is step 2 safe?",
      "leftOut": [{ "handle": "qa", "name": "qa", "restsTill": "2026-12-17T08:00:00.000Z", "why": "Codex hit its usage limit" }],
      "progress": { "done": 0, "total": 1, "line": "0 of 1 done" }, "participants": [ ... ] }

POST /api/profiles/b/huddles  {"ticketId": "t_1", "template": "plan-review", "waitUntil": "2026-12-17T08:00:00Z"}
201 { "id": "h_y", "status": "live", "waitUntil": "2026-12-17T08:00:00.000Z",
      "progress": { "done": 0, "total": 3, "line": "Starts at 16:00, when everyone can come" }, "participants": [ ... ] }
```

**While it runs:** every `HuddleView` has `progress {done, total, line}` ("4 of 6 done"; helpers only, one the user
stopped isn't counted), and each helper has `doing`, a few words ("Reading a.rs", "Found 3 things", "Rests till
16:00", "Waits for the others"; null once the huddle is closed) and `gone`: its teammate was deleted. A meeting goes on
when that happens: the seat keeps its name, its prompt and what it found, and shows as gone. A renamed teammate isn't
gone.

**At the end:** `GET /huddles/:hid` has `result`, one numbered list without repeats, each line with who found it:

```json
"result": { "summary": "huddles/h_x/summary.md", "items": [
  { "n": 1, "level": "must", "text": "src/a.ts:3 - going back skips page 2 - reset it", "by": ["reviewer", "qa"] },
  { "n": 2, "level": null, "text": "Keep the old name", "by": ["reviewer"] } ] }
```

- null until the huddle ended, every helper is done or a summary exists, and for one called off. `level`: `must`,
  `should`, `could`, or null (an answer to a question has no tag). Only the newest page has `result` (not `before`).
- It is read from the summary's `## Findings` part. Whoever writes the summary (the host, else @main) is asked for
  exactly that: one list, the most important first, each thing once, ending in `(found by @a and @b)`, "None." when
  there is nothing (`prompts/huddle.rs` `MERGED_LIST_RULE`; change it and the reader together). Without one, the
  pinned findings, then the helpers' own lines that start with a MUST, SHOULD or COULD tag; the same place and mostly
  the same words make one line with both names. Two reviewers on different AIs are just two names.

**Twins are gone.** Earlier versions could add a "twin" of a reviewer on another AI. The route is gone (404), a board's
saved `twinReviewers` is ignored, and `twinOf` on a saved teammate is kept in its file but not read: that teammate is
an ordinary one. Old huddles with a twin open as before, its seat is a helper like any other (the view leaves out
`twinOf`), and the old summary headings (`### Both found: @a and @b`, `### Only @a`) are read into `result` as one list.

Checked by `test/contract/huddle-meeting.test.ts` (all of the above, a board restart while one waits, an old meeting with
a twin and a plan review from start to finish) and the unit tests in `meeting.rs`.

## Tickets: list, create, read, change, delete

Prefix `/api/profiles/:slug/tickets`. Ticket ids look like `t_...`. A route with `:id` answers
`404 {"error":"ticket <id> not found"}` first.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/tickets` | query `scope`, see below | 200 | 400 bad scope or status |
| POST | `/tickets` | see below | 201 `TicketView` plus `gather?`, `planPaused?`, `note?` | 400, 403, 409 |
| GET | `/tickets/:id` | | 200 `TicketView` | 404 |
| PATCH | `/tickets/:id` | see below | 200 `TicketView` (plus `selfMove` for a self move) | 400, 403, 409 (with `confirm` for UI source) |
| DELETE | `/tickets/:id` | optional `cancelJobs` (query, or JSON body `{ "cancelJobs": ... }`) | 204; with `cancelJobs`: 200 `{ cancelledJobs: [job view] }` | 400 bad `cancelJobs`, a job id that is no job on the board, or `cancelJobs` in both the query and the body (nothing deleted), 403 from a run (except a main ticket deleting its own tool ticket), 409 merge running or delete failed |

**GET scopes.**
- none: every ticket as a JSON array of `TicketView` (old clients).
- `scope=count`: `countScope()` counts per column.
- `scope=list`: query `status?` (one of `STATUSES`), `tool=1`, `q`, `tags` (comma list), `limit`, `after`; 200
  `listScope()` page with `tickets: TicketView[]`. Without `status` only open tickets; tool tickets (tasks without a
  card) only with `tool=1`.
- `scope=board`: query `done` (how many Done), `ids` (comma list), `after`.
- `scope=done`: query `offset`, `limit` (default `DONE_PAGE`), `after`.
- `scope=search`: query `q`, `tags`; searches Done tickets only.
- `scope=ids`: query `ids`.
- board, done, search and ids answer `{tickets: TicketView[], doneTotal, doneHead?}`.

**DELETE and waiting jobs.** A delete (one ticket, a bulk delete of many, a main ticket with its tool tickets, the
confirm of a `propose_delete` card) leaves the one-time jobs those tickets scheduled `scheduled`: they run at their
time (see "Jobs"). To find them first: GET `/jobs?scheduledBy=<ids>`. To cancel some on purpose, send `cancelJobs`:
`true` / `"all"` (every waiting job the deleted tickets scheduled) or a list of job ids (JSON array, or comma-separated
in the query). A list may be a card's whole list over several tickets, sent with each ticket's DELETE: each delete
cancels only the listed jobs that are waiting jobs of the tickets it deletes and leaves the rest alone (another
ticket's job, one that already ran), so a delete never cancels another ticket's job. Only an id that is no job on
the board refuses the whole delete (400, nothing deleted). Each cancelled job is saved `cancelled` with `result.message` "cancelled because you
chose to when deleting \"<ticket title>\"" ("its main ticket chose to" with `changedBy` when a main ticket's run deletes
its tool ticket). A command job whose ticket was deleted and that fails sends the user a notification like a failed run (every channel that is on: the Mac, phone push, a JSON address; only while "failed" alerts are on; a tap opens the board), since there is no ticket to comment on. Without `cancelJobs` nothing is cancelled. A `propose_delete` card's chat entry is `deletion: { ids,
reason, cancelJobs? }`: `cancelJobs` (true or job ids) only when Claude proposed cancelling them too; the card looks
up the waiting jobs itself and only the user's click cancels anything.

**POST body.** `title` (required), `body`, `status` (one of `STATUSES`, default `backlog`), `mode` (`auto` or
`interview`, default interview), `parentId`, `planKey`, `dependsOn: string[]`, `needs: string[]`, `tags: string[]`,
`partOf`, `kind` (`TICKET_KINDS`), `provider` (see "Which AI" below), `model`, `effort`, `main: boolean` (the user's own new ticket, with no run header, `parentId`, `partOf` or `sessionId`, is a main ticket even with `main: false`), `gather: {id, group}[]` (only with
`main: true`), `newGroup`, `sessionId` (link an existing Claude session). Rules: `main: true` from a run
needs a run answering the user's typed message (else 403) and refuses `parentId` and `sessionId` (400). A main
ticket's (or tool group's) run adds tool tickets to its own family (400 unknown dependency). A plain ticket's own
active work run or chat reply (in no feature) that makes a ticket `partOf` its own ticket makes that ticket a main
ticket first (`main: true`, a note on it), so the new one is its tool ticket too; at start-up, unfinished cards made that
way before (`partOfVia: chat`, a "Created by the run of" note, Ready to Review) become its tool tickets the same way. `parentId` from anyone
else is 400: planned tickets are retired. From a run, an unsuitable
`partOf` is replaced and explained in `note`. Starting statuses from another ticket's run are checked for loops (409).

**Which AI.** `provider` is `"claude"`, `"codex"`, `"gemini"`, `"grok"`, or null/`""`/missing (inherit); anything else 400 `"x" is not an AI.
Use "claude", "codex", "gemini" or "grok".`. A ticket's AI resolves as: the AI of the conversation it already has
(`conversationProvider`, else claude when a conversation started before the field existed), else its own `provider`,
else (tool tickets) its kind's `taskModels` row `provider`, else its main ticket's, else the board's `provider`, else
claude (`Tickets::provider_of`). On a board with neither a `provider` nor a default teammate, where Claude isn't set up
and another AI is, a ticket nobody picked an AI for gets that AI instead (`ai_before_setup`). A new tool ticket gets the AI of whoever does it written as `provider`, with a model
and effort (see "Who does tasks"). `model` and `effort` are checked against the
ticket's AI (a Codex ticket takes Codex model ids and the efforts none to ultra, a Gemini or Grok ticket its AI's ids and low to xhigh; a
Claude ticket refuses them). A run
saves `conversationProvider` when it starts the ticket's first conversation (a Planning chat counts) and, for an AI
that picks its own conversation ids, its id as `sessionId` at the first event that names it. A PATCH that changes the
AI once a conversation exists (setting `provider`, or null when the inherited AI differs) hands the ticket off (see
"Hand-off to another AI"): 409 `Claude is working on this ticket right now: stop it first, then hand it to Codex.`
while it runs, 409 when the new AI isn't set up or is at its limit (the words of `POST /handoff`). A settings
save leaves the ticket idle even after a usage limit. A running or stopping ticket also refuses model, effort
and ultracode changes with 409. Setting the same AI
again is fine. From a run or huddle `provider` is 403 (a run never changes its own AI). A ticket whose AI the board has
no code for yet ends its run at once as `failed` with `Codex is not available on this board yet. ...`.

**Hand-off to another AI.** One AI can't carry on another's chat, so a ticket whose chat is with one AI goes on with
another in a new chat, and the old chat stays on the ticket. `POST /handoff {provider}` (user only) or a PATCH of
`provider` (above) does it in one write: `provider` and `conversationProvider` become the new AI; a new `sessionId`
with `sessionStarted: false`, `refineStarted: false`, `freshSession: true`; the old session appended to
`earlierSessions` as `{sessionId, endedAt, provider: <old AI>, handoff: {from, to, at, reason: "limit"|"choice",
summaryFile: "handoff-<n>.md"}}` (`<n>` its index in `earlierSessions`); `handoffPending: true`; a limit pause cleared
(`error` and `limit` null, `outcome` stopped on save or null on immediate start, so no automatic continue for the old AI; when the old AI's limit resets the ticket
stays on the new one); a `model` or `effort` the new AI doesn't take set to null (its default), `ultracode` null
for an AI other than Claude; a note `Handed off from Claude to Codex (Claude's usage limit): ...`. Its `reason` is
`limit` when the ticket was paused at its usage limit, else `choice`.
- The summary (`handoff-<n>.md` in the ticket's folder, at most 2,000 words and 16,000 characters, each part capped first; at most 64 KiB of `status.md` is read) is built from the
  ticket only, never from a transcript: a hand-off line, title, goal (description, 400 words), last result (the
  newest AI comment that isn't a board note, a limit note or a hand-off note, 350), `outputs/status.md` (500), what is left (the card's `runNote`,
  open tasks of a main ticket, at most 15), what the old AI had that the new one lacks (Claude in Chrome when
  `chrome_why` is set, the claude.ai connectors when `usedConnections`), and the changed files (the ticket's copy of
  the folder against its base, names only; without a copy the files its runs edited; at most 60 listed).
- The new chat's first prompt (any kind of run: a chat reply, a work run, a Planning turn) ends with the summary while
  `handoffPending` is set; the run that starts the new chat clears it (null).
- `usedConnections: true` is written the first time a run calls a claude.ai connector tool (`mcp__claude_ai_*`).
- The old chat in the conversation view: see `GET /conversation` (one `handoff` entry, `?earlier=<n>`). Chat
  search, tool and subagent details still read it.

**The desk.** Every ticket view (lists, events and the full view) carries `desk`, built from memory only (rust
`index/desk.rs`; no file is read): `{who, state, for?, restsTill?, byItself?, step?, steps?, doing?, since?, visiting?,
meeting?, held?, heldForVisitors?, undo?}`. `who` is the handle of the teammate at the desk: the ticket's own (`teammate`, by its
name now after a rename), else its AI's own teammate, else the board's default; the AI's id on a board without
teammates. `state`, first match wins: `working` (its run is on; `step`/`steps`/`doing` from the run's plan, the step marked
doing, else the first not done), `empty` (no AI is signed in: `waitsForAi.nobody`; `who` is null and `for` says who sits there once one is), `meeting` (it
hosts a huddle still going: `meeting: {id, done, total}` helpers), `back` (rest over, the start is due), `pick`
(resting and nobody starts it by itself: automatic continue off or used up), `rest` (at its usage limit or waiting to
start: `restsTill`, `byItself: true`), `done`, `need` (it waits for the user: questions, blocked, failed, Review),
`idle`. A Done ticket carries only `who` and `state`. `visiting`: visitors (chat guests) answering now; `held`: the
user's messages kept for it (`queued[].state: "held"`); `heldForVisitors`: messages kept for a visitor at its limit;
`undo: {who, at}` while Undo of the last carry on is offered. The full view (`GET /tickets/:id`) adds `been: [{who,
kind: "desk"|"visit", from, to, restsTill?}]`, oldest first (`to` null: still here). In lists (`GET /tickets`) each
`guestTurns` stub is short: `{id, key, kind, ai, teammate?, avatar?, status, at, startedAt?, endedAt?, notePending?,
hasAnswer?, restsTill?, cut: true}` (the text and answer come from `GET .../guests`). At start the board marks `cut`
any visitor turn an earlier daemon left `working` or `queued` (one that was killed), so no card shows a visitor nobody
runs.

**A message to a resting teammate waits.** While a ticket rests (`outcome: "limit"` with a limit that hasn't reset a
minute ago, or `waitsForAi` in Ready) a message the user sends (typed, a form's answer, an outside chat) is kept in
`queued` with `state: "held"` (202, nothing starts) and survives a restart. It is read once, when the rest ends:
the reset (the automatic continue, which then sends the first held message as its prompt with a hidden note to carry
the cut-off work on, the rest in the same run, and no "continue"), `POST desk/try-now` (also `POST queued/:id`, the
banner's Continue now), another Claude account with usage left, or someone who carries on (the new one gets them
after the summary). A held message turns the automatic continue on (`limit.autoFor`: put back when the last one is
taken back); so does a message of the user's that the cut-off run never read. It is edited (`PATCH queued/:id`) and taken back (`DELETE queued/:id`) like a queued one; a move of the
card by hand (not to Ready) makes it `unsent`. Any other run that takes the ticket over takes the held messages along;
a run the limit cuts off puts the ones it never read back to `held`. Other senders keep their rules at a resting
desk: another ticket's message and a planner's start a reply at once as before (it hits the limit again if the AI is
still out); a follow-up isn't due while the limit waits; a huddle's wake starts the run, which takes the held messages
along; an automation's item waits in `queued` as before.

**A message to a visitor who rests.** A chat guest whose AI is signed in but at its usage limit doesn't fail: its turn
is kept with `status: "held"`, `restsTill` (when known) and its words (`fullText` too when longer than 4,000
characters), survives a restart and the 30-turn cut, and runs once that AI can run again (the limit watcher, every
30 s). A turn the limit cuts off before it answered or changed a file is held again (`cutOff: true`): it waits for
the reset its AI named (30 minutes when it named none), whatever the meters say. A guest pinned to a Claude account at
its limit waits too. At most 3 held per guest (429 past that). `PATCH`/`DELETE`/`POST queued/:turnId` edit, take back and send it now; one that was sent meanwhile is a
409 (`this message was already sent to @codex`), and one changed before it goes out is sent with its new words. After a
restart it waits for its `restsTill` until the AI's meter is known again. An AI that isn't installed or signed in still
fails at once.

**Carry on and undo.** Every change of who sits at the desk is one hand-off (`runloop/handoff.rs`): a new
conversation that starts with the summary, the old chat kept in `earlierSessions` (`handoff.fromTeammate`,
`handoff.toTeammate` when a teammate sat there), also between two teammates on the same AI. The summary names the
plan's steps and the one it stopped at (`## <who>'s plan`, `[stopped here]`). `teammate`, `teammateAt`
(now), `teammatePrompt`, `provider`, `model`, `effort` and `accountPin` come from the new one, in the same write; an AI's
own teammate leaves only `provider` (the ticket finds it by its AI, also after a rename). `POST /handoff` and a PATCH
of `provider` hand the ticket to the AI by its own name (its teammate fields cleared; a model or effort the new AI
takes stays). The old values are kept in `deskUndo` (hidden from views; `desk.undo` shows it) until the user's next
message, a move by hand or another carry on. A waiting message the user changes or takes back is changed or gone there too. Undo stops the new one's run first if it works (waits up to a minute),
then puts back who sat there, their conversation, the wait they were in and their plan; the messages that waited (and
any the new one already read) wait for them again, or, when nobody rested, the user's own become `unsent` and those
from other tickets and the board go out to the one who is back; the new one's chat stays as an earlier session
`{sessionId, endedAt, provider, undone: true, who}`. Files changed meanwhile stay; the answer names them.

**A ticket's teammate.** `POST /tickets` takes `teammate` (a teammate's name or an AI): its AI, model, effort,
instructions and Claude account come with it, with `teammateAt` now (a model or effort the body names wins; another `provider` in the body loses to
the teammate's AI, with any model or effort that AI doesn't know); 404 `There is no teammate
@x on this board.`. A ticket about to start from Ready while its teammate rests (its AI, or its pinned Claude
account, at its usage limit) or while no AI is signed in gets `waitsForAi {..., desk: true, nobody?}` and starts by
itself once it can (Claude on any of its accounts has no meter of its own: its run finds the limit and rests as
before). A resting teammate the user gives another AI carries on at each desk where it rests, on that AI.

**Who does tasks.** When a tool ticket is made (`POST /tickets` from a main ticket's run, `follow-up-work`, a feature's
schedule or automation with nobody picked) a teammate is copied onto it: `teammate`, `teammateAt`, `teammatePrompt`, `provider`,
`model`, `effort` and, when it is pinned to a Claude account, `accountPin`. A later change at the desk or of the
teammate leaves tasks that exist. Who, first match wins:

1. the `teammate` of the call (a name or an AI's id): 404 `There is no teammate @x on this board.`, 400 with a `provider`
   it doesn't run on. A `provider` alone: the board's row or whoever is at the desk when on that AI, else its own teammate;
2. the board's `taskModels[kind]`: its `teammate` (one that is gone: its AI's own), or the own teammate of its `provider`;
3. `kind: "review"`: another teammate than who built the work (the `build` and `fix` tasks it waits for, also through
   other tasks; none: whoever is at the desk) that can work now, a reviewer (made from the gallery's, or named
   `reviewer`, `reviewer-*`) first, then whoever is at the desk, the AIs' own, the others; with a saved model or effort for reviews
   only those on the desk's AI. Nobody else can: step 4, `sameReviewer: true`, a note on the ticket, and its report
   starts its checks with "Reviewed by the same teammate that built it: no other teammate could work.";
4. whoever is at the main ticket's desk now.

Model and effort, each: the call's; else the row's, on the AI it was saved for; else for `build`, `fix` and `test` the
teammate's own (Claude's own teammate: only where lighter than the usual); else the usual: Claude `explore` and `with_you`
sonnet medium, `build`, `fix` and `test` opus medium, `review` fable high, `group` and `round` sonnet low; another AI
the board's setting for it (`codexModel`, `codexEffort`...), else none. A task whose teammate rests waits as a desk does (`waitsForAi.desk`). Setting
`provider` to another AI on a task without a conversation takes the teammate off it.

`PATCH /api/profiles/:slug` `taskModels`: kind → `{model, effort, provider?, teammate?}`, null clears. `teammate` must
exist (400) and is saved with its AI as `provider`, so an older version reads the row; `model` and `effort` are checked
against that AI. `""` for one: the usual; a row with nothing in it, or (except `build`, `fix`, `test`) with today's usual
values, isn't kept. A row equal to the saved one always is. Renaming a teammate renames it here.

**The board's helpers.** The board settings `huddleProvider` and `helperProvider` pick the AI
of its huddle helpers and its short helper answers (side calls); each is an AI id or
null/`""` (saved as null; anything else 400 as above). Null means Claude, except for `huddleProvider`, where it means
the first AI that can run (Claude, Codex, Gemini, Grok; see "Teammates: AI, model and effort"). A huddle helper runs on
its teammate's own AI, model and effort and saves the AI it runs on as the participant's `provider` (see "Huddles: a
helper's AI"); `huddleProvider` is the AI a helper falls back to when its own can't run. The old `frontDeskProvider` (the AI of the
removed Telegram front desk) is ignored when sent; a saved one stays in `profile.json`, unused. `helperProvider`
refuses `"codex"` and
`"grok"` (400: both take outside text, and Codex runs shell commands with the network on even read only, Grok runs
commands without asking); a saved one reads as Claude. A side call on Gemini is one short read-only run with no tools,
on the board's model and effort for it, costing nothing on the board's dollar ledgers. A huddle helper on another AI
shows `stepsNote` in its session view instead of steps, and the model it runs on.

**PATCH body.** Any of: `status`, `title`, `body`, `expectedBody`, `mode`, `order`, `notice: null`, `dependsOn`,
`needs`, `tags`, `suggestedTags`, `parentId: null` (only clearing; lets a task go from its plan: also clears `planKey` and `dependsOn`; unless it still has a `partOf`, it becomes its own work as an unlink does: `tool` and `showOnBoard` null, and `main: true` when it has tasks of its own), `partOf` (id or null), `parentSuggestion: null`,
`showOnBoard`, `pinned`, `skipDoneCheck` (user only), `runCapUsd` (user only), `provider` (user only, see "Which AI"), `model`, `effort`, `ultracode` (user only), `chrome`,
`browsers` (user only), `confirmParallel`, `closeHuddle` (user only; true or false, else 400), `freshChat` (true or false, else 400), `oneSession` (only `true`, else 400).
Notes:
- While a run is working or stopping, PATCH with `provider`, `model`, `effort`, `ultracode`, `chrome` or `browsers` returns 409. Wait for the run to finish pausing before editing.
- `review` and `reviewAnswers` each go alone in the body (else 400). `review` (user only, else 403) is the Changes
  tab's whole list of sent line comments, `{id, path, line, code, text, state, note?}[]` with `state` one of `sent`,
  `fixed`, `open`; at most 50, `id` 1-40 characters and unique, `path` 1-500, `line` a whole number from 1, `code` up to
  500, `text` 1-4000, `note` up to 1000 (else 400); unknown fields are dropped, `[]` or `null` clears it. It is saved
  on the ticket as `review`. `reviewAnswers` (`{id, fixed, note?}[]`, 1-50; from the user or the ticket's own run,
  any other run or a huddle 403) sets each named comment's `state` to `fixed` or `open` and its `note` (an answer
  without a note keeps the old one when the state stays and drops it when the state changes); the answer is
  `TicketView` plus `reviewUnknown` listing ids the ticket's list doesn't hold.
- A move from `planning` or `backlog` to `ready` (any path: this PATCH, a drag, `move_ticket`, the CLI, a chat's own
  move) starts the work in a fresh chat when the planning chat is over 50k tokens (`coldTokens`, else `tokens`, of the
  session summary's `cache`), and keeps it when shorter or unknown. `freshChat` (sent by "Apply & start work") overrides
  that. Fresh: the old session goes to `earlierSessions`, a "Started a fresh chat for the work…" note is written, and
  `freshSession` and `freshFromPlanning` are set until the first work run starts. A ticket whose chat never started is
  left as it is.
- A session the AI can't resume (Claude's session file is gone before the run, or any AI's resume answers that the
  conversation is missing) continues without asking: the old session goes to `earlierSessions` as `{sessionId, endedAt,
  lost: true}`, a note "The earlier session was gone, so <AI> continued in a new one with this chat as context." is
  written, and `freshSession` and `carryChat` are set until the new session starts. Its first prompt carries the old
  chat (that session, and the sessions lost before it) as text from the run log: the last 3 turns in full with tool
  calls as one line, older turns cut to about 500 characters, linked photos and files as paths, at most about 15k
  tokens (newest turns kept, the number left out said). A raw first message (a follow-up, a huddle's) carries it
  too. When the new session starts after a prompt that carried text, the `earlierSessions` entry gets `carried: true`.
  The conversation's board note after a lost session reads "New session from here: the earlier one was gone, so the AI
  got the messages above as text." once `carried`, else "New session from here: the earlier one was gone." "Start
  fresh chat" and auto fresh never carry the chat. A lost session's summary (built from the run log) has `cache: null`,
  so no old-chat note and no auto fresh. A ticket's chat shows every session of its run log only when none of its
  listed sessions can be read and its current session isn't a fresh, unstarted one (after a rewind to the first
  message or a fresh chat it stays empty). Quick chats do the same with their own `earlierSessions` and `carryChat` (no ticket note;
  the conversation shows the earlier conversations first, each followed by that board note).
- An active run or chat (matching board and ticket, no huddle header) can combine edits and any valid column
  without a user message. Use `addTags` to extend the tags or `tags` to replace them. The reply includes the
  edited ticket and, for moves, `selfMove`. The column changes after the reply ends, unless stopped or superseded.
  As with a card move, In Progress queues work through Ready. Start checks still apply.
- `oneSession: true` (a small job runs as one session; only a main ticket with no tickets in its family that isn't
  part of another feature). From the user it goes with `status: "ready"` (else 400; a proposal card's start sends
  it): when that move starts the work from Planning or Backlog, before the status is written the ticket gets
  `main: false`, `plan`, `statusAt`, `startSha` and `oneSessionAsked` cleared, the board's `mainModel` and `effort`
  written when it has no `model`/`effort` of its own, `oneSessionStart: true`, and the chat note "Small job: this
  ticket now runs as one session and does the work itself, without tasks."; refused (it has tasks, isn't a main
  ticket, is a sub-feature), a "Couldn't run it as one session: …" note is written and the move goes on. A move that
  doesn't start the work from Planning or Backlog switches nothing and writes "Couldn't run it as one session: it
  switches only when its work starts from Planning or Backlog.". From the ticket's own run it must be alone in the
  body: 200 `TicketView` plus `oneSession: "requested"` (409 with the reason when the ticket has tasks, isn't a main
  ticket, is a sub-feature or the run is a Planning chat). The request is saved on the ticket as
  `oneSessionAsked: true`; when the run ends the same switch happens and the ticket moves to `ready`, so a work run
  continues the same session and copy. A run that was stopped or whose card was moved drops it with a chat note
  ("Didn't switch to one session: …"); a refused switch drops it with the refusal note; a daemon that stops first
  keeps it, and the next start switches the ticket in recovery (note "The board restarted before the switch…") and
  moves it to `ready`. Any other run or a huddle: 403. The first run with `oneSessionStart` gets the one-session line:
  a work run after the plain first-run prompt (even in an existing session), an act chat reply with the plain rules
  for where it works and how it lands; the mark is cleared when that run starts (set again if the session never
  started).
- A run moving another ticket to `done` gets 409 while it runs or has unsaved changes.
- Moving to `ready`/`in_progress` from another status while a live huddle the user started is
  hosted by the ticket, from any path (this PATCH from the UI, another run's `move_ticket`, the ticket's own move):
  - Each live huddle has a state: `working` (a helper mid-turn, a ticket run, an unanswered tag or an open finding),
    `closeRequested` (@main or a lead asked to close, the user didn't press Keep open, and nothing but a waiting
    hand-in keeps the close from happening, see `closeWaitsFor`; working wins over it) or `quiet` (neither),
    and `handInWaiting` (a hand-in with status `waiting`).
  - Every live huddle `closeRequested` with no hand-in waiting: the board closes them (the normal close, note "The
    huddle closed: it had asked to close and the ticket's work started.", summary kept) and the move goes on.
  - Otherwise, from the UI source: 409 `{error, confirm: "huddle-open", huddleId, huddleState, handInWaiting}` for the
    huddle that holds the start most (working, then quiet, then a waiting hand-in); nothing is closed. A `working`
    huddle's body also has `huddleWhy`: `active` (a helper or ticket run works), `finding` (only an open finding holds
    it) or `tag` (only an unanswered tag). Resend with
    `confirmParallel: true` to start with the huddle left open, or `closeHuddle: true` to close every live huddle of the
    ticket (as the user: "Huddle closed by @you.", summary kept) and start (409 when a close fails, and the same 409
    body with nothing closed when a live huddle has a hand-in waiting).
  - Huddles are closed only once the move's other checks pass (field types, a run's start limits), just before the
    ticket is written; a refused move closes nothing.
  - From a run or a huddle helper: the same 409 body with an `error` for Claude ("Not moved: huddle <id> on this ticket
    is still open (…). …, then move the ticket again."); `confirmParallel` doesn't pass it, `closeHuddle` is 403. The
    ticket's own move to `ready` is checked when asked (the same 409) and again after the reply: a finished huddle is
    closed then; one that still holds the start keeps the card and writes "Couldn't move it to ready as asked in the
    chat: …".
  - Any other program (no run header, not the UI source): the move goes on as before.

## Ticket chat, runs and conversation

Prefix `/api/profiles/:slug/tickets/:id`.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| POST | `/chat` | `{text, fresh?, keep?, typed?, restartEligible?, requestId?}` | Verified teammate requests during automatic work wait for a user reply with Team access. Other callers wait for a verified user reply to finish. 202 `TicketView` (the user's message naming a guest, `@codex` or a teammate, goes to that guest only and adds `guestTurn: <id>`: see "Chat guests" below; a fourth message waiting for one busy guest is 429; the user's own message, not a run's, huddle's or outside session's, closes the chat's newest open Connect box as `connectCards[uuid] = {state: "carried", service, at}`, as in a quick chat; while a run works, the message is in `queued` and steers it; `/model` and `/effort` without arguments report the setting in `notice` even during work or shutdown. Changes including resets and `/effort ultracode` return 409 while working or stopping; from outside the board (see `x-ckanban-source`) also an `outsideIn` mark, newest 30) | 400 no text, 403 run rights, 409 loop or conflict, 500 other refusals (see Quirks) |
| POST | `/queued/:msgId` (all three: not a run, a huddle helper or a remote agent, 403) | body ignored | 202 `TicketView` (sends a message left unsent by Stop now; a message waiting for the turn of an AI without `steer` (Gemini, Grok): Send now, the turn ends early (ACP `session/cancel`) and the message starts the next one) | 403, 404, 409 |
| PATCH | `/queued/:msgId` | `{text}` | 200 `TicketView` | 400, 403, 404, 409 |
| DELETE | `/queued/:msgId` | | 200 `TicketView` | 403, 404, 409 |
| POST | `/stop` | body ignored | 200 `{stopped}`; the user's Stop on a main ticket gives `{stopped, tools}` | 403 run rights |
| GET | `/context` | | 200 cached context usage. Claude: its `/context` report with categories. Codex, Gemini, Grok (`contextTotal`): the run log's last `system`/`context_usage` event as `{report: {model, used, window, percent, categories: [], mcpServers: [], builtinTools: [], memoryFiles: [], skills: [], provider}, checkedAt}` | 409 an AI with neither `contextPanel` nor `contextTotal` |
| POST | `/context` | user only | 200 fresh context usage (another AI: its last reported numbers again, nothing started; none yet: `error` says so) | 403, 409 |
| GET | `/activity` | query `before` (byte offset) | 200 `{entries: ActivityEntry[], before}` | 400 bad offset |
| GET | `/conversation` | query `limit` (1..500, default 100), `before`, `earlier` | 200 `{entries: SessionEntry[], start, total, title}`. Earlier sessions come first, each followed by a board note; a chat left behind by a hand-off is not listed message by message: one entry `{uuid: "handoff-<sessionId>", at, role: "assistant", kind: "board", text: "Handed off from Claude to Codex: ...", handoff: {from, to, at, reason, summaryFile, summary, earlier, messages}}` stands for it (`summary`: the text sent; `earlier`: its index in `earlierSessions`; `messages`: its entry count, null when it can't be read). A turn the user undid (`POST /desk/undo`) is one entry `{uuid: "undone-<sessionId>", kind: "board", text, undone: {who, provider, earlier}}` at the time of the undo, between the messages of the chat that went on. `?earlier=<n>`: only earlier session `n`'s entries (no `rewind`), paged the same way. A user message sent while the run worked (a steer: Claude's queued message, a Codex message inside a running turn) has `steer: true`; it closes the questions form above it only when it is the form's answers ("My answers:"), so that form stays open, in the page and in the session's `openForm`. A questions form entry's questions may carry `images: string[]`, each `/api/attachments/<name>` of an image (markdown and full board URLs reduced to that path, local paths swapped for the copy the tool's `Photo saved:` lines name, anything else left out; no key when none is left) | 404 no earlier session `n` |
| GET | `/tool/:toolUseId` | | 200 tool call detail (current and earlier sessions) | 404 |
| GET | `/agent/:toolUseId` | | 200 subagent detail | 404 |
| GET | `/workflow/:toolUseId/script` | | 200 `{script}` | 404 |
| GET | `/workflow/:toolUseId/agent/:agentId` | | 200 helper agent detail | 404 |
| POST | `/workflow/:toolUseId/stop` | | 200 `stopWorkflow()` result | 403 run header, 400 not started or not running |
| GET | `/comments` | query `last?`, `before?` | no `last`: 200 `Comment[]`; with `last`: 200 `{comments, earlier, total}` (max 500) | |
| POST | `/comments` | `{text}` | 201 the new `Comment` | 400, 403 run rights |
| GET | `/commands` | | 200 the `/` commands available in this ticket's chat: `{name, kind, source, description}` (built-ins, the project's `.claude/commands`, skills); `local` and `hidden` are not sent | |
| GET | `/rewind` | query `uuid` | 200 `{blocked, ...previewRewind()}` | 403 run header, 404 not rewindable |
| POST | `/rewind` | `{uuid, files?}` (files default true) | 200 `{text, restored, messages, files, undo: true, filesSaved}`. Codex: the ticket goes on in a copy of its thread made before the message's turn (`sessionId` changes; `rewindUndo.switch: "codex"`), Undo switches back | 400 the ticket's AI can't rewind (no `rewind` capability; GET too), 403, 404, 409 blocked, 500 the copy failed |
| GET | `/rewind-undo` | query `files=0` | 200 `{available, blocked, messages, files, filesSaved}` | 403 run header |
| POST | `/rewind-undo` | `{files?}`; user only | 200 `undoRewind()` result | 403, 409 |
| GET | `/run-steps` | | 200 `{runs}`: what the ticket's last 10 runs that used a tool did, newest first (see "What a run did" below) | |
| GET | `/guests` | | 200 `{guests: GuestDesk[], turns: GuestTurn[] (each with `answer`: string or null), readOnly, readOnlyWhy}`: this ticket's chat guests and its last 30 guest turns (see "Chat guests" below). A turn left `working` or `queued` by an earlier daemon shows as `cut`. Reads only this ticket | 404 |
| GET | `/guest-options` | | 200 `{ais: [{id, handle, name, canRun, why, resetAt, model, effort, modelLabel}], teammates: [{name, handle, ai, aiName, model, effort, modelLabel, canRun, why, about, avatar, builtin}], guests: GuestDesk[], readOnly, readOnlyWhy}`: who the @ picker offers on this ticket (`why`: "Codex is not signed in", "Codex is at its limit till 16:00"; `readOnlyWhy`: "read only in Planning", "read only in Backlog", "read only here: this ticket plans the work, and its tasks change the files") | 404 |
| POST | `/run-steps/seen` | `{}`; user only (no run or huddle header, and the browser check or the phone gate passes) | 200 the ticket's view, with `runSteps.unseen` 0 | 403 not the user, 404 unknown ticket |
| GET | `/run-undo` | | 200 `{runs}`: the ticket's runs that edited a plain folder in place, oldest first (see "Undo a run" below) | |
| POST | `/run-undo/:undoId/undo` | `{}`; user only (no run or huddle header, and the browser check or the phone gate passes) | 200 `{run, done: string[], kept: [{path, why}]}` | 403 not the user, 404 unknown run, 410 too old (pruned), 409 a run edits the folder now, already undone, or the folder is held |
| POST | `/run-undo/:undoId/redo` | `{}`; user only | 200 same as undo | 403, 404, 410, 409 not undone or already redone |
| POST | `/fork` | `{uuid}`; user only | 201 `{id, text, ticket: TicketView, warning}`; the copy keeps the source's AI | 403, 404, 400 (also: the ticket's AI can't rewind), 409 |
| POST | `/fresh-chat` | | 200 `TicketView` | 403 run header, 400, 409 |
| POST | `/fresh-session` | | 200 `{ticket, external: false}` | 403 run header, 400, 409 |
| POST | `/take-over` | | 200 `{ticket, external}` | 403 run header, 400, 409 |
| POST | `/link-session` | `{sessionId}` (falsy unlinks) | 200 `TicketView` | 400 |
| GET | `/setup` | | 200 `{running, runningMs, needed}`: a setup runs for this ticket now (for `runningMs`), and whether a POST would start one; no command runs | |
| POST | `/setup` | | 200 `Board.runSetup()` result | 403 run of another ticket |
| POST | `/planning-command` | | 200 `{command}` | 400 |
| GET | `/simplified` | query `by=1` | 200 saved simplified replies `{uuid: text}`; with `by=1` `{uuid: {text, by}}` (who wrote it, see "Jobs"; null on older ones) | |
| POST | `/simplify` | `{uuid}` | 200 `{text, cached, by?}` | 403 run header, 404, `SimplifyError` |
| GET | `/help` | | 200 `{cards, busy, recap}` | |
| POST | `/help` | `{kind}` (one of `HELP_KINDS`) | 200 `Helper.ask()` result | 403 run header, 400 kind or nothing to explain, `HelpError` |
| POST | `/done-check` | `{action: "retry"\|"override"}`; user only | `retry`: 202 `TicketView` (resumes the session for another round of up to 2 checks); `override`: 200 `TicketView` (Mark done anyway: outcome `done`, a task also moves to `done`) | 403 run or huddle, 400 action, 409 running or the check isn't waiting on the user |
| GET | `/usage` | | 200 `ticketUsage()` result (runs, windows, teammates, side spend, `plans`, `family`; see "Plan %") | |

Run facts the contract tests pin down (`test/contract/runs-*.test.ts`):
- Moving a ticket to `ready`, `in_progress` or `planning` starts a run (`planning`: an interview that can't edit
  files); `backlog`, `review` and `done` don't. A run ends in `review` with `outcome` from the CKANBAN_RESULT line:
  `done`, `blocked`, `questions` saved as `needs_input`; no line is `done`; a failed run `failed` with the error output
  in `error`; Stop, or a move out of In Progress, `stopped`; the usage limit `limit` (with `limit.resetAt`, `message`).
  `questions` on a ticket with a follow-up set whose reply asks nothing (no "?", bold text, tap replies, form or card)
  is saved as `done`: it only waits for someone else (`waiting-outside.test.ts`).
- The result's `summary` becomes an `ai` comment for `done` and `blocked`; for `questions` the comment is the final
  text without the result line. Chat messages are not comments.
- Runs that edit the board's folder in place (a plain folder, or `workspace: "folder"`) run at the same time; a card shares the folder when a run of its own piece of work (its own run, or a run of a task under it) edits it in place while a run of another piece of work does too; then it has `folderShare: {others, offer, pending, path?}` (`others`: how many other cards' work edits the folder; `offer`: the newest sharing card, on a folder with no version history; `pending`: a request to turn version history on waits for these runs to end; `path` is set when `offer` or `pending`), else null. Every view carries the field. A card that isn't on the board (a hidden task) has null; its card above shows it. Each run start and end sends the affected cards again. With the profile's `folderTurns: true` they wait for each other instead (`folderWait`): one at a time per folder; a main ticket's view has `taskFolderWait: true` when a task of it with no card of its own waits so. A run edits the folder in place when its ticket has no copy of its own and the run may change project files: never a main ticket's own run (its tasks do the changes), nor a Planning chat's except a tool ticket's. The pill, `folderTurns` and `POST /api/version-history` all use this rule.
- `dontTouch` and `dontTouchCheck` (the removed "Don't touch" list) are retired: a POST or PATCH that still sends `dontTouch`, of any type, succeeds and the field is ignored; old ticket files that hold either field load and run as before, and the fields are never read.
- `sameFiles` ("Same files as N tickets"): `{others: [{id, title, status, files, moreFiles, inFolder: true}]}` on a ticket in `in_progress` or `review` whose run edits the board's one shared folder in place (a board without version history, or whose tickets work in the project folder) at the same time as another such run, when both runs have edited a file in common, else null; every view carries the field. Each run is compared by the files its current run has edited so far (its Edit, Write and NotebookEdit calls, as paths inside the folder; files outside the folder left out), every run on its own (tasks of one feature included). Copies of the folder (`worktree`) never get it: their overlapping changes are fitted together when they land. `others` lists the other tickets with their shared files sorted, the first 8 in `files` and the count of the rest in `moreFiles`. The board works it out in the background, never on a request: once a minute, a few seconds after a run ends, and a few seconds after a ticket listed in another card's `others` leaves `in_progress` and `review` (at most one pass every 10 s); it runs no git. An entry lasts only while both runs go on: the pass after a run ends drops it. A card whose `sameFiles` changed is sent again as `ticket.updated`. Between passes the view leaves out any other ticket no longer in `in_progress` or `review` (its `status` is the current one), and is null when none is left.
- Chat guests (`test/contract/chat-guest.test.ts`, `rust/board/crates/runloop/src/runloop/guest.rs`): a `POST /chat`
  the user typed (no run, huddle, agent or outside-session header; not a `/` command) whose text mentions `@codex`,
  `@gemini`, `@grok`, `@claude` or a teammate by name goes to that guest only: 202 with the ticket view plus
  `guestTurn: <turn id>`; nothing is queued, steered or started on the ticket and its AI, conversation and model stay.
  Mentions in code spans or fences, emails (`a@b.com`), `@scope/pkg`, `@main` and unknown names don't count (an
  unknown name is a normal message), nor do quoted lines (`> `), form answers (a text that starts `My answers:`) and
  a message sent with `typed: false` (one the page put together or a ready reply the user tapped). A desk has one
  owner and each teammate sits at it once: a message whose first name is whoever sits there is a normal message to
  them, and `guest-options` leaves them out of `ais` and `teammates`. A visitor still answering can't take over the desk (`desk/carry` and `handoff`
  answer 409), and a message held for one who has since taken it over goes to them as a normal message. One guest per message: the first that names a teammate (by handle) or an AI
  (an AI's name nobody else has means that AI's own teammate, also after a rename; an AI that is set up and has none
  gets one now); an AI's own teammate keeps the AI's id as `key` (`kind: "ai"`); the turn's `notice` says "Only @codex was asked; mention @gemini in its own message." when it
  named more. The guest's turn
  stub is in the ticket's `guestTurns` (newest 30) before it runs: `{id, key, kind: "ai"|"teammate", ai, model,
  effort, modelLabel, teammate, avatar, askedBy: "user", at, text, status: "queued"|"working"|"done"|"failed"|"cut",
  statusLine, activity?, notice, startedAt, endedAt, readOnly, readOnlyWhy, plan (not Claude: on the user's plan),
  resumed, midTurn, avoided: [{path, how}] (the ticket AI's files changed this turn when the guest began, at most 30),
  avoidedMore, files: [{path, how: "added"|"changed"|"deleted", both?}] (the guest's own changes during its turn, at most
  30: of the files changed in the folder meanwhile, those its edit tools named (Edit, Write, Delete, a Codex change's
  every file), and of the rest those the ticket's AI neither saved to version history nor edited in its run; none when
  it only read; `both: true`, listed first: the ticket's AI had changed the file in its own turn too, so
  one may have written over the other; such a file always stays listed), moreFiles, savedToHistory (HEAD or the
  folder's current branch moved during the turn, and the guest could edit; other branches, tags, the stash (shared by
  every copy of the repository; the guest's git guard refuses one) and other refs never count; always false for a guest
  that only read), bothWorked (the ticket's AI worked at the same time: its run was on when the guest began or ended, or
  a run of it started during the guest's turn, so it may be the one that saved), costUsd? (Claude only), notePending, noteAt, hasAnswer}`; the answer body is a line of
  `guest-turns.jsonl`. `statusLine` while it works: "Codex is answering. Claude is mid-turn and changed 2 files, so
  Codex leaves those alone."; done: "Claude gets Codex's answer with your next message." (plus "Codex saved to version
  history; the board did not undo it." when `savedToHistory` and only the guest worked, or "Version history changed
  while Codex worked (Codex or Claude saved to it); the board did not undo it." when `bothWorked`; the card shows the
  same sentence, and "Claude had also changed a.ts in its turn: check
  that no change was lost." for `both` files); an AI that can't run fails at once with "Codex is not
  signed in, so Codex didn't answer." and nothing starts. Each guest keeps its own conversation on the ticket in
  `guests[key]` (`{key, kind, ai, teammate, label, model, effort, sessionId, sessionStarted, firstAt, lastTurnStartMs,
  lastTurnEndMs, lastChatAt, lastTitle, lastStatus, headAtEnd, turns}`), resumed on its next mention when its AI is the
  same and still has it, else started fresh (one status line says so); a resume the AI no longer has is retried once
  fresh. A second mention of a working guest waits (`queued`) and runs next; a fourth waiting one is refused (429).
  The guest runs on its AI's own provider (its teammate's model, effort, prompt and Claude
  account: a guest pinned to an account that is out fails at once with "Claude B is at its limit till 14:00, so ..."), with an Ask pass on this ticket (`CKANBAN_ASK`), for at most 30 minutes. The ticket's AI gets each new answer
  (up to 1500 characters) and the guest's changed files once, as a `<ckanban-context note="Guests">` block with the
  user's next message (a steer, a new run's prompt, or the prompt of a work run), never with a message the board or
  another ticket sends (a huddle's wake, a follow-up). `notePending` turns false when the ticket's AI has read that
  message: a run that dies before, a Stop or a restart keeps it for the next one. A guest's answer never wakes it.
  A guest runs as its AI would run as the ticket's own AI (Leo, 2026-12-16): the same rights, sandbox setting,
  network, folders, saved keys and tool servers (the user's own too) as a run of that ticket, and where the ticket's
  own AI may not edit (Planning, Backlog, a main ticket) the guest may not either. Board browsers and Claude in Chrome
  stay out. Two rules on top: it never saves to version history or pushes (git hooks in `<data folder>/guest-hooks`
  refuse branch, tag, stash and HEAD changes and every push, while `git fetch` and `git clone` work; Claude and Gemini
  are also refused git saves and `gh pr create`, `gh pr merge` and `gh release create` before they run), and its board
  tools read only its own ticket: a request without the pass from a program a guest (or an `ask_ticket` answer)
  started, such as `curl` in its shell, is refused with 403 while it works (`guard::from_guest`), reads included,
  whatever headers it carries, and the `ckanban` command refuses a guest everything but
  `ticket show` of its own ticket. A Claude guest's cost is a
  `kind: "guest"` line of the ticket's `side-spend.jsonl`.
- What a run did (`test/contract/run-steps.test.ts`, `rust/board/crates/base/src/runs/run_steps.rs`): when a run ends, the board
  reads that run's own tool calls (never the whole log) and, if it used any tool, saves to the ticket's
  `run-steps.json` an entry `{run, at, root, risky: [{kind, label, command, failed?}], riskyCount, changed: string[],
  changedCount, read: string[], readCount, tried: [{path, why}], triedCount, tools}` (the newest 10 runs; lists keep
  the first 40 commands, 150 files and 40 refusals, the counts stay whole; a run that went on after a retry or done
  check is joined into one entry). `risky` are the shell commands worth a look: `push` (git push), `history` (force
  push, deleting a branch, removing a copy, throwing away changes outside the run's folder), `publish` (npm/cargo
  publish, deploys, merging or posting on GitHub), `install` (programs for the whole Mac, a script piped from the
  internet), `delete` (rm, mv or find -delete on a path outside the run's folder), `network` (data sent to a website,
  copies or commands on another computer), `admin` (sudo), and `outside` (an Edit or Write to a file outside the run's
  folder). Temp folders, `~/.claude-kanban` and `~/.claude` don't count as outside. `failed: true`: the command
  ended with an error. `changed` and `read` are the files Claude's Edit/Write and Read tools named, `tried` the edits
  that were refused or failed, with the first line of why; paths are from the run's folder when inside it, else with
  `~`. The ticket keeps `runSteps: {run, at, risky, changed, read, tried, unseen}` (counts of the newest entry;
  `unseen`: commands worth a look added since the user last pressed Seen), so cards stay small. The board shows no
  chip for it: the ticket's ⋯ menu has "What the last run did…" while `runSteps` is set, which fetches the list when
  opened (the UI no longer calls `/run-steps/seen`). A run can't change `runSteps` or mark them seen.
- Undo a run (`test/contract/run-undo.test.ts`): a run that edits the board's folder in place when the folder has
  no commits (no version history, or a repository with none yet) and may change files (`run_changes_files`: a main
  ticket's own run counts here, a Planning chat doesn't unless it is a tool ticket's) gets a quick copy of the folder
  first (see data-files.md, "Outside the data folder"). `/run-undo` lists each such run as `{id, run, startedAt,
  endedAt, durationMs, costUsd?, overlapped, state, why?, count?, files?: [{path, change}], kept?, done?, undoneAt?,
  redoneAt?}`; `state` is `ready` (can be undone), `undone` (can be redone once), `redone`, `nothing` (changed no
  file), `unavailable` (no copy could be made, `why` says so in plain words) or `expired` (its copy was pruned: only
  the last 10 runs per folder, none older than 14 days). `overlapped`: another in-place run edited the same folder
  at the same time, so the list may hold its changes too. Undo puts back each file the run changed or deleted and
  removes each it added, unless the file is different now from its state after the run: such files stay and are in
  `kept`. Redo brings back the files the undo put back, by the same rule. Both refuse (409) while any run edits the
  folder, and hold the folder meanwhile (no run starts editing it). Each adds a grey note to the ticket's comments and
  sends `{type: "run-undo", profile, id}` on the event stream. Folders with commits take no copies and list nothing.
- Messages sent while Claude runs reach it at its next step; those a Stop left unread stay in `queued` as `unsent`.
- A user's `/chat` message to a main or feature ticket whose chat went cold and is over the profile's `freshChatTokens`
  (default 150k; `coldTokens`, else `tokens`, of the session summary's `cache`) starts a fresh chat first ("Started a
  fresh chat to keep this cheap…", `freshAuto: true`). `fresh: true` ("Send in a fresh chat") always starts one;
  `keep: true` ("Send anyway") keeps the chat as it is for that message. Both count only from the user (not from a run
  or another ticket's Claude); other values are ignored.
- Done check (`test/contract/done-check.test.ts`): on a board whose `doneCheck` is set (only the user sets it; a run's
  PATCH is 403), a run that ends with status `done` and changed files is checked before its card moves: the board runs
  the command in the run's folder (the ticket's copy, or the folder itself) through the user's login shell (`-lc`, its
  own process group, env `CKANBAN_TICKET` and `CKANBAN_DONE_CHECK=1`), for at most 15 minutes
  (`CKANBAN_DONE_CHECK_LIMIT_MS` shortens it, for tests only); going over counts as a failure and the whole group is
  killed. "Changed files": with version history, HEAD or `git status` differ from the run's start; a plain folder, a
  file under it changed since the start (the first 20,000 entries, dependency and build folders skipped) or Claude's
  Edit/Write/NotebookEdit tools ran; a main ticket with tasks counts only its own edit tools. While it runs the card
  stays `in_progress` with `lastActivity` "Checking the work: <cmd>" and a `running` entry in `doneChecks`; Stop ends
  the check and the run (`stopped`). Pass: the card ends as the result said (`passed`). First failure (`failed`): the
  same session is resumed with the command, its exit code or timeout and the end of the output, and the next `done` is
  checked even if nothing changed. Second failure in a row (`gaveUp`, with `note`: the run's summary): `review`, `outcome: "blocked"`, `error` null, the
  `attention.label` "Done check failed". A ticket with `skipDoneCheck: true` (user only) is not checked
  and gets a `skipped` entry. Runs that changed nothing, or end as questions or blocked, are never checked. Every
  work run's prompt on such a board names the command (not when skipped).
- Review size (`test/contract/review-size.test.ts`): the board's `reviewLimit` (lines, a whole number 0-1000000; 0:
  off; missing: 400; only the user sets it, a run's PATCH is 403). After a run that may change files (not a planning
  chat) on a board with the limit on, the board saves the ticket's whole change as `changeSize: {lines, files, at}`:
  lines added plus removed, lock files and generated files (`package-lock.json`, `Cargo.lock`, `dist/`, `*.min.js`...)
  left out. With version history it is the Changes tab's comparison (`git diff --numstat`); in a plain folder, the sum
  of the ticket's runs that weren't undone, each its undo copy against the folder after it (lines that appear more often
  on one side; Undo and Redo update it). A main ticket with tasks isn't measured (its `changeSize` is cleared). The
  ticket view's `bigChange` is `{lines, files, limit}` while `changeSize.lines` is over the limit as it is now and the
  ticket isn't Done, else null.
- Every run is a new `claude -p` process: the ticket's first run uses `--session-id`, later ones `--resume` the same
  session (fresh chat and fresh session start a new id).
- `activity` events on the stream are `{type: "activity", profile, id, run, event}`. `GET /activity` pages are at most
  512 KB; `before` is null on the page that starts the file.
- POST `/api/restart` answers `{running, alreadyPending}`; `GET /api/restart` answers
  `{pending, waiting, mode, since, holdAt}` and a `restart.updated` event carries the same fields:
  - `mode`: null (no restart wanted), `"quiet"` (waits for the first moment no work is active on any board; holds
    nothing, so new tickets, huddle wakes, Planning interviews and scheduled jobs start as usual) or `"holding"` (the
    backstop or Restart now: new work waits, except replies to messages the user types, and the daemon exits once no
    run is active, at most 2 minutes later; runs cut off carry on after the restart).
  - `pending`: true only while holding (it no longer means "a restart is wanted": `mode` says that).
  - `waiting`: the work active now (runs, huddle helpers mid-turn, quick chat replies); updated while a restart waits.
  - `since`: when the restart was asked for; `holdAt`: when a quiet wait turns into holding (`since` + 6 hours,
    `RESTART_QUIET_MAX_MS`; `CKANBAN_RESTART_QUIET_MAX_MS` overrides it, for tests). ISO strings, null without one.
  - Requests while one waits merge into it; Restart now and the backstop win over a quiet wait.

## Ticket cards, family, plans and work

Prefix `/api/profiles/:slug/tickets/:id`.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| PUT | `/automation-cards/:uuid` | `{loopId}`; user only | 200 `TicketView` | 403, 400 unknown loop |
| POST | `/connect-cards/:uuid` | `{state: "connected"\|"skipped"}`; user only | 202 `TicketView` with `connectCards[uuid] = {state, service, at}`; the ticket goes on in a new run with a message saying the service is connected or skipped, sent as a hidden board message (queued with `boardResume: true`; see the quick chat boxes) | 403, 400 bad state, 409 in flight or already answered (`...: you carried on in the chat` when a message closed it), 404 box gone |
| POST | `/key-cards/:uuid` | `{keys: {NAME: value}}` or `{self: true}`; user only | 202 `TicketView`; the resume message is a hidden board message as for `/connect-cards` | 403, 409 in flight or already answered or saved but not delivered, 404 box gone, 400 no key |
| PUT | `/squad-cards/:uuid` | `{state: "saved"\|"dismissed", name?, scope?}` | 200 `TicketView` | 403 run/huddle header, 400 |
| PUT | `/teammate-cards/:uuid` | `{state: "saved"\|"dismissed", name?, scope?}` | 200 `TicketView` | 403 run/huddle header, 400 |
| PUT | `/closed-forms/:uuid` | body ignored; user only | 200 `TicketView` with `closedForms[uuid] = {at, by: "user", run, sessionId}`; closing it again answers 200 unchanged. A closed form stays closed after later runs of the same conversation (`sessionId`), though the conversation never answers it | 403, 400 bad id, 409 a run works or the id isn't the open form, 404 unknown ticket |
| PUT | `/schedule-delete-cards/:uuid` | `{state: "deleted"\|"kept", scheduleId?}`; user only | 200 `TicketView` | 403, 400, 409 already answered, 404 schedule gone |
| PUT | `/helper-rule-cards/:uuid` | `{state: "added"\|"dismissed", text?}`; user only | 200 `TicketView` | 403, 400, 404, 409 text changed or already answered or list full, 503 helper |
| PUT | `/idea-cards/:ideaId` | `{state: "ticket"\|"dismissed"\|"doing"\|"open"}`; user only. ticket makes a Backlog ticket from the idea (title, why and where it came from; madeFrom this ticket, in its feature if any). doing: "Check and do it here", checked and written under the board's lock so two taps mark it once; the page then sends its chat message (`POST .../chat`). open: removes a doing answer (that message couldn't be sent) | 200 `TicketView` (`ideaCards[ideaId]`) | 403, 400, 404 no such idea, 409 already answered (open: answered other than doing) |
| PUT | `/proposal-cards/:uuid` | `{action: "write", proposal: {title, description}}` (the card's "Update ticket"), `{action: "auto", proposal}` (Start work on a card that hadn't written: the same write the card makes by itself), `{action: "undo"}`, `{action: "restore"}` (Restore original, on the newest written card or the card just undone) or `{action: "unwrite"}` (Not now after Start work: takes back an `auto` write exactly, putting back the `cardWrite` it kept in `prev`); user only. A successful `propose_ticket` in a run of a Backlog or Planning ticket writes the same way by itself (as does `auto`), unless the ticket already ran as a plain ticket, the proposal moves it in its family, or the description changed since the last card write (then `cardWrite.skipped = {uuid, why: "edited"}`); a title renamed by hand since the last card stays (`cardWrite.keptTitle`, kept for later cards); a card that finds the ticket already saying it sets `cardWrite.same = uuid` (starting a `cardWrite` when there is none) | 200 `TicketView`; a write sets title, body and `cardWrite = {uuid, at, text, title, important, before: {title, body, important}, original, keptTitle?}`, where `original` is the text from before the first card, kept across cards, Undo and Restore (nothing to change: 200, unchanged); an Undo puts `before` back exactly (a title changed after the card stays) and sets `cardWrite = {at, text, title, important, undone, original}`; a Restore puts `original` back the same way and adds `restored: true` | 403, 400 bad id or action, 404 unknown ticket, 409 undo or restore: not Backlog or Planning, another card or an Undo changed it since (restore: not the newest written card, or no original kept), or the description changed after this card wrote it |
| GET | `/family` | | 200 rows `{id, title, status, depth, how, parent, subFeature?/task?/showOnBoard?, sessionId, resumeCommand, prUrl, updatedAt, runPlan, runTools?, result}`; `runPlan` is the ticket's live checklist (`POST /run-plan`), null when none | |
| GET | `/family-view` | | 200 rows `{id, depth, parent, subFeature?, tasks?, model, effort, costUsd, needsYou, summary, finishedAt, report}` | |
| GET | `/status` | | 200 `{topId, title, feature, saved, facts, sections, path}` | |
| POST | `/status` | any `STATUS_FIELDS` (text or null), `prNotes: {url: note}`, `prs: string[]` (GitHub PR URLs) | 200 same plus `markdown` | 403 huddle or not in the family, 400 nothing to update or bad values |
| POST | `/status/notes` | `{text}` | 200 status shape | 403 run/huddle header, 400 |
| POST | `/own-work` | | 200 `TicketView` | 403 run without the user's message, 400 |
| POST | `/gather` | `{tickets: {id, group?}[], newGroup?, hide?}` | 200 `{gathered, movedUp, skipped, group, kept}` | 403, 400 |
| POST | `/plan` | `{action: "start"\|"pause"\|"resume"\|"done"}` | 200 `TicketView` | 403 run rules, 400 (start/resume on a ticket that is neither a main ticket nor a tool group) |
| POST | `/ask` | `{target, question}`; only the run of this ticket | 202 `{message}` | 403, 404 target, 400 |
| POST | `/merge-into-main` | only the tool ticket's own run | 200 `{message}` | 403, 409 |
| POST | `/land` | `{summary}`; the main ticket's own run or the user | 200 `{message}` | 403, 409 |
| POST | `/note` | `{text}`: one line, at most 120 characters (spaces squeezed; empty clears it); only the ticket's own run or chat | 200 `{note, planReminder}`; sets `runNote` and `runNoteAt`. `planReminder` is a line for the run (or null): `Your plan still shows "<step>" as the step on now|the next step (updated <age>); call set_plan if a step changed.`, given only for a non-empty note when the ticket's `runPlan` belongs to this run (same `runStartedAt`), has a step todo or doing, and its `at` is not after this run's previous note (`runNoteAt`, at or after `runStartedAt`) | 403, 400 too long or not text |
| POST | `/run-plan` | `{items: [{text, state}]}`: the whole list each call (replaces the saved one); at most 20 steps, each text one line (spaces squeezed) of 1 to 120 characters, `state` one of `todo`, `doing`, `done`, `dropped` (`todo` when left out); only the ticket's own run or chat, not a huddle helper | 200 `{runPlan}`; sets `runPlan` `{items: [{text, state, added?: true}], at, runStartedAt}` (`added` on steps whose text wasn't in this run's first list; `runStartedAt` is the ticket's when written, null when none). Step times, by the server's clock: `startedAt` when a step first turns `doing` (a step ticked `done` without being `doing` starts at the plan's `mark.at`, where the last ended step ended, else at `runStartedAt`), `endedAt` when it turns `done` or `dropped` (a step dropped before it started gets none; back to `todo` clears them; back to `doing` keeps its start). When the ticket's `runTools` belongs to this run, `toolsAt` copies `runTools.ms` at the step's start and `tools` holds what its tools took by kind once it ends. When the saved list's `runStartedAt` differs from the ticket's now (a new run), the saved list first moves to the front of `runPlanHistory` (at most 10, newest first). A list is never cleared when its run ends | 403, 400 not a list, empty, too many, empty or too long text, unknown state (each with a short example) |
| POST | `/branch` | | 201 `{ticket: TicketView, warning}`; the copy keeps the source's AI (`provider`, `conversationProvider`); for Gemini and Grok its `earlierSessions` holds `{sessionId, endedAt, copied: true, carried, upTo}` so the chat shows the source's messages above its own | 403 run header, 400 (also: the AI has no `branch` capability, or no conversation yet), 409 |
| POST | `/move` | `{board}` | 201 `TicketView` on the target board | 403 run header, 404 board, 400 |
| POST | `/follow-up-work` | `{title, body, start?, teammate?}` | 201 `TicketView` of the new work, done by `teammate` (see "Who does tasks") | 403 run header, 404 unknown teammate, 400 (also on a main ticket: its own plan adds steps) |
| POST | `/send-file` | `{path}`: an absolute path inside the ticket's outputs folder or its working folder (`workdir`, else `worktree`, else the board's folder) after links are resolved, not hidden (no part starting with `.`), an attachment kind, at most 25 MB; only the ticket's own run or chat (not the user, a huddle helper, a remote agent or another ticket's run) | 201 `{name, url, bytes, image}`: the file copied into the attachments (`url` is `/api/attachments/<file>`) | 403 not the ticket's own run, or outside its folders or hidden; 404 no such file; 400 empty or relative path, a folder; 415 a kind the chat can't show; 413 over 25 MB. Each refusal names where the file is and what to do instead |
| POST | `/follow-up` | `{after?, at?, note?, cancelOnReply?}` | 201 `TicketView` | 403 run of another ticket, 400 |
| POST | `/follow-up/now` | body ignored; user only (no run header) | 202 `TicketView` | 403, 400 |
| DELETE | `/follow-up` | `{reason?}` (optional body) | 200 `TicketView` | 403, 400 |
| POST | `/snooze` | `{hours?}` (default `SNOOZE_MS`, 0..720) or `{forever: true}` | 200 `TicketView` | 403 run header, 400 hours, 409 nothing to snooze |
| DELETE | `/snooze` | | 200 `TicketView` | 403 run header |
| POST | `/seen` | body ignored | 200 `TicketView` | 403 run header |
| GET | `/live-tab` | user only (read: no Origin needed; a run, helper, agent or other program gets 403) | 200 `image/jpeg` (about 640 px wide, quality 50) of the tab this ticket's own run reported last (`/api/board-browsers/:id/tab`), taken on this request and never kept; `cache-control: no-store`; headers `x-browser-id`, `x-browser-name`, `x-page-url`, `x-page-title`, each percent-encoded. 204 when the run has no such tab now (no run, no browser call yet, its hold on the browser ended, a huddle helper's tab only, the browser stopped or the tab closed) | 403, 404 unknown board or ticket, 504 the browser didn't send a picture within 5 s |
| POST | `/devices` | `{action: "take"\|"release", names, waitMs?}`; only this ticket's own run | 200 take result (with `usedBy` titles when not ok) or `{released}` | 403, 400, `DeviceError` |
| POST | `/notify` | `{message, urgent?, why?}`; only this ticket's own run | 200 `Notifier.message()` result | 403, 400, `MessageError` |
| POST | `/cap-continue` | `{addUsd}` | 202 `TicketView` | 403 run header, 400, 409 |
| POST | `/stall` | `{action: "stop"\|"wait"\|"restart"}` | 200 `TicketView` | 403 run header, 400, 409 |
| POST | `/limit` | `{action: "continue"}`, `{action: "run-without-chrome"}` (Claude accounts: run on B, lasting), `{action: "use-chrome-account"}` (Use A again: ends it) or `{auto: boolean}` | 202 `TicketView` for continue, 202 `{account, ticket}` for run-without-chrome, 200 `TicketView` for use-chrome-account and auto | 403 run header, 400, 409 |
| GET | `/desk/options` | | 200 `{who, running, options: [{who, kind: "teammate"\|"ai", ai, aiName, modelLabel, canWork, why, restsTill, knows: "started"\|"worked"\|"visited"\|null, lastHere, visiting, desks, free, sameAi, loses: ["chrome"\|"connections"]}], resting: [{credit, name, restsTill, who: []}], likely, uses: {chrome, connections}}`: who can carry on here and why (knows this desk, at `desks` other open desks, `free`), what each would do without, who rests till when grouped by shared credit (an AI, or one Claude account when several), and the likely one (one who knows the desk, else the board's default teammate, else the first who can; another AI first). Options that can work and know the desk come first | 404 |
| POST | `/desk/settings` | user only, `{who, model, effort, expected?}`. Use a handle without @ or an AI id. The picker sends the opening `expected: {updatedAt, who, ai, sessionRevision, model, effort, ultracode}` (desk handle, effective AI, lowercase SHA-256 hex of the UTF-8 session id or null and raw overrides or null). A mismatch returns 409 without writing. Omit only for legacy callers. Null selects the teammate default. Unsupported inherited effort uses the model’s supported default or first offered effort. Claude edits and Claude teammate switches preserve legacy Ultracode. | 200 `TicketView` directly. No start. Changing teammates with a chat saves a summary and keeps the earlier chat, even on the same AI. Changing just model or effort keeps the current chat. | 400 missing field or incompatible choice, 403, 404 unknown teammate or ticket, 409 running, stopping, stale, linked chat switch or unavailable teammate |
| POST | `/desk/pause` | user only, `{}` | 202 `TicketView`. Only this run stops. For an In Progress reply waiting for the folder, clears `slotWait` and holds its queued input until Resume. Wait for `running: false` and `outcome: "stopped"` before editing or resuming. | 403, 404, 409 no run or queued folder reply |
| POST | `/desk/resume` | user only, `{}` | 202 `TicketView`. Continues the stopped ticket with its saved settings and any held messages. A paused or stuck plan stays put. New chat or plan Resume can restart it. | 403, 404, 409 running, changed or not stopped |
| POST | `/desk/carry` | `{who}` (a teammate's name or an AI); user only | 202 `{ticket, handoff}`; the new one starts at once when the ticket rested or has a chat, a ticket that never ran just gets it | 403 not the user, 400 no `who`, 404 unknown name, 409 working (`@x is working at this desk right now: stop it first, then @y can carry on.`), already there (`@x already sits at this desk.`), can't work now (`@x can't carry on now: Codex is at its limit until 16:00.`), another took over meanwhile (two at once: one wins) |
| POST | `/desk/undo` | user only | 200 `{ticket, undone: {who, from, stopped, files: [{path, how}], moreFiles, message}}` | 403, 409 nothing to undo (`There is nothing to undo at this desk any more.`), or the one before was deleted (`@x was deleted, so it can't come back to this desk.`; `desk.undo` is left out then) |
| POST | `/desk/wait` | `{at?}` (ISO, still to come); user only | 200 `TicketView`: it starts again by itself at `at` (none: at its known reset), also after the day's automatic continues are used up or were turned off (`limit.userSet` / `waitsForAi.userSet`; due exactly at `at`) | 403, 400 bad or past `at`, or no `at` with an unknown reset, 409 nobody rests here |
| POST | `/desk/try-now` | user only | 202 `TicketView`: the rest ends now with the first held message (today's Continue now) | 403, 409 |
| GET | `/handoff` | | 200 `{provider, chat, running, paused, uses: {chrome, connections}, ais: [{id, name, ready, why, atLimit, resetAt, current}]}`: `provider` the ticket's AI, `chat` its chat's AI (null: no chat yet), `paused` waiting at its usage limit, `uses.chrome` why it needs Claude in Chrome (`used`, `browser`, `needs`, `tag`) or null, `uses.connections` it called a claude.ai connector; `ais` Codex first, then Claude, Gemini, Grok: `ready` installed and signed in (the kept `/api/providers` probe; true before the first probe), `why` plain words when not, `atLimit` and `resetAt` (ISO or null) from Codex's, Gemini's and Grok's plan meters, for Claude when every Claude account is out of usage (reset: the first one back), and for the AI whose limit pauses this ticket (`limit.resetAt`) | 404 |
| POST | `/handoff` | `{provider}`; user only | 202 `{ticket: TicketView, handoff: {from, to, at, reason, summaryFile, summary, earlier}}`: the hand-off (see "Hand-off to another AI"), then the new AI starts at once with the chat message `Continue the work on this ticket. You take over from Claude: the hand-off summary below says where it stands.` (the usual chat path; the summary goes at the end of its prompt) | 403 run or huddle header; 400 no provider, an unknown AI, the same AI as the chat's, no chat yet (`This ticket has no chat yet: pick Codex in its settings instead.`); 409 running (`Claude is working on this ticket right now: stop it first, then hand it to Codex.`), the AI isn't set up (`Codex isn't installed on this Mac. Set it up in Settings, then hand the ticket over.` / `... isn't signed in. ...`), at its limit (`Codex is at its usage limit until 18:30: pick another AI.`) |
| POST | `/check-pr` | | 200 `{state, ticket}` | |
| POST | `/pr/refresh` | `{force?}` | 200 `{pr, ticket}` | `PrError`, 502 |
| POST | `/pr/send-failures` | | 202 `TicketView`; records `prAutoFix.sentHead`/`sentAt` (not a try; see data-files.md, PR status and auto-fix) | 403 run header, `PrError`, 409, 502 |
| POST | `/pr/resolve-conflicts` | | 202 `TicketView` | same |
| POST | `/pr/merge` | | 200 `TicketView` | same |

## Ticket files and outputs

Prefix `/api/profiles/:slug/tickets/:id`.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/outputs` | | 200 `OutputFile[]` | |
| GET | `/outputs/:path*` | query `download=1` | 200 file bytes: raster images with their type, everything else `text/plain`; `nosniff`, `content-security-policy: sandbox` | 404 |
| POST | `/outputs/:path*` | query `action=reveal\|copy\|publish`, body ignored | 200 `{ok: true}`; publish 202 share job `{file, state, error?, at}` | 403 run header, 404, 400 action, 409 already publishing, `ShareError` |
| POST | `/find-files` | `{paths: string[]}` (max 200) | 200 `{found: {path: {root, rel}}}` | |
| GET | `/file` | query `path`, `raw=1`, `download=1` | 200 `{...readFileForView(), root, dir}`, or raw bytes as for outputs | 404, `FileError` |
| GET | `/diff` | query `w=1` (ignore whitespace) | 200 `TicketDiff` (diff.ts) | 404 no version history, `DiffError` |

## Not detailed

- Response bodies of manager methods (`McpState`, `PassView`, `LoopView`, `HuddleView`, `QuickChatView`,
  `SessionEntry`, `RemoteStatus`, `TicketDiff`, usage, helper status, notifier state, push results, learner view,
  context usage, family status `facts`/`sections`) are named, not expanded: they are large and live in their own
  modules, which a port reads directly.
- Request bodies passed whole to a manager (MCP server definitions, snippets, pass creation, huddle presets, templates,
  roster entries, helper and notification settings patches, board browser `input`) are named by method only, for the
  same reason.
- Static web UI serving: not an API.

## Quirks

- `GET /api/cron/preview` answers 200 with `valid: false` and an `error` field for a bad or empty expression.
- `POST /api/huddles/:hid/generic-squad` always answers 200, with any failure in its `error` field.
- `POST /api/bug-report` answers 201 when an issue was filed and 200 otherwise (the result says why).
- `PATCH /api/profiles/:slug` doesn't check `path` (a missing folder is saved) or `name` (an empty name is saved);
  only `POST` checks them.
- `DELETE .../follow-up` answers 200 also when there is no follow-up to stop.
- Status codes for similar actions differ: `POST .../chat`, `queued` POST, `key-cards`, `connect-cards`, `follow-up/now`,
  `cap-continue`, `limit` continue, `pr/send-failures` and `pr/resolve-conflicts` answer 202; `pr/merge`, `stall`,
  `limit` auto, `plan` answer 200; `ask` answers 202; `move`, `branch`, `follow-up-work` and `follow-up` (set) answer
  201. `POST /api/mcp/refresh` and `/api/mcp/:name/login` answer 202.
- Deletes are inconsistent: profiles, snippets, passes, loops, schedules, quick chats and tickets answer 204; MCP
  servers, devices, browsers, avatars, presets, templates, helper feedback lines, snooze and follow-up answer 200 with
  a body.
- POST, PATCH and PUT routes that read no body still need `content-type: application/json`, or they get 415.
- The JSON content-type rule runs after the attachments routes but before everything else, so a non-JSON POST to an
  unknown path gets 415, not 404.
- Many routes don't check the number of path segments: `/api/claude/projects/x`, `/api/claude/defaults/x`,
  `/api/pick-folder/x`, `/api/events/x`, `/api/version/x`, `/api/usage/x`, `/api/spend/x`, `/api/team-usage/x`, `/api/plan/x`,
  `/api/health/x`, `/api/inbox/x`, `/api/notify/test/x`, `/api/push/<anything>/...`, `/api/debug/profile/x`, and ticket
  actions such as `.../tickets/:id/activity/x`, `/family/x`, `/seen/x`, `/chat/x`, `/move/x`, `/stop/x`, `/plan/x`,
  `/comments/x` answer as if the extra segments weren't there.
- `POST /api/bug-report/x` answers 404 only after the draft is built (and a run log may be decompressed).
- In `/api/board-browsers`, the user-only check runs before the method and shape are matched, so any non-GET or
  non-`ensure` request from a run gets 403 even when the route doesn't exist. The same holds for `/api/passes/:id/...`
  (user-only before the 404), `/loops/...` (except list and test), non-GET `/api/helper/...`, `/api/mcp/...` and
  `/api/agents/...`.
- A device take's `place` is the request's position in the one waiting line shared by all devices, so requests for
  other devices count too: two tickets each waiting for a different device are told 1 and 2.
- `/api/notify` POST reads the body before the user-only check: invalid JSON gives 400 even for a refused caller.
- `PUT /api/avatars/claude/name` (and `codex/name`, `gemini/name`, `grok/name`) only matches with PUT; other methods on that path fall through to 404.
- `POST /api/profiles` with a JSON body of `null` throws a TypeError and answers 500 instead of 400; the same for
  `POST /api/bug-report`, `POST .../tickets` and other routes that read `b.<field>` without a null guard.
- `GET /api/passes/oauth/callback` answers HTML, not JSON, for both success and service errors; only the remote
  listener refusal is JSON.
- The user-only check in huddle routes is only "no run or huddle header"; elsewhere it also needs an `Origin` and a
  browser peer.
- `GET /api/profiles/:slug/chats/:cid/context` and `GET /api/profiles/:slug/tickets/:id/context` need no user check,
  while their POSTs do.
- `GET .../tickets/:id/rewind` and `GET .../rewind-undo` refuse `x-ckanban-run` (403) even though they only read.
- `POST .../tickets/:id/chat` answers 500 (with the reason in `error`) for refusals the board raises as plain errors: a
  refused command (`/clear`, `/resume`, `/exit`, `/quit`), a bad `/model` or `/effort` value, a corrupt ticket file.
- A conversation entry's `uuid` is its transcript line's `uuid`, or its position in the conversation (`"0"`, `"1"`...)
  when the line has none; rewind and fork need real uuids.
- `POST .../tickets/:id/queued/:msgId` with an unknown message answers 404 from any other error too (all non-conflict
  errors map to 404).
- `DELETE .../follow-up` reads an optional JSON body; a bad body is ignored.
- `huddles/:hid/learnings/:lid` PATCH and save parse the body by hand: an empty body is allowed (treated as `{}`).
- Ticket `GET` without `scope` returns every ticket on the board (about 13 MB on a 10,000 ticket board); it is kept
  for old clients.
- The `x-ckanban-source` header only matters for the 409 "confirm" checks and huddle message source; a run that also
  sends `x-ckanban-run` never gets the confirm 409.
- On the phone access listener the user-only check passes for any caller with the tailnet Host and the owner's login;
  both are in `remote.json`, so a local program can pose as the user while phone access is on (t_20261115_v0ip).
