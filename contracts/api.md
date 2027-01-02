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

**Fourth listener (share port).** Port + 3, for people a ticket is shared with; see "Sharing a ticket".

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
   binary), else `index.html` (SPA fallback). A missing file under `/assets/`: 404 text `not found` with
   `cache-control: no-store`, never the page. No UI built: 404 text `UI not built. Run: bun run build:web`.
   `POST /share-target` (Android's Share, `share_target` in the manifest) is normally answered by the page's service
   worker and never reaches the daemon. When it does, after the checks in 1: `303` to `/?share=lost`; the body is thrown away as it comes in.
   The worker drops a form sent by a web page unread (`303` to `/?share=lost`). The page takes a share only in the installed app; in a normal browser tab it deletes it unread.
3. `/api/attachments/...` is handled next (uploads are raw bytes).
4. Every POST, PATCH or PUT must send `content-type: application/json` (parameters ignored), else
   `415 {"error":"content-type must be application/json"}`. This applies even when the route reads no body.
   DELETE and GET bodies are never checked.
5. Route matching. No match: `404 {"error":"not found"}`. For a change (not a GET) the page reads exactly these words
   as "this board is older than the page", so a route that misses a *thing* answers with its own words.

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
| `x-ckanban-run` (`RUN_HEADER`) | `<board slug>/<ticket id>` | The caller says it is a board run or chat of that ticket (sent by the MCP tools and the `ckanban` command inside runs). It is only the caller's word: the live pass below proves it (see [Who is calling](#who-is-calling)). Changes are credited to that ticket. |
| `x-ckanban-huddle-agent` (`HUDDLE_HEADER`) | `<huddle>/<handle>/<token>` | The caller is a huddle participant. Huddle routes check its token; elsewhere it counts only with its live pass. |
| `x-ckanban-team-pass` (`PASS_HEADER`) | 64 hex characters | The live pass of a run, chat, visiting teammate or huddle seat, from its environment (`CKANBAN_TEAM_TOKEN`). See [Who is calling](#who-is-calling). |
| `x-ckanban-source` (`SOURCE_HEADER`) | `ui`, `mcp`, `outside` or `outside:<MCP client name>` | Where the request comes from. `ui` turns on the "work at the same time" 409 (with `confirm`) on ticket PATCH and huddle start. Recorded on huddle posts (`HuddleSource`; anything else is `none`). `outside...` is sent by the MCP server's `chat_ticket` when no board run, quick chat, huddle agent or ask_ticket fork (`CKANBAN_OUTPUT_DIR`) started it (a Claude session outside the board); on ticket `POST .../chat` without `x-ckanban-run` or `x-ckanban-huddle-agent` it adds a mark to the ticket's `outsideIn` (name `Claude Code` for `claude-code`, `Claude desktop` for `claude-ai`, else `Claude`) and the queued message's `outside: {host}` (the mark's `qid` is that message's id; discarding it removes the mark, sending it again after a Stop sets the mark's `at` to then, and once it leaves the queue the mark gets `out`, when it did). The text Claude gets is unchanged. |
| `x-ckanban-quick-chat` (`QUICK_CHAT_HEADER`) | `<board>/<chat id>` | Sent by tools inside a quick chat run. Proven by its live pass, like a run. |
| `tailscale-user-login` | Tailscale login | Remote listener only: must match the allowed login. |
| `x-file-name` | percent-encoded file name | Attachment upload: the original file name. |
| `x-upload-id` | 8 to 64 letters, digits or `-` | Attachment upload, optional: names this try, so `GET /api/attachments/<id>/arrived` can say how much of it is here. Any other value is ignored. |
| `origin` | page origin | Needed by user-only actions and the WebSocket (see below). |
| `x-ckanban-listener` (response) | `remote` | Set on every response of the remote listener. |

**Old front desk header.** ckanban no longer has Telegram or its front desk. A request that still sends
`x-ckanban-frontdesk` (from an older `ckanban` client) is handled exactly as one without it: the header means nothing.

**User-only check (`userOnly`).** Actions marked "user only" are refused with 403 when the request has
`x-ckanban-run` or `x-ckanban-huddle-agent`, or has no `Origin` header. Actions marked "user or live run" take the same
check from the user, and also a proven run or chat ([Who is calling](#who-is-calling)). On the remote listener the caller's end of the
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

<a id="looking-from-a-board-browser"></a>**Looking from a board browser.** A page in one of the board's own browsers on this Mac, which an AI drives, may look at the
Chat page and press nothing. The caller is one when every process that holds the connection is in or below
a Chrome the board runs as a board browser now (`of_board_browser` in `rust/src/guard.rs`); another browser, also a headless one
a run started, is not. The user's plain sign-in window isn't either.
- It may read, beside what every caller on this Mac may: `GET /api/chat-page` with `last`, `/api/chat-page/questions`, `.../questions/:id/place`,
  `/api/chat-page/chats/:bot`, its `/search` and `/talks/:board/:chat`, and of a teammate's own chat or a visit `GET /api/profiles/:slug/chats/:cid`,
  `/conversation`, `/simplified` and `/tool/:id`. Such a read writes nothing: unread and open questions stay as they are. Only on the local
  listener, and only when it names nobody (`x-ckanban-run`, `-huddle-agent`, `-quick-chat`, `-ask`, `-agent`, `-team-pass`). Every other "user only (read)" stays 403.
- Every change (any method but GET and HEAD) and every WebSocket from it is 403 on every route, also where any program on this Mac may
  change something: `A page in a board browser can only look at the board, not change anything there. ...`. This holds until its Chrome
  has ended, also while it starts or doesn't answer the board. When the caller can't be told while a board browser runs, a request with a
  browser's headers is refused too (`This computer is too busy to tell ...`).
- On the phone listener the caller can't be seen (it is Tailscale): while a board browser runs, a change or WebSocket that comes from this
  Mac itself under its tailnet name is 403 (`... open the board at its localhost address ...`). The phone isn't touched by this.

**The server (since the Rust port's P4).** `ckanban-rs dev` (launchd's `ckanban` daemon) is the whole server: it owns
the board (taking `board.lock`; if another daemon holds it, it exits 1 naming the reason), answers every route here
itself and serves the built web page (`web/dist`) for any other path, `index.html` for paths that aren't files. A
route it doesn't have answers Bun's JSON `404 {"error":"not found"}` (or `415` for a change that isn't JSON). Bun's
front mode, satellite and shadow mode (and their `x-ckanban-front*` headers and stdin lines) went with Bun's server; a
deleted ticket's copy of the folder, like a Done one's, is removed when it is clean (with `CKANBAN_RUST_DELETE=0` it
is only reported in `rust-board-dryrun.log`). `rust-board-status.json` records each start and whether it stopped cleanly (`data-files.md`).

<a id="who-is-calling"></a>**Who is calling (`rust/src/identify.rs`).** The board's own AIs may do on the board what the user can do (Leo,
23 Dec 2026), without a message from the user first; nobody else gained anything. A change is allowed for the user, or
for a caller proven to be a run or chat of this board that is working right now:

- The board makes one live pass (32 random bytes) per run: a ticket's work run, Planning chat, chat reply, scheduled run,
  follow-up or task, a visiting teammate's turn, a huddle seat's run and a quick chat's reply, on Claude, Codex, Gemini
  and Grok. It is in the run's environment and its ckanban tools' (`CKANBAN_TEAM_TOKEN`), is sent as
  `x-ckanban-team-pass` with every request, and is forgotten when the run's process ends.
- A valid pass decides who is calling: the identity headers are written from it. A change with a wrong, ended or empty
  pass, with a pass and headers that name someone else, with a pass beside `x-ckanban-agent` or `x-ckanban-ask`, or with a
  pass on the phone or Cloudflare listener is 403.
- A run named without a pass counts only from a program the board did not start (the user's own terminal), and only while
  that run works (or a main ticket's plan goes on). The name says who to credit and which run a start counts against. It
  proves nothing: what is "user only" or "user or live run" is 403 with the name as it is without it. From a program the
  board started, or through the phone, it is 403.
- A program on this Mac that names nobody is treated as before: some changes are open to it, and what is marked "user
  only" or "user or live run" asks for the user. A visiting teammate's or `ask_ticket` answer's program that leaves its
  pass out can't change anything (403).
- `ask_ticket` answers (`x-ckanban-ask`) read one ticket only. Remote agents have their own rights (below), unchanged.

Refusals read "`<id>` has no active run or chat reply: only the user, and a run or chat that is working right now, may
change the board" or "`<action>` works only from the user's own browser or from a run or chat of this board that is
working now. This request came from neither, for example from a browser an AI drives. Ask the user to do it in the
board." A ticket's own run may still do its own ticket's small things just after it ended (its note,
checklist, follow-up, files, questions) when the user's own terminal names it.

What stays the user's alone: phone and Cloudflare access, remote agents' keys, passes, connections, sign-ins and tool
servers, key and connect boxes, notification, alert and push settings, an alert rule's Add, board browsers' own settings
and live picture, reading Chrome profiles, private home chats (a page in a board browser may [look at them](#looking-from-a-board-browser)), saving a new automation (also its check now, copy, connections and saved keys, and the script of one
that has any), and marking things seen.

**Written down.** A change of another ticket gets an `ai` comment there naming who made it ("by @maya, visiting t_1"). A
deletion (with the title), a board setting, a teammate, the memory, a schedule, an automation or a restart is noted on the ticket whose
run did it; a quick chat has no ticket, so its line goes to the board's `ai-changes.jsonl` (`data-files.md`). Only looking
at the team (`list`, `settings`, `gallery`, `now` and `instructions` of `manage_teammate`) leaves no line. A deletion
is written before anything goes, with the title of every ticket that goes along; when the caller's own ticket goes too
the line is in the board's `ai-changes.jsonl`, and a deleted board's (with all its titles) in `<data>/ai-changes.jsonl`.
When it can't be written nothing is deleted (500). Saved keys are left out of these lines, as in comments.

**An AI deletes.** Deleting a ticket that works right now (its run, a visiting teammate, a huddle), has tasks, or has a
copy of the folder with changes that aren't saved, or a board with tickets or a quick chat replying, is first 409
`Nothing was deleted yet. ...`: it lists what would end or be lost and where the copies are. The same call with
`force: true` (body or query) goes ahead. The user's own delete asks nothing here.

**Runs that start runs.** Every route by which a run or chat starts or restarts another ticket (create, a move, chat,
hand-over, desk, stalled, limit, waiting message, done check, pull request fixes, follow-up, follow-up work, fresh
session, take over, plan, huddle, and a message to a quick chat) goes through one guard (`Who::start_by`): the ticket
gets `startedBy: { ticketId | quickChat, depth, chain, slug? }`, and a ticket that is twice in the chain's last 20
links is 409 `... keep starting each other ...`. Between tickets of one family (a main ticket and everything under it)
it is 409 only at 30 times, or at twice once the chain is full (100 links are kept). The user's start ends the chain. A run on its own ticket isn't counted there.

### TicketView

Most ticket routes return a `TicketView`: a `Ticket` plus these fields (built by `view()` in http.ts): `running`,
`holdsSlot`, `resumeCommand`, `session` (`SessionSummary`, session.ts, or null; with a pending ticket proposal it
also has `pendingProposalId`, the card's id; with suggested replies under the newest reply `replies`; `smallJob: true` when the newest plan is a small job), `links`, `outputDir`, `shareJobs`,
`canCopyFile`, `terminalOpen`, `recovery`, `devices`, `signInPause`, `chromeAbove`, `browsersAbove`, `folderWait`, `taskFolderWait` (main tickets), `folderShare`, `sameFiles`, `userWait`,
`attention`, `snoozed`, `huddleBusy`, `huddleLine`, `costUsd`, `planUsed`; for a main ticket also `familyWorking`,
`stepsRunning`, `familyCard` (with `plan`, the feature's plan %, and `finish`, `{id, from, by, late, guess, after?}[]` of the tasks running now, left out when none runs or one of them has no finish time, and `finishAll`, `{from, by, late, guess}` for when all its tasks are usually done, left out with fewer than 2 tasks at work or too few past features); for a sub-feature `subFeatureOf`; for a tool ticket `mainTicket`. Board listings add
`feature: true` on open features. `links` is `{url, label, at, source}[]` newest first (`board/links.ts`): claude.ai
artifact URLs from the ticket's session, its huddle teammates' sessions (`huddle:@<handle>`) and its `ai` comments
(`result`; label from the Markdown link text, else `claude.ai artifact`), plus its share links (`share`).
A ticket whose run does its work (a work run, or a reply that acts; not a main ticket's own run) has `finishTime`
(`schemas/ticket.schema.json`): with at least 10 past runs of its kind on this board also when it is usually done (`by`),
late (`late`) and, once late, probably done (`guess`); a reply's shows only from `after` on. A run past `late`
adds one `boardNotes` line `{at, ticketId, text, late, guess}` to its chat (a task's to its feature's chat), once per run
and without an alert; not while the run is `stalled` or in a sign-in pause.
`signInPause` is null unless its run (or a huddle helper working on it) waits in a sign-in pause:
`{browser, browserName, site, siteName, url, since, endsAt, again, window, windowSite, busyWith, inApp, windowInApp}` (see
Browsers and devices). `inApp`: Sign in opens inside the app for this browser; `windowInApp`: the open window is there. `again`: it asked before for this site and still sees the sign-in page. `window`: `null`, `"queued"` (behind
the tasks titled in `busyWith`), `"open"` (at `windowSite`) or `"closing"` (the task carries on in a moment).

### Event stream

`GET /api/events` returns `text/event-stream` (`cache-control: no-cache`). It starts with the comment `: connected`
and sends `: ping` every 15 s. Each bus event is one `data: <json>` message. Event `type` values (`src/core/events.ts`):
`ticket.updated`, `ticket.deleted`, `activity`, `profile.updated`, `session.updated`, `draft`, `mcp.updated`,
`schedule.updated`, `loop.updated`, `integration.updated`, `job.updated`, `snippets.updated`, `sent-messages.updated`, `devices.updated`,
`browsers.updated`, `restart.updated`, `awake.updated`, `helper.updated`, `helper.message`, `messages.updated`,
`learned.updated`, `dreaming.updated`, `suggestions.updated`, `chatpage.updated`, `huddle.updated`, `huddle.message`, `huddle.activity`, `huddle.session`, `chat.updated`,
`chat.draft`, `chat.activity`, `trip.activity` (`{profile, id, activity}`, see "Chat page"), `context.updated`, `upload.arrived` (`{id, bytes}`: how much of an upload sent with that `x-upload-id` is at the board, every 2 s until it ends), `claude-signin.updated`, `claude-accounts.updated` (no fields: the list, the account in use or an account's usage changed), `run-undo` (`{profile, id}`: a run of that ticket was undone or redone, or a task's work was copied in and can be undone), `disk.freeup` (`{status}`: Free up space moved on, the same object
as `GET /api/disk/free-up`), `disk.space` (`{space}`: the same object as `GET /api/disk`, sent when the free space
moves by a tenth of a GB at the minute check, or after Free up space finishes), `disk-access.updated` (`{access: {supported, granted, notice}}`, see `GET /api/disk-access`), `update.updated` (the fields of
`UpdateInstall`, flat like `restart.updated`: sent on each change of Update now), `ais.updated` (no fields: an AI was removed or added, read `/api/providers` again), `ai-tools.updated` (`{tools}`: the list of
`GET /api/ai-tools`).

`messages.updated` is `{unread, alerts}`, both the open-alert count (see `GET /api/messages/alerts`; `unread` for
older pages). It is sent only when that number changes, about 0.2 s after the message or wait
record write that changed it (a message, a tap, the user opening a ticket, a ticket that stops waiting or is
deleted), and once at start. `helper.message` is `{id, level ("urgent"|"reminder"|"summary"), oneLine, ticket, chat}`;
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
The upgrade needs an `Origin` equal to the board's own origin (local) or the tailnet URL (remote). From a page in a
board browser it is 403, as is every change ([Looking from a board browser](#looking-from-a-board-browser)).
- Errors before the upgrade, in this order: `501` when the Bun runtime has no PTY support; `403` bad Origin; `400`
  invalid ticket id (`^[A-Za-z0-9_-]{1,80}$`); `404` unknown ticket; `400` not a WebSocket upgrade.
- The shell starts in the ticket's copy of the folder, or the board folder when the ticket has none or no ticket is
  given. A `cols` or `rows` of 0 or not a number means the default; resize messages are clamped the same way.
- Client to server (JSON text): `{"type":"input","data":"..."}`, `{"type":"resize","cols":n,"rows":n}`,
  `{"type":"restart"}`. Other or invalid messages are ignored.
- Server to client: binary frames with terminal output (scrollback first on connect), and JSON text
  `{"type":"exit","code":n}`, `{"type":"error","message":"..."}` (shell couldn't start), `{"type":"reset"}` (before a
  restart). One shell per board/folder is shared between tabs.

### The user's own browser on a ticket

`GET /api/profiles/:slug/tickets/:id/web` upgrades to a WebSocket between the board's window and a hidden tab of its own in
the ticket's board browser (`rust/board/crates/browsers/src/browsers/web_tab/`). The caller must pass both checks: that of
a user-only change (the board's own `Origin`, from the user's own web browser; also through phone access) and that of a
user-only read (no run, helper or agent header). Else 403; 404 unknown board or ticket; 400 not an upgrade. No address is
in the path or query. A message of the window is at most 256 KB.

Text messages are JSON with `t`; a binary message is one JPEG, always right after the `picture` that announces it.
- Window to board: `start` (first: `url` or `resume` with a session's id, `browser?`, `w`, `h`, `dpr`, `phone`), `go` (`url`),
  `back`, `reload`, `chrome` (the page goes on in a Chrome window on the board's computer), `size` (`w`, `h`, `dpr`, `phone`), `show` (`on`), `seen` (`n`), `tap` (`x`, `y`, `count?`,
  `button?` "right" or "middle"), `move` (`x`, `y`), `drag` (`from`, `to`: `{x, y}`), `scroll` (`x`, `y`, `dx`, `dy` in CSS
  pixels), `text` (`text`, at most 2,000 characters), `key` (`key`, `shift?`, `alt?`, `ctrl?`, `meta?`), `fill` (`text`: replaces
  what the field holds; a date, time or colour in the field's own format), `choose` (`index`), `answer` (`id`, `ok`, `text?`),
  `hold` (`on`), `pick` (`x`, `y`), `find` (`parts: [{id, selector, key}]`, at most 50), `end`. `x` and `y` are shares, 0 to 1, of
  the picture.
- Board to window: `wait` (`by: {title, board} | null`, `place`), `started` (`session`, `browser: {id, name}`), `page` (`url`,
  `share`: the address without a name, password, a query that may hold a secret or a fragment, except one that is an app's
  route (`#/...`, `#!/...`: cut after a sign-in or invite word, nothing after a `?`), `title`, `loading`, `back`,
  `local`, `signedIn`, `needs`: `"google"` when Google's sign-in was about to show, else null), `picture` (`n`, `w`, `h`: the JPEG's own pixels, `sharp`), `field` (`field`: null or `{kind, label,
  value, password, multiline, options?: [{label, disabled, selected}]}`; after every tap in a field and at each change; a
  password field's `value` is always "", and any field that shows dots, or did before, is one), `question` (`id`, `kind` "confirm", "alert", "prompt", "leave" or "window", `text`,
  `value?`), `gone` (`id`: that question ended by itself), `part` (`part: {kind, words, near, selector, key} | null`, `rect`),
  `parts` (`found: [{id, rect}]`, `missing: [id]`, `moved: [{id, selector}]`), `error` (`code` "address", "silent", "failed",
  "browser" or "busy", `text`, and for "silent" and "failed" the page it is about: `url`, `share`), `note` (`text`), `closed` (`why` "idle", "browser", "ended" or,
  for a sign-in that is over, "done", `text`), `chrome` (after the window's `chrome`; the page is over here: `state` "open", "queued"
  behind a working task or "failed", `text`, `back`: the address to open here once that window closed).
- **Google** refuses sign-ins outside a real browser: its sign-in page is never loaded here (its request is stopped), `page` says
  `needs: "google"` and the page before it stays; `chrome` opens it in the Chrome window. A file to pick or load, a password box of the browser
  and a second window end in a `note` that names that button, as does a passkey (refused with `NotAllowedError`).
- **Phone**: with `phone` the page gets a phone browser's name (except web.whatsapp.com, which has no phone page).
- **Address**: only http and https, judged on the parsed address: what is typed (no scheme: http for this Mac, else https),
  links, scripts, redirects and new windows. Anything else is refused with `error` `address` and the page stays.
- **Pictures**: the next one goes out only after `seen` of the last; none while `show` is false. A page that moves is sent
  live at the view's size, one that stands still once more at the screen's own sharpness. `hold` stops them for one `sharp`
  picture; then only `scroll`, `pick` and `find` act on the page, and `parts` follows each new sharp picture.
- **Notes**: what a page keeps trying is told at most once a second, and the same line every 10 seconds; at once again after a
  `tap`, `key` or `go`.
- **A page that hangs**, or asks something without end, is left with `go`, `reload` or `back`: when it doesn't answer for 3
  seconds its script is stopped first (at `end` after half a second). Chrome gives pages of one site the same process, so a
  script that went on there would hold up the next page too. One that asks without end stops only when its tab closes: the
  address opens in a new tab in its place (without a way `back`). A page that hangs while it is already on its way to another
  one can't be stopped: when the server answered and nothing shows for 5 seconds, the address `go` gave opens once in a new
  tab, and when that doesn't show either, `error` `failed` says to close the browser. A "leave" question is waited for.
- **Saved logins** (`web_tab/saved.rs`, `secret.rs`, `session/passwords.rs`): board to window `logins` (`list`: `[{id, name, site}]`, empty when
  there is nothing to offer; else also `n`: counts the lists, `rect`: the field in shares of the picture, `site`, `account`: all are from the Google account;
  a row's `site` is "" for a login saved at this very address) after a tap or Tab to a login's field, and `save` (`id`, `site`, `name`, `update`, `account`: where it would go; `id: null` takes
  the question back) after a sign-in that seems to have worked with a login that isn't saved. Window to board: `login` (`id` of a row of the newest list) and `save` (`id`, `do`: "save", "no" or
  "never"). No message, error, log line or file of the board holds a password. Which logins fit: the same address, or another of
  the same registered name (public suffix list) with the same scheme and port; never Google's own. The frame with the field must be of the page's site too. All of it is
  checked again at the moment of filling: a page that moved on gets nothing (`note`). The password comes from Chrome by a tab of its own for a moment, whose address
  is `about:blank#ckanban-fill` or ends in `/.ckanban-fill`: the board's lists of tabs leave it out, every request in it is answered by the board, and no form is sent.
- **Known limit**: a right click, picking from a list and setting a date reach the page as events a script made
  (`isTrusted` is false), so a site can tell them from a person's, and a few ignore them.
- **Browser**: one the ticket's board allows, held like a task holds it. For one that takes one at a time it stands in the
  device queue as `web:<ticket id>` (its entries in the devices and turn answers have `kind: "web"` and the ticket's title).
- **Ends**: `end` closes the tab at once, a lost connection after 2 minutes (`resume` before that carries on), 30 minutes
  without the user doing anything with `closed` `idle`. A second window on the same ticket takes over (`closed` `ended` to
  the first). At most 8 are open at once, on all tickets (`error` `busy`). The tab also ends with the board's process. Through phone access
  the connection ends within about a second of switching it off or changing its host or login, like the terminal's.
  **Test hooks:** `CKANBAN_WEB_TAB_LOST_MS` and `CKANBAN_WEB_TAB_IDLE_MS` shorten the two times.

### The user's own browser on no ticket

`GET /api/board-browsers/:id/web` is the same WebSocket for a page of the user's own in that board browser: beside the Chat page,
on a phone, and for Look around and Sign in inside the app. The same callers as on a ticket pass, everyone else gets 403; 404 for an
unknown browser. No task sees it: `inUse` and `holders` leave it out, and the browser's Chrome window, Close and Remove close it first (Close and Remove leave a page on a ticket alone: 409).
One page and one sign-in per browser; another window takes over. `start` has no `browser`; `hold`, `pick` and `find` have no use here.
- `start` with `sign: true` (also with `resume`) is a **sign-in**: while a task works in the browser the window hears `wait`, then the
  browser is the user's as with a sign-in window: `plainWindow.app` is true, tasks wait, an ordinary restart waits, and at its end
  (`end`, "I'm signed in", 30 minutes, or the app gone for 2 minutes, also over a restart of the board) every task waiting for a
  sign-in carries on. A page of Look around can't start meanwhile (`error` `browser`), nor a Chrome window (409).
- A site whose login cookie changed after the user typed is in `signedInByHand`. Logins without an end date are kept at the next start of
  that Chrome, as after a sign-in window (`ckanban-keep-logins.json` in the browser's folder: a time and names of sites).
- What the user types is never saved or logged.

`POST /api/board-browsers/history` `{q}` gives the pages the user visited, for the address bar: the same callers as the WebSocket
(a run, an agent or another program gets 403; the Origin is needed). 200 `{pages: [{browser, browserName, url, title, at, own, site}]}`,
at most 8 for what was typed (at most 3 of one site in one browser), or with an empty `q` the last ones (at most 30).
- Two sources in each board browser: Chrome's own history, searched where it is and never changed, and the pages opened inside the
  app (`own: true`, `ckanban-history.json`; Chrome doesn't note those). `site`: the words are in the site's name.
- Words count where a word begins ("ads" finds `app-ads.example.com`, not `threads.example.com`); only when nothing does, anywhere.
- Left out: sign-in, invite and reset pages, search results, pages that stood for less than 2 seconds in the app, pages open during a sign-in, and what in an address may be a
  secret. Titles come from the pages: untrusted words. `q` is never saved or logged.

## System and misc

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/health` | | 200 `{claude, git, gh, pty}`, all booleans (whether each can be found or used) | |
| POST | `/api/debug/profile` | query `seconds` (default 15, 1 to 120) | 200 `{file, hot: [{fn, where, selfMs, totalMs}]}`: the report in `<data>/debug/` (Bun: a `.cpuprofile`; the Rust board: a macOS `sample` report, `totalMs` = `selfMs`) | 403 with `x-ckanban-run`, Host not localhost/127.0.0.1, Host on the remote port or the phone access listener; 500 a profile is already being taken |
| GET | `/api/events` | | event stream (above) | |
| GET | `/api/version` | | 200 `{version, latest, updateAvailable, url, install, justUpdated, host}` (update.ts): GitHub's latest release, asked at most every 6 hours. `install` is Update now's state (`UpdateInstall`, below); `justUpdated` is `{from, to, at}` (`at` ISO) when this daemon is the version the last update installed (from the board or `ckanban update`, `last-update.json`) at most 7 days ago, else null: the page shows "You're on v`to`" once per `at`. `host` is `"mac"` or `"linux"`, the computer the board runs on (the page calls it "Mac" or "computer"). **Test hook:** `CKANBAN_RELEASES_URL` replaces GitHub's releases address | |
| POST | `/api/update` | body ignored; user or live run (as `/api/restart/now`: the user's browser on this Mac or their phone through phone access) | 202 `UpdateInstall` with `state: "downloading"`, `alreadyRunning: false`: Update now started in the background (`rust/src/self_update.rs`, the same steps as `ckanban update`): the latest release's binary for this Mac's chip is downloaded and checked against the release's `SHA256SUMS`, its signature and that it starts and reports the release's version, then swapped in for the running binary, and a quiet restart is asked for (as `POST /api/restart`). Progress: `install` of `GET /api/version` and the `update.updated` event. 200 `UpdateInstall` with `alreadyRunning: true` when one is downloading or checking, or is installed and waits for the restart (single flight: nothing new starts) | 403 `{error}` not the user (a run, script or other program); 409 `{error}` a build from source ("dev"): `This board runs from source, so it can't update itself from the board. …` |
| GET | `/api/usage` | query `fresh=1` asks Anthropic now (still at most one call a minute) | 200 `UsageView` (usage-cache.ts), see "Plan usage" below | |
| GET | `/api/spend` | | 200 `SpendIndex.recent()` (spend.ts): `{ day, costUsd, boards }`, see "Today's spend" below | |
| GET | `/api/plan` | | 200 `{plans: {claude: {fiveHour, week}}, working, fetchedAt, error?, stale?}`, each window `{utilization, resetsAt, pctPerUsd}`, see "Plan %" below | |
| GET | `/api/plan/sessions` | `?session=&offset=&limit=&fresh=1` | 200 `{ready: false}` or `{ready: true, session, earlier, later, known, rows, total, biggest, rest}`, see "What used the 5 hours" below | 404 session not kept |
| GET | `/api/team-usage` | | 200 `{teammates: {name: Usage}, templates: {name: Usage}}`, `Usage {huddles, lastUsed, costUsd, recent: [{board, huddle, ticket, title, at, costUsd}]}` (newest first, at most 5), over every board's huddles, closed ones included | |
| GET | `/api/awake` | | 200 `{held: boolean}` | |
| GET | `/api/disk` | | 200 `{freeBytes, low, lowBelowBytes, checkedAt}`: free space on the disk holding the data folder (and the ticket copies), read with `statvfs` and kept a minute; `low` is `freeBytes < lowBelowBytes` (10 GB); `freeBytes` null (not low) when it can't be read. `CKANBAN_FAKE_FREE_GB` replaces the reading (tests) | |
| GET | `/api/disk/free-up` | | 200 `FreeUp {state: "idle" \| "running" \| "done", phase: "removing" \| "trimming" \| null, reportOnly, startedAt, finishedAt, bytesFreed, foldersRemoved, foldersTrimmed}`: the last Free up space (`state: "idle"` before any since the start) | |
| GET | `/api/disk-access` | | 200 `{supported, granted, notice, here}`: Full Disk Access on a Mac. `supported` false on other systems (then `granted` null, the rest false); `granted` read afresh by opening macOS's privacy database (never a popup), null when it can't be told; `notice`: macOS showed its "access data from other apps" popup for the board, the access isn't on and the notice wasn't turned down; `here`: this page may open the Mac's windows (the caller rule of `/api/screenshot`). Tests: `CKANBAN_TCC_LOG_BIN`, `CKANBAN_TCC_DB` | |
| POST | `/api/disk-access/open` | body ignored | 200 `{opened: true}`: opens System Settings at Full Disk Access, and while the access isn't on also shows the running program in Finder, to drag into the list | 403 `{error}` not a page on this Mac, or not the user's browser; 500 `{error}` a window didn't open |
| POST | `/api/disk-access/dismiss` | body ignored | 200 as the GET, `notice` false: "Don't show again", for every board | 403 `{error}` not the user and not a run or chat that proved who it is; 500 `{error}` not saved |
| POST | `/api/disk/free-up` | body ignored (`{}`) | 202 `FreeUp` with `state: "running"`, `alreadyRunning: false`: started in the background: clean copies of Done and deleted tickets removed (the start-up sweep), then every kept Done copy's packages removed without the 3-day wait (`git/trim.rs`), then the working files Claude Code left in the temp folder for finished tickets: packages, build output and clean code copies at once, the rest 14 days after Done (`git/work_files.rs`; no count of their own). `bytesFreed` adds up the sizes of what was removed; `reportOnly` true (with `CKANBAN_RUST_DELETE=0`) removes nothing and frees 0 (`foldersRemoved`/`foldersTrimmed` then count what would go). `error` is set when it stopped early. Progress: `GET` or the `disk.freeup` event | 200 `FreeUp` with `alreadyRunning: true` when one is running |
| GET | `/api/restart` | | 200 `{pending, waiting, mode, since, holdAt}` (see Runs below) | |
| POST | `/api/restart` | body ignored | 200 `{running, alreadyPending}`: restart once no run is active (quiet), merged into a restart already wanted (`alreadyPending: true`) | 501 not running as the daemon |
| POST | `/api/restart/now` | `{again?: true}`; user or live run | 200 `{running, cutOff}` (`cutOff`: everything it cuts off, `{kind, board, id, title, who?, carriesOn}[]`, `kind` `run`, `visitor`, `question` (an ask_ticket answer), `quickChat` or `huddle`): holds new work and restarts at once (a moment after answering); wins over a quiet wait. What has `carriesOn: true` goes on after the restart. The run or chat that asked is told once, in its next prompt, that the restart is done | 403 `{error}` neither the user nor a live run; 409 the same ticket or chat restarted less than 10 minutes ago (says when and what it cut off) and `again` isn't true |
| GET | `/api/claude/projects` | | 200 list of Claude Code projects (`listClaudeProjects`) each with `hasProfile` | |
| GET | `/api/claude/defaults` | | 200 `{model, effort, efforts}` plus `versions` (learned model versions) and `versionsSince` (family → when its current version was first seen in a run). `model`: the one Claude Code's settings pick for a new chat (null: its own pick). `effort`: what Claude Code uses with no model or effort picked; `efforts`: model name → what it uses for that model (see "Claude's default effort"). `?profile=<slug>`: the Claude settings in that board's folder count too | |
| GET | `/api/providers` | | 200 `ProviderInfo[]`, one per AI in the order claude, codex, gemini, grok: `{id, name, installed, removed, signedIn: boolean \| null, account: null, plan: string \| null, models: {id, label, efforts: string[], default: boolean, defaultEffort?: string \| null, resolved?: string, older?: true}[], newModels: string[], capabilities: {contextPanel, rewind, branch, terminal, connections, usageMeter, artifacts, slashCommands, contextTotal, aside, browser, steer}, usage}` (`rewind`: Rewind and Fork from here, Claude and Codex; `branch`: Branch, every AI; `aside`: Ask aside, its conversation can be copied while its run goes on). `removed`: the user took it out of "Your AIs"; nothing may offer or start it ("Removing and adding an AI"). Never an email. Claude's models are the ones the installed Claude Code lists itself (the `initialize` answer of `claude -p` in stream-json mode, no AI turn and no hooks; read at start, after an update and when its file changes, kept in `claude-models.json`): `id` is what a ticket saves (an alias such as `opus`, or a full name), `resolved` the full name behind it, `older: true` one Claude Code lists as an older version. Until that list was read once, the built-in aliases. `newModels` are the labels of models first seen in the last 7 days (`ai-models-seen.json`; the first list ever read for an AI is never new). Claude's `signedIn` is the board's own sign-in check (see "Claude's sign-in") as last seen, read at each request: `false` only when Claude Code reports it is signed out, `null` while that isn't known (not checked yet, or the last check failed or timed out), which counts as able to run. The hand-off, the teammate gallery and huddle seats use the same state. Setup is probed at start and kept; an answer older than 5 minutes is refreshed in the background (the request gets the kept one), so the route never waits on the tools except before the first probe ends. `usage` is Claude's plan usage as `GET /api/usage` last kept (no request to Anthropic). Codex's is its plan windows as last kept (from its runs' reports, else a background poll of `account/rateLimits/read` every 5 minutes while signed in; never asked on the request): `{kind: "plan", plan, windows: {id: "primary" \| "secondary", label: "5 hour" \| "weekly" \| ..., windowMinutes, usedPercent, resetsAt: ISO \| null, warn: usedPercent >= warnAt, full}[], warnAt: 80, warn, limitReached, limitType: string \| null, checkedAt: ISO, from: "run" \| "poll"}` (a window whose reset has passed shows 0%); signed in with an API key: `{kind: "apiKey", windows: [], ...}`; null when not found, signed out or not asked yet. A Codex run that hits its limit waits with `outcome: "limit"` and `limit.resetAt` from its full window (`limit.provider: "codex"`), and continues like Claude's. Codex's models and efforts come from its own `model/list` (`ultra` left out), `plan` from its `account/read`; not found: `installed: false` with no models; found but signed out: `signedIn: false`. Gemini (agy over ACP): models from `agy models`, one per model with the efforts its ids carry (`gemini-4-hydrogen` with low..xhigh, default effort high), `plan: null`, `usage` its weekly buckets from `agy usage --json` in Codex's shape (`id` the bucket's id such as "gemini-weekly", `label: "weekly"` (with more than one model group, the group's name first), `windowMinutes: 10080`, `usedPercent` = 100 x (1 - remaining_fraction), `plan: null`, `from: "poll"`, `limitType: null`), polled in the background every 5 minutes (30 when it fails or is signed out) and right away when a run hits the quota, null until the first answer or when signed out; a run that hits its quota waits with `limit.provider: "gemini"` and the reset agy names ("Resets in 2h30m0s"). Grok (`grok agent stdio` over ACP): signed in from `grok whoami`, models from `grok models` (only Grok's own `grok-*`, each with efforts low..xhigh, default high), `plan: null`, `usage` its monthly window from `grok usage --json` in Codex's shape (`id`/`label` the period, "monthly", `windowMinutes: null`, `usedPercent` as Grok gives it, `plan` Grok's plan name such as "Team", `from: "poll"`), polled like Gemini's; a run signs in with Grok's cached sign-in (`authenticate`, `cached_token`) and a run that hits its plan limit waits with `limit.provider: "grok"` | |
| POST | `/api/providers/refresh` | `{}` | 200, the same list after probing every AI again now ("Check again" after installing or signing in); also checks for newer versions of every AI tool (`GET /api/ai-tools`); waits for the probe and for a new check of Claude Code's sign-in | |
| GET | `/api/ai-tools` | | 200 `AiTool[]`, one per AI in the order claude, codex, gemini, grok, from what is kept (never waits on a tool or the internet): `{id, name, installed, version, latest, updateAvailable, checkedAt, managedBy: "own" \| "npm" \| "homebrew" \| "app" \| null, app: string \| null, update}`. `version` is what the copy the board runs reports; `latest` is null when it couldn't be found out (offline, or a copy inside an app), so a page never says "up to date" then; `checkedAt` ISO, when the newest version was last found out. `app` names the Mac app a copy belongs to ("ChatGPT"), which updates it. `update` is null or the last update since the daemon started: `{state: "waiting" \| "updating" \| "done" \| "failed", from, to, waiting, error, newModels: string[], startedAt, finishedAt}` (`waiting`: runs of the board using that AI). Checked at start, every 6 hours and by `POST /api/providers/refresh`; a tool updated elsewhere is noticed within about a minute. Each change is sent as `ai-tools.updated`. **Test hooks:** `CKANBAN_AI_VERSIONS_URL` replaces every address new versions are read from; `CKANBAN_AI_TOOLS=off` turns checks and updates off; `CKANBAN_OPEN_BIN` replaces macOS's `open` | |
| POST | `/api/ai-tools/:id/update` | body ignored; user or live run (as `/api/update`) | 202 `AiTool[]`: the update started in the background, with the tool's own `update` command on the copy the board runs (Homebrew's `upgrade` for a copy Homebrew installed). 200 the same list when that AI's update already waits or runs. An npm or Homebrew copy, and any Codex, first waits until no run of the board uses that AI (`state: "waiting"`), and runs that start during the replacement wait for it. `done` only when the tool then reports another version; its output is in `<data>/ai-update-<id>.log` | 403 not the user; 404 no such AI; 409 `{error}` not installed, nothing newer, or updated by its app |
| POST | `/api/ai-tools/:id/open` | body ignored; user or live run | 200 `{opened: "ChatGPT"}`: opens the app that updates this AI, on the board's Mac | 403 not the user; 409 not part of an app; 500 it didn't open |
| POST | `/api/pick-folder` | body ignored | 200 `{path, error?}` from the native folder picker: `path` null on Cancel; `error` (osascript's message) only when the picker couldn't open | |
| GET | `/api/version-history` | query `path` (absolute) | 200 `{git, repo, pending?}` (`pending: true` only while a saved request waits for this folder): `git` true when git is installed (else false); `repo` is `repoKind()` (`plain`, `empty`, `local` or `remote`) or null when git is missing or the folder doesn't exist | 400 path missing or not absolute |
| POST | `/api/version-history` | `{path}` (absolute), or `{path, cancel: true}` | 200 `enableVersionHistory()` result plus `repo`; 202 `{pending: true}` while runs edit that folder in place: the request is saved in `version-history-pending.json` and the board turns it on by itself (same checks again) once the last of them ends, then drops it (a failure is a comment on the newest of those tickets); `cancel: true` drops the request, 200 `{pending: false}`. From the hold until it is on, tickets that would edit that folder in place wait (a direct start is refused with a plain message) | 400 path, 400 git not installed, 404 folder missing, 409 version history is being turned on there right now, 500 git failed |
| GET | `/api/cron/preview` | query `expr` | 200 `{valid, error, summary, next: ISO[3]}`; invalid gives `valid:false` with `error` | |
| POST | `/api/bug-report/draft` | `{profile?, ticketId?}` | 200 `draftReport()` (bugreport.ts) | `BugReportError` status |
| POST | `/api/bug-report` | `{title, description, include?: string[], attach?: ("ticket"\|"log")[], source?: "ui"\|"ai"\|"cli", profile?, ticketId?, preview?}` | 201 when an issue URL came back, else 200; `submitReport()` result. The issue is public: source `ai` or `cli` sends only `env` plus the ticket parts named in `attach`; `include` alone adds none (programs from before `attach` always fill it). Source `ui` (also a missing one) sends the parts `include` names: without a list only `env`, with an empty one none. `preview` with anything but false or null: nothing is sent, 200 `{preview: true, title, body, screenshots}` with the exact text; the ticket parts it showed (also that there was no log) are the ones a later report from `ai` or `cli` on that ticket sends (24 hours, until a restart). `attach` with a part not shown that way answers as a preview, with `unseen: true`: the same call again sends it | `BugReportError` status |
| POST | `/api/bug-report/preview` | as `/api/bug-report` | the same as with `preview: true`; `ai` and `cli` use this address, where a board from before it answers 404 instead of filing the report | `BugReportError` status |
| GET | `/api/inbox` | | 200 array, oldest wait first: `{profile, profileName, id, title, attention, ask?, snoozedUntil?}` over every board. `ask`: what the last reply asks (its last bold question, else its last bold sentence, at most 200 letters), only while `attention` is a new reply or a question asked in words, and left out when the reply has none. An open question form: its first question (at most 200 letters). A waiting Send card (or one that failed or is unsure): `To <to> on <where>: ` and the message's start (at most 200 letters in all), the first waiting one. Neither while `attention.step` says that a task is the reason. Work to check (kind `review`): `Try this: ` and the ticket's `tryIt` text (at most 200 letters of it), the card's "No way to try this given…" when that text is empty, nothing without a `tryIt`. Label `Blocked`: why, the ticket's `error`, else the start of its last reply. Label `Run failed`: the first line of the ticket's `error`, a raw technical one as a plain sentence; nothing without an error, for a main ticket's failed task, or while the ticket has a `recovery` | |
| GET | `/api/activity` | | 200 `{now, stuckAfterMs, commandStuckAfterMs, counts: {needsYou, stuck, working}, items}` over every board: what the Mac menu bar app shows (below) | |
| GET | `/api/activity/history` | query `kind?` (`look`, `finished`, `sent`, `scheduled` or `learned`; left out: all), `before?` (the `before` of an earlier answer), `limit?` (1..100, default 30) | 200 `{rows, before, missing}`: what the AIs did, on every board, newest first, for the Activity page (see "Activity page" below) | 400 unknown `kind`, a `before` that isn't one, a `limit` that isn't a number from 1 to 100 |
| GET | `/api/tickets` | query `scope=open` | 200 command bar rows of every open ticket on every board (`index/cmdbar.rs`): the light row below, plus `tracking: true` for one on Tracking only and `familyWorks: true` for a main ticket whose tasks work (its card can then sit in In Progress) and `waitsForRestart: true` for finished work that waits for the restart and `restsAtLimit: true` for a ticket its own usage limit stopped that goes on by itself (each left out otherwise). Whether a ticket waits on the user isn't in the row: the page takes it from `/api/inbox` | 400 other scope |
| GET | `/api/tickets` | query `scope=done`, `q`, `board?`, `limit?` | 200 best-matching Done rows; the words of `q` match a title in any order, each at the start of a word | |
| GET | `/api/tickets` | query `scope=find`, `q?`, `status?`, `doneSince?` (a time, ISO), `tool=1?`, `limit?` (50, at most 200), `after?` (a `next`) | 200 `{tickets: [{board, boardName, id, title, status, doneAt, running, needs, ask, said, since, who, handle, parentId, rests}], total, next}`: tickets of every board together, newest first (by id: the ids of one day have no order), from memory. With `q` every word must be in the title, description or id (any order and case) and finished tickets count too; without it open work. `doneSince`: only tickets that are Done and were finished then or later (one without a `doneAt` is left out), latest finished first; `next` is then `<doneAt>/<id>/<board>`, and `after` takes only that form. `doneAt`: null unless Done. `needs`: the attention label or null; `ask`: what a ticket that asks or is stuck says (at most 200 characters, "…" when cut), else null; `said`: the last words of a ticket that waits with a new reply, or a "Needs your answer" of its own, in which no question was found, as one plain line (cut the same way), else null: show it as no question; `since`: since when it waits with that (ISO), null without `ask` and `said`; `rests`: the usage limit it stands at, as in "Chat page", else null; `who`: who sits at its desk (an id), `handle`: its name; `next`: `<id>/<board>` or null | 400 wrong status, a `doneSince` that is no time or stands with another `status` than `done`, or its wrong `after` |
| GET | `/api/tickets` | query `scope=since`, `since` (ISO time), `limit?` (finished rows, default 30, at most 100) | 200 `{tickets, total, counts: {needs, finished, working}, boards}`: the "Since you left" window. Every board's cards whose own `updatedAt` or a hidden task's is after `since`, or one of whose tickets runs now; a task without its own card counts for its main ticket's card, hidden sub-cards are left out. Each card is in one group: `needs` (waits on the user: `attention` as in the Inbox), else `working` (one of its tickets runs), else `finished` (a run ended (`runEndedAt`) or it moved to Done (`doneAt`) after `since`); other changes aren't listed. Sorted needs, working, finished, newest `at` first; `total`, `counts` and `boards` (how many boards have rows) count every card, `tickets` has all of needs and working and only the first `limit` finished ones. Row: `{profile, profileName, id, title, status, group, line, at, changedAt, attention?, via?}`: `line` is what the ticket asks, to try or is blocked by ("Blocked: …", "Run failed: …"), as the Inbox's `ask`, else the attention label (needs), the latest step `lastActivity` (working), or Claude's last message, else its last result comment, else `lastActivity` (finished, without a `CKANBAN_RESULT:` line, capped at 4000); `at` is `attention.since`, `runStartedAt` or the end time; `via` `{id, title}` is the task that decided the group when it isn't the card. Fast on big boards: only the in-memory index is walked, and only sent finished rows read a file | 400 `since is required (an ISO time)` |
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
  with enough activity; null without history: show dollars), `working` (tickets running), `fullUntil` (ISO: until when
  Claude tickets wait for a limit, the earliest reset over every account that may take over, as in the tickets'
  `limit.resetAt`; null while Claude can work) and `credit` ("Use extra credit": on, only new tickets wait).
- What used the 5 hours (`GET /api/plan/sessions`): the tickets and chats that used one 5-hour session, on every board.
  `ready: false`: the board still reads its logs after a start, ask again. `session` (query): an id from `earlier` or
  `later`; without it the one going on now (`session: null` when none is). Only that one and those that ended within
  7 days; another id gives 404. `earlier` and `later` are the ids beside it (`later: "now"` for the current one; null: no
  further). `session: {id, current, start, end, percent, seenAt}`, `percent` as Claude last said. Parts with the same
  reset time (an account left and used again) are one session.
  - `rows`: biggest share first, `offset` and `limit` (5 when missing, at most 200) of `total`: `{kind: "ticket" | "chat" |
    "chatPage", board, boardName, id, title, bot, percent, working, parts}`. A ticket below a main ticket counts in the
    row of the highest main ticket above it; `parts: [{id, title, percent, working, own}]` then has the main ticket's own
    work first (`own`, also at 0) and each ticket below it that ran. `parts` is empty for one that ran alone. `biggest`:
    the biggest row's percent.
  - `rest: {percent, kinds}`: everything on this computer that has no row. `kinds` names what is in it, biggest first:
    `alerts`, `dreaming`, `huddles`, `trials` (sessions that tickets started themselves), `deleted`, `terminal`. For the live session this can be
    empty until the first log scan finishes. A session requested by id returns `ready: false` until then.
  - `known: false`: the session's cost isn't known (yet); then no rows and `rest: null`.
  - The shares are estimates: Claude gives one percentage for the account, and cost splits it. In a finished session the
    rows and the rest add up to `percent`. In the current one a ticket's share is its Usage tab's `now`, and use since
    `seenAt` counts too, so they can add up to a little more.
  - Asking for the current session makes the background job catch up soon (through the usage cache, so Anthropic isn't
    asked more often); `fresh=1` waits up to 8 seconds for it.
The history is `plan-windows.json` in the data folder (see data-files.md); limits that stop work stay in dollars.

**Today's spend (`GET /api/spend`).** `{ day: "YYYY-MM-DD" (local), costUsd, boards: { slug, name, costUsd }[] }`,
one entry per board in board order (a teammate's own board only when it spent anything today), then `{ slug: "~helper", name: "Alerts", costUsd }` when the alerts job spent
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

### Messages sent once

The page gives each message to a ticket or an existing quick chat an id (`requestId`, a UUID) and repeats it when it
tries again after an answer that never came. On ticket `POST /chat`, `POST /chats/:cid/messages` and the Chat page's `.../messages`, an id that went in
before does nothing: the answer is the ticket (202) or chat (200, on the Chat page 202) as it is, with the same `guestTurn` when it named a
guest, and with the mark `sentBefore` (ISO time it went in, the board's clock). No other answer has that mark. It says the
message was accepted then, even if a Discard or a Rewind took it out since. Two requests with one id at the same time: the second waits for the first, at most 30 s, then 503. An id counts
only once its message was accepted, so a refused message can go in with the same id. Ids are kept 7 days, at most 200 a
chat, across restarts (`sent-ids.json` in `data-files.md`). Only for the user's own page (`x-ckanban-source: ui`, no run,
huddle or remote agent): anyone else's `requestId` is ignored. A new quick chat's first message (`POST /chats`) has no
such check. The immediate restart above keeps its own rule: a used id is refused with 409.

The page keeps an unconfirmed message in localStorage (`ckanban.sending.<chat>|<id>`, 7 days) and gives up on a send
after 30 s (`web/src/features/chat/SendRecovery.tsx`). Only an answer with an `id` (the ticket or chat itself) confirms a
message; any other 2xx is as unclear as none. On `sentBefore` the page looks for the message among those waiting and in the
chat, page by page back to that time (`findSent.ts`, at most 10 pages). Found: the box goes. Not there: "This went in
earlier and was removed since.", and Send again sends the words with a new id. Still at work or the look-up failed: the box
stays as it was. Not to be settled, or 7 days after the first try: "Delivery unknown. Check chat history before retrying."

### New tickets made once

New ticket gives each ticket an id (`requestId`, a UUID) and repeats it when it tries again after an answer that never came
(contract test `test/contract/ticket-made-once.test.ts`). On `POST /tickets` an id that made a ticket before makes none:
200 with that ticket as it is, whatever the repeated body says, and the mark `sentBefore` (ISO time it was made). When that
ticket is no longer on this board (deleted, or moved to another one) the answer is 410 with the reason, and none is made.
Two requests with one id at the same time: the second waits for the first, at most 30 s, then 503. An id counts only once
its ticket was saved, so a refused ticket's id stays free. Kept 7 days, at most 200 a board, across restarts
(`new-ticket-ids.json` in `data-files.md`). Only for the user's own page (`x-ckanban-source: ui`, no run, huddle or remote
agent): anyone else's `requestId` is ignored, so an older page and AIs make tickets as before.

`GET /api/profiles/:slug/new-tickets/:requestId`: 200 `{made: false}` or `{made: true, ticket}` (its id, null when it is no
longer on this board); waits like a repeat while the ticket is being saved; 400 for anything but a UUID, 404 for an unknown
board. A server from before this answers 404 to all of it: the page then keeps what it has and asks again after the live
connection came back.

The page keeps the form in localStorage (`ckanban.newTicket.<slug>|<id>`, 7 days from the first try) from just before the
request until a clear answer, and gives up on a save after 30 s (`web/src/features/board/unsentTicket.ts`).

### Activity for the menu bar

`GET /api/activity` (contract tests `test/contract/activity.test.ts` and, for a stalled run, `runs-control.test.ts`) answers from memory and the Inbox's own rows,
never by reading every ticket, chat or log, so the Mac menu bar app can ask every few seconds. `items`, in this order:

- `state: "needs_you"`, `kind: "ticket"`: the Inbox's rows that aren't snoozed or a stalled run (oldest first), with
  `reason` (the attention's `label`) and `since`; `startedAt` and `lastOutputAt` are null.
- `state: "stuck"` or `"working"`: the work going on now, one row per ticket (a run and its huddle helpers share
  one), oldest start first, skipping tickets already listed as needing the user. `kind` is `run` (work, a follow-up, a
  scheduled ticket), `chat` (a chat reply or Planning chat), `huddle` (only huddle helpers are working on the ticket)
  or `job` (a scheduled command; `id` is the ticket that set it up or null, `title` the job's name; never stuck).
  `startedAt` and `lastOutputAt` are ISO times. Stuck: no output for `stuckAfterMs` (10 minutes), or
  `commandStuckAfterMs` (30 minutes) while a command or background task the run started is still going, or the
  board's own watchdog marked the run `stalled` (the Inbox lists such a run too; here it is only "stuck", and
  `startedAt` and `lastOutputAt` are null when its work is no longer known). A session waiting between turns is not listed.
  `CKANBAN_STUCK_MS` in the daemon's environment sets both thresholds (tests).

Each item also has `profile`, `profileName`, `id`, `title` and `who`; a click opens `<board>/#/<profile>/<id>`. `who` is
`{bot, name, ai}` as in a row of the Activity page below, or null when nobody is known (a scheduled command). The Activity
page's "Working now" is the items whose `state` is `working` or `stuck`.

### Activity page

`GET /api/activity/history` answers what the AIs did on every board, newest first. Whoever may read `GET /api/sent-messages`
may read it; the page of someone a ticket is shared with gets nothing from it. It saves nothing new.

```json
{"rows": [
  {"key": "ticket:shop/t_20270102_ab12", "kinds": ["finished", "scheduled"], "at": "2027-01-02T08:00:41.000Z",
   "who": {"bot": "0f3c", "name": "pip", "ai": "claude"}, "board": "shop", "boardName": "Corner bakery",
   "title": "Morning check of new orders", "text": "Three new orders, all with a date and a phone number.",
   "outcome": "finished", "open": {"to": "ticket", "board": "shop", "id": "t_20270102_ab12"},
   "origin": {"kind": "schedule", "id": "k3x9", "name": "Morning check"}},
  {"key": "look:0f3c/1180", "kinds": ["look"], "at": "2027-01-02T07:00:12.000Z",
   "who": {"bot": "0f3c", "name": "pip", "ai": "claude"}, "board": null, "boardName": null,
   "title": "Nothing to do", "text": "No new tickets.", "outcome": "nothing", "fold": "look:0f3c", "open": {"to": "here"}}],
 "before": "2027-01-02T07:00:12.000Z~look:0f3c/1180", "missing": ["sent"]}
```

- **Order and pages:** by `at`, newest first, equal times by `key` (descending). `before` is that pair for the last row sent,
  and the next page holds only rows after it in this order, so equal times never skip or repeat a row. The page sends it back
  as it is. Null: nothing older. Every `at` is UTC with milliseconds, so text order is time order.
- `key`: the same for the same row in every answer: `ticket:<board>/<id>`, `look:<bot>/<place>`, `sent:<place>`,
  `schedule:<board>/<schedule>/<place>` (`place`: where its line starts in the file), `dream:<date>/<night>/<board>`. A ticket
  that finishes again keeps its key with a later `at`, so the page shows the newer one only. Dreaming numbers nights
  from 1 within each date. Its key uses `*` for all boards together and `!` for a failure without a board.
- `kinds`: every button it shows under besides All. `kind` keeps the rows that have it.
- `who`: `bot` the teammate's id (null: an older ticket has none), `name` its handle without `@` (null when the teammate is
  gone and its name isn't known), `ai` the AI's id or null. Null for Dreaming.
  Tickets and sent messages with a ticket use the conversation's AI (Claude for an older started conversation without a
  saved AI), then the board's usual ticket AI selection. An older ticket never inherits today's default teammate.
  A schedule without a teammate uses its configured AI or the board's fallback AI.
- `board`, `boardName`: null when the line belongs to no single board.
- `outcome`: `finished`, `failed` (could not finish), `asked` (stopped to ask the user), `blocked`, `limit` (stopped at the AI's
  usage limit), `stopped` (someone stopped it), `did` (a round did something, or a schedule ran and its ticket is gone), `nothing` (a round or a scheduled check found
  nothing), `sent` or `learned`.
- `text`: what came of it, in plain words, "" for none. Cut at 300 characters for a row that opens a ticket; whole for one that opens in place.
- `fold`: only on rows with `outcome: "nothing"`. Rows with the same `fold` on one local day show as one line; the page does
  this, since only it knows the user's local day.
- `open`, what a tap does: `{to: "ticket", board, id}`, `{to: "dreaming", board, date}` or `{to: "here"}` (it opens in place).
- `origin`: only on a ticket that a round or schedule started: `{kind: "look", bot, name, how}` (`how`: `round` for the round's own
  ticket, else `started` or `continued`), `{kind: "schedule", id, name}` or `{kind: "job", id, name}`. `name` is null when it is gone.
- `via`: `{id, title}` when a task without its own card finished last: the row is its main ticket's, `who` and `text` the task's.
- `message`: only on `sent` rows: the whole row of `GET /api/sent-messages`.
- `learned`: only on Dreaming rows: how many changes of that night stand (an undone one doesn't count).
- `missing`: the kinds that couldn't be read for this answer, [] when all could. The other kinds still come. The answer is never a
  500 because one kind failed. A file that doesn't exist yet is empty, not missing; a damaged line is left out.

Where the rows come from:
- **Tickets** (`finished`, always; also `look` or `scheduled` by `origin`): one per card, at the later of its run's end and its move to
  Done, its hidden tasks counted in, from the ticket index in memory. A card that no AI ever worked on has none. A ticket in
  Done reads `finished` unless its last run failed or was stopped.
- **Look around** (`look`): each teammate's `look.activity.jsonl`, the rows without a ticket line of their own.
  A round linked to an existing ticket opens that ticket, or its main card for a task without its own card.
  A round with no ticket or a deleted ticket opens here. A ticket link takes precedence over folding.
- **Sent** (`sent`): `sent-messages.jsonl`, every row.
- **Schedules** (`scheduled`): `schedules/<id>.history.jsonl`: checks that found nothing, failed starts, and runs whose ticket was deleted.
  A fired entry whose ticket is gone has outcome `did` and shows its note or "Its ticket was deleted."
  Edits and skipped runs aren't activity. A Look around schedule is left out here: its rounds are in the teammate's file.
- **Dreaming** (`learned`): one per night and board with a change that stands, and one without a board for a night that failed.
  For a failed night, `text` is empty and `title` gives the reason, or "The reason isn’t known." if absent.
  Even for older records, code `stopped` displays "The board stopped before Dreaming was done."
  The first change that stands on that board that night supplies `title`. For one change `text` is empty. For more,
  `text` is "And: " followed by the remaining titles joined with "; ".
  On days with several runs, the reviewers' saved answers identify which changes belong to which night. After those
  answers expire, count unassigned changes once under the last successful run that day (the first run if none succeeded).

## Attachments

Handled before the JSON content-type rule.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| POST | `/api/attachments` | raw bytes; `content-type` an image type from `IMAGE_TYPES` or `application/octet-stream`; header `x-file-name` | 201 `{url: "/api/attachments/<name>", path}`, and `incomplete: true` when a JPEG or PNG clearly stops before its end (it is saved as it came) | 415 other type; `AttachmentError` status (size etc.) |
| GET | `/api/attachments/:name` | query `download` (present), `name` (shown file name); header `range` (one `bytes` part) | 200 file bytes with its type, `nosniff`, `content-security-policy: sandbox`, `cache-control: private, max-age=31536000, immutable`; `content-disposition` attachment for downloads and Office files, inline when only `name` is given; `accept-ranges: bytes`. With `range`: 206 with that part and `content-range` (several parts, another unit or `if-range`: the whole file) | 404 not found; 416 with `content-range: bytes */<size>` for a part the file doesn't have |
| GET | `/api/attachments/:name/info` | | 200 `{size}` | 404 |
| GET | `/api/attachments/:uploadId/arrived` | the `x-upload-id` of an upload | 200 `{bytes}`: how many bytes of it have reached the board, `null` when no such upload is open (never seen, saved, or broken off). The page goes by this and by the `upload.arrived` event before it gives up a try that looks still: a browser counts bytes as sent once they are in its own send buffer | |
| GET | `/api/screenshot` | | 200 `{available}`: true only on a Mac, on the board's own port, from a loopback caller with no forwarding header (`x-forwarded-for`, `forwarded`, `x-real-ip`, `cf-connecting-ip`, `tailscale-user-login`) | |
| POST | `/api/screenshot` | no body; same caller rule as `available` | 201 `{url: "/api/attachments/<name>.png"}` after the user drags a region (`screencapture -i -x`); 200 `{cancelled: true}` after Esc, a click without a drag, or 5 minutes open | 403 `{error}` not this Mac (phone access, Cloudflare, forwarded) or not a Mac, before any capture starts; 409 `{error}` another capture is open; 500 `{error}` `screencapture` failed (Screen Recording not allowed) |

Any other method or shape under `/api/attachments`: `404 {"error":"not found"}`; there is no list or delete route. A
name that isn't a generated one (`<32 hex>.<ext>`, so no `../`) or a missing file: `404 {"error":"attachment not
found"}`, also for `/info`.
- Upload errors (`AttachmentError`): `415` for another content type or a file kind that can't be attached (the
  extension comes from `x-file-name` when it has one, else from the image type), `400 file is empty`,
  `400 file is not a valid <EXT> file` (first bytes don't match: PNG/JPEG/GIF/WebP/PDF magic, a zip for Office files,
  no NUL in the first 8 KB of text), `413 file is larger than 25 MB` (exactly 25 MB is accepted).
- Recordings (mp3, m4a, wav, ogg, opus) must hold that kind of sound; m4a without a sound track, or a video, is refused.
- An mp4 must have a picture track (its headers are read, not the whole file).
- Served types: images with their type, PDF, Office files, recordings and videos (`video/mp4`) with theirs (`.opus` as `audio/ogg`), every text or code kind (`.html` too) as
  `text/plain; charset=utf-8`.
- Attachments are files of the data folder, not of a ticket: deleting a ticket deletes the ones its description,
  comments, queued messages and chat transcript refer to; moving a ticket to another board keeps the same names.

## Speech to text

The microphone button in the message box. The user's own Mac turns a recording into text with a downloaded program
(whisper.cpp) and model; nothing goes to another service. Handled before the JSON content-type rule, on every listener
where the user's own pages work (this Mac, phone access, Cloudflare), never on the share port.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/speech` | | 200 `Speech` | |
| POST | `/api/speech/download` | no body | 202 `Speech`. Starts the one-time download, or goes on with one that broke off; while it runs or once it is ready, it changes nothing | 409 `{error, code: "unsupported"}`; 507 `{error, code: "disk"}` too little free space |
| PUT | `/api/speech/text/:id` | raw bytes, `content-type: audio/wav`: 16 kHz, mono, 16-bit PCM. `:id` is a UUID the page makes | 202 `SpeechText`. A new PUT replaces an unfinished upload or retries a failed job. Once queued, working or done, the same id returns its state and starts nothing twice | 400 `{error, code: "sound"}` not that format, empty or cut short; 404 `code: "gone"` on the replaced or cancelled upload; 408 `{error, code: "uploadTimeout"}` if the whole body takes over 120 seconds; 409 `code: "notReady"`; 413 `code: "tooLong"`; 415 another type; 429 `code: "busy"` |
| GET | `/api/speech/text/:id` | | 200 `SpeechText` | 404 `code: "gone"`: never seen, over 10 minutes old, or the board restarted: send the recording again |
| DELETE | `/api/speech/text/:id` | | 204, also when there is none: stops the work and deletes the recording | |

`Speech`: `{state, bytes, total, error?}`. `state` is `unsupported` (not a Mac; `error` says why), `missing` (nothing
downloaded), `downloading`, `checking` (checksums and, after download, a trial run), `failed` (`error` in plain words; download again to go on) or
`ready`. `bytes` of `total` cover the program and the model together; `total` is known before the download starts.

`SpeechText`: `{state, text?, error?}`. `state` is `waiting`, `working`, `done` (with `text`, trimmed; `""` when nobody
spoke) or `failed` (with `error` in plain words). The page asks every second. The work isn't tied to a request, so a slow
Mac or a lost connection doesn't lose the text.

- Limits: 5 minutes of sound, which is 9.6 MB (32,000 bytes a second). Long enough for any message, small enough for a
  phone's upload and for memory. One recording is worked on at a time and 4 wait.
- A trial run with synthetic sound prepares the Mac for faster transcription. It can fail or time out after two
  minutes without blocking setup. On restart the Mac repeats it in the background once the files pass verification.
  The state is already `ready` then, and recordings can queue behind that run.
- The Mac's copy of a recording is deleted as soon as its work ends (`done`, `failed`, stopped) and at the board's start.
  The page keeps its own copy until the text arrives, and sends it again on Try again. Text is only kept in memory.
- The language is found automatically.
- Every `error` is for the user; a transcript or a recording never goes into a log.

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
  A connection opened while phone access is off carries one answer, with `connection: close`.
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
  in `stopped` (also on the 500 whose list couldn't be saved). New board writes are rejected immediately. Cancellation waits for
  already accepted writes to finish, even if the caller disconnected. The board indexes outstanding work by
  `startedBy.remoteAgentId` independently of the newest 200 touched tickets in `remote-agents.json`. For older
  tickets with only the name, it checks that name and the key's recorded ticket list at upgrade. Each stopped ticket
  stays where Stop leaves it and gets the note `Run stopped because the remote agent "<name>" was revoked.`
- DELETE also moves back to Backlog every ticket in Ready waiting for a free slot (not running
  yet) and that the agent queued, so it never starts, and answers how many in `queued` (also on the 500). The agent
  queued it when its `startedBy` still identifies it (written when the agent moves it to Ready or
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
  A run it starts (create in ready, a move to ready or in progress, a chat) has `startedBy: {remoteAgent: <name>, remoteAgentId: <id>}`.
  A ticket made this way also has `remoteAgent: <name>`, and changing a title or description sets
  `remoteAgentEdit: <name>`; with either, the run's first prompt (and a fresh session's, a fresh chat's, a tool ticket's, a Planning
  chat's) says near the top that the ticket's text came from that remote agent, not the user, and is outside input. A Planning chat the board starts on a ticket an agent made doesn't say the user moved it there.
  A comment starts `From the remote agent "<name>": `, and a chat message reaches the
  ticket's Claude as `Message from the remote agent "<name>" (not the user): <text>`, shows the agent's name as its
  sender, and never counts as the user's reply. `list_jobs` shows an agent a command job's name, time, state and exit
  code, but `(hidden from remote agents)` for its command and no output.
- Each tool call is appended to the agent's log and counted (`lastUsedAt`, `actions`), off the request path.

## Sharing a ticket

The user shares one ticket (with its tasks) by a link. A person opens it at a second web address, types a name, is let
in, and reads the ticket and writes to it. What they write reaches the ticket's AI only when the user sends it, or, for a
person the user switched on (`auto`), when a check found nothing in it that is the user's to decide (see "Sending without asking").
On screen such a person is a colleague, never a "guest" (that is a visiting AI teammate). Records are in
`data-files.md` (`shares.json`, `share-messages.jsonl`).

**Fourth listener (share port).** `CKANBAN_SHARE_PORT`, else `sharePort` in `config.json`, else port + 3, on `127.0.0.1`
only. It listens while a ticket is shared and for 24 hours after the last share ended. `cloudflared` sends the share
address there and the board's own address to the gate port, both in the tunnel's one ingress list (always written
whole, the board's own name first). Every answer carries `x-ckanban-listener: share`. Nobody on this port is ever the
user: `userOnly`, `user_on` and `cloudflare_user` are not used and there is no way to pass them.

- `Host` must be the share address; a change (and nothing else) needs `Origin: https://<share address>`, exactly.
- A request with `x-ckanban-run`, `x-ckanban-huddle-agent`, `x-ckanban-quick-chat`, `x-ckanban-ask`, `x-ckanban-agent`,
  `x-ckanban-agent-pass`, `x-ckanban-team-pass` or `tailscale-user-login`, and any upgrade, is 404.
- Only the routes under "The colleague's page" and "What a person may read" answer. Everything else, and every ticket
  outside the share, is `404 {"error":"not found"}`, the same words whatever the reason. The path is normalised,
  decoded once and split, its ids checked, and the board's route is called with a path and query built anew from the
  checked parts, never with the caller's text. A new board route is closed here until it is added to the list.
- Every answer: `cache-control: no-store`, `x-robots-tag: noindex`, `referrer-policy: no-referrer`, `nosniff`; the page
  also a `content-security-policy`: `script-src 'self'` (no script inside the page's HTML), `style-src 'self'
  'unsafe-inline'`, `object-src 'none'`, `form-action 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`. A file of
  the ticket has `content-security-policy: sandbox`.
- Ending a share, Remove and Leave send `share.ended` and close that person's connections within 2 seconds.

**The link.** `https://<share address>/t/<share id>#<secret>`. The share id is 10 letters and digits; the secret is 43
base64url characters (32 random bytes). The part after `#` never reaches a server by opening the link, so it is in no
log and no preview. The board keeps the secret's SHA-256 only, so it can give the link out once, in the answer that
made it: the page that made it keeps it in that browser for Copy; elsewhere only "Make a new link" gives one.

**The person's pass.** `join` sets the cookie `__Host-ckshare-<share id>` (43 base64url characters, `HttpOnly; Secure;
SameSite=Strict; Path=/`, 30 days); the board keeps its SHA-256. Remove
also sets `ask`, since without the cookie the same person looks new. A person who was removed, wasn't let in or left while waiting has to be let in again, also where `ask` is off. A route with a ticket id uses the pass whose share
covers that ticket; attachments and avatars any pass that is in.

### The user's side

On the board's own listeners (this Mac, Tailscale, Cloudflare). All user only: 403 for a run, a chat, an agent or
another program, also with a live pass (inviting people is the user's alone). GETs need no Origin.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/shares` | | 200 `{shares: ShareView[], address: ShareAddress, ownerName: string \| null, unsaved: boolean}`, also the `shares.updated` event. `unsaved`: see "Not saved" | |
| GET | `/api/profiles/:slug/tickets/:id/share` | | 200 `{share: ShareView \| null, address, ownerName}` | 404 |
| POST | same | `{ownerName, ask}` | 201 `{share, link}`. Waits for Cloudflare to take the address (up to 20 s) | 400 name; 409 with `code`: `no-address` (set the board's web address up first), `name-taken` (a record the board didn't make has that name; `hostname` says which), `cloudflare` (its words in `error`), `port` (another program has the share port; Cloudflare isn't asked), `not-shareable` (Done, or a task: share its feature), `already` (shared already) or `too-many` (20 shares) |
| PATCH | same | any of `{ask: boolean, ownerName: string, keep: true}`; `keep`: asked again after another quiet day | 200 `{share}` | 400, 404 not shared |
| DELETE | same | | 200 `{ended: true}` | 404 not shared |
| POST | `.../share/link` | `{}` | 200 `{share, link}`: a new secret, the old link stops, people who are in stay in | 404 |
| POST | `.../share/joins/:personId` | `{answer: "let-in" \| "not-now", name}`; `name`: the one the user saw, needed for `let-in` | 200 `{share}` | 400; 404 no longer asking; 409 `{error, name, share}` they have another name now (`name`) and stay outside |
| PATCH | `.../share/people/:personId` | `{auto: boolean}`: "Send without asking me" for this person | 200 `{share}` | 400, 404 not in; 500 turning it on can't be saved. Turning it off always answers 200 and counts at once; the board keeps trying to save it (`unsaved`) |
| DELETE | `.../share/people/:personId` | | 200 `{share}`, with `ask: true` from now on | 404 |
| GET | `.../share/messages` | `before?` | 200 `{messages: ShareMessage[], before}` newest page first, 50 a page, each page oldest first; `before` is opaque, null at the start. Also after the share ended | |
| POST | `.../share/messages/send` | `{items: {id, version}[], text?, via?: "ticket" \| "card" \| "banner" \| "alert"}`; `text` (the user's edit) only with one item | 202 `{messages}`: state `counting` until `goAt` (10 s), then the AI gets them as one message | 400, 404, 409 changed, sent or skipped meanwhile |
| POST | `.../share/messages/:mid/undo` | `{}` | 200 `{messages}`: every message of that Send waits again, also one that was skipped before | 409 too late |
| POST | `.../share/messages/:mid/skip` | `{}` | 200 `{messages}` | 404, 409 |
| DELETE | `/api/profiles/:slug/tickets/:id/key-cards/:uuid` | | 200 `TicketView`: "Remove this key" on a box a colleague filled in. The keys that box saved leave the board's store, each only while it still has the value from that box; `keyCards[uuid].removed` is the time, `kept: string[]` the names that stayed because they have another value now | 404 no such box, or the user filled it in; 409 removed already |
| POST | `/api/shares/address` | `{hostname}`: one name under the board's own domain, for the next share | 200 `{address}` | 400, 409 `name-taken`, or while something is shared |

- `ShareAddress`: `{state, hostname, error?}`. `state`: `none` (the board has no web address), `ready` (nothing shared now),
  `opening` (made; the board hasn't reached it from outside yet), `open`, `failed`. The default name is the board's own with
  `-share` after its first part (`leo.ckanban.dev` gives `leo-share.ckanban.dev`).
- **Lost port.** When another program has the share port (after a restart, say), the board takes the share address out of
  the tunnel's list, keeps its own name in it, and `ShareAddress` is `failed` with the reason. It looks every 2 seconds
  and puts the address back once the port is free.
- **Not saved.** Stop, Done, Remove, Leave and Not now count at once, also when `shares.json` can't be written: `unsaved`
  is true, the board tries again every 2 seconds and alerts the user once after 4. If it starts again before that, every share
  has ended (`shares.unsaved.json` in `data-files.md`) and the user is alerted. Whatever lets somebody in or shares
  something is refused (500) while it can't be saved.
- `ShareView`: `{id, profile, profileName, ticketId, title, ai, since, ask, quiet, lastVisitAt, people: SharePerson[], joins:
  {id, name, at}[], waiting: ShareMessage[]}`. `quiet`: more than a day without a visit, nobody here. `waiting`: at most
  the oldest 20, for the card, the banner and the alert. `ai`: the @name (without the @) of the teammate that gets the
  messages, null at an empty desk.
- `SharePerson`: `{id, name, color, since, here, lastAt, auto}`; `auto`: false for everyone who comes in, also again; `color` 0 to 5; `here`: their page is open and on screen. The
  owner's `here`: the board's page said "seen" for the ticket in the last 5 minutes. At most 50 people per share.
- `ShareMessage`: `{id, at, version, from, name, color, text, files, to, toName?, state, form?, goAt?, alertedAt?,
  alertsAt?, remindedAt?, sentAt?, sentText?, check?}`. `from`: a person's id or `owner`. `to`: `ai`, `owner` or a person's id.
  `state`: `waiting`, `counting`, `sent`, `skipped`, or `direct` (to a person or the owner: nothing to send). `form`: the uuid of the
  question form it answers. `files`: `/api/attachments/...` links, each with `?name=<the name it had>` when it isn't a pasted picture; `POST
  .../messages` takes them the same way. `alertsAt`: set at night, when the alert will come.
  `sentText`: only when the user changed it.
- `text`, the user's edit and the names of files are kept as everybody sees them: CR, CRLF, U+0085, U+2028 and U+2029 become `\n` (a space in a
  file's name), and invisible and direction characters are taken out. A single joiner or variation sign stays where emoji and scripts use one.
- A message (from anyone in) that starts with `@<name>` of a person or the owner is `direct`: only the sender, the one
  named and the owner see it, and no AI gets it. `@src/app.ts` and `@main.rs` are files, also when somebody is called `src` or `main`. For the owner this is `POST .../chat` as always: a typed text that starts with a
  person's name answers 202 `TicketView` plus `shareMessage: <id>`, and nothing starts.
- What the AI gets after the 10 seconds is the user's own message: a line that names the person, then their text quoted. A
  board tag in it is made harmless and a `/` command stays text. The name stands in quote marks, on one line, with none in it. An AI teammate it mentions is asked as in the user's
  own message. Answers to a form go in as that form's answers: `My answers:`, a line in brackets that
  names the person (`(These answers are from "Maya", a colleague ...)`), an empty line, then every line of theirs behind `> `. Whoever reads
  answers takes them with and without that. The run's system prompt says only how many people are in, never a name. Its `SessionEntry` has
  `share: {ids: string[]}`: the page draws those messages there instead of the entry's text. While it waits behind a
  run, the queued message has the same `share`, so the page doesn't show it as the user's own.
- `TicketView` gets `shared: true` while it is shared and `shared: false` for a day after its share ended.
  Else it has no `shared`, nothing of it can be sent any more (`.../messages/send` is 409), and the page asks for messages only when an entry of the chat has `share`. While a message waits, `attention` is `{kind: "share", label:
  "Maya waits"}` (two or more people: "2 people wait"), first in Need me, also while a run works or Tracking only is on.
- `/api/events` gets `shares.updated` (`{shares: ShareView[], address, ownerName}`, whole) on every change, and `share.message`
  (`{profile, ticketId, message}`). A `ticket.updated` follows when `attention` changes.
- A share ends at Done (any way there), Stop, delete, a move to another board, and 7 days without a visit.
- Alerts: someone wants in; a message waits (at once, after 5 and 15 minutes, then every hour, not at night). A push about
  a message carries `share: {board, ticketId, id, version, buttons, send?}` (`send`: other words for its Send button, "Yes, change it"; the alert's text says why a checked message waits) as a send card's does `send`; its Send posts
  `.../share/messages/send` with `via: "alert"`. A page address `#/<board>/<ticket>` opens the ticket, as today.

**Sending without asking.** A message to the AI from a person with `auto` is checked first. It stays `waiting` with
`check: {state, why?, decided?, wants?}`, which only the user's side ever gets:

- `checking`: at most 45 seconds, no alert yet. The user can already send, edit or skip it, which ends the check.
- `fine`: it goes the way of a Send, `counting` for 10 seconds with Undo, then `sent`. After Undo it waits for the user, and isn't
  checked again.
- `ask`: it waits for the user with their alerts, as without `auto`. `waiting` of a `ShareView` leaves out a message that is still `checking`, and Remind gives no alert for it. `why`: plain text, one line of at most 120 characters that
  reads on after "Waits for you: " ("it asks to delete orders").
- `ask` with `decided` and `wants` (always both, one plain line of at most 120 characters each): the message isn't risky but would change something the user decided on this ticket. The page asks "Change what you decided?" with "Yes, change it" (Send), "Edit" and "Keep mine" (Skip); `why` is "it changes what you decided". The decision comes from the user's own words, from a colleague's message the user said yes to, or from the AI's account of what the user said; what another person decided or the AI suggested doesn't count. A message that is risky too shows only its `why`.
- `ask` with "this question is for you": it answers a question the AI put to the user by name. A form counts as such when one of its questions starts with the user's name (`ownerName`, or its first word) and a comma or colon, or with "@" and the name; then every answer of a colleague waits. Answers to any other form are judged like any message. While a form for the user is open, a text that starts with "My answers:" waits too, and a colleague's other remarks may go by themselves: the form stays open for the user.
- The check is one background call of the "small" job (`team/jobs.rs`) on its light model, with no tools and no folder: the ticket's title and description,
  the last few messages of the chat and up to 40 older ones of the user (keys hidden as on the share port, only in their words; read back at most 2,000 entries), what the person wrote in the last hour that is on its way or went in, the newest 10 of other people from that hour, the person's name, and the message with its files go in as marked data, and only `{"verdict": "ask" | "change" | "owner" | "fine", "why", "decided", "wants"}` comes out.
- `ask` for: deleting, overwriting or undoing work, going live, paying, writing to other people, reading keys or files outside the ticket, changing settings or access, running given code or installing, saying yes to any of
  these when the AI asked, a name that is more than a name, and whatever the check is unsure about. A yes to ordinary work on the ticket is ordinary.
- **Files** of a message, also ones linked in its text (`/api/attachments/...`), are read by the board and go into the call itself, whole: text as marked data, pictures and PDFs as pictures and documents. The limits: 10 files in one check, 100,000 characters of text together, 3.7 MB a picture, 5 MB and 20 pages a PDF, 10 MB of pictures and PDFs together. What a file tells the AI to do counts like the message. `ask`, without a call and with the file's name and why: another kind of file (Office, sound), one over a limit, text that isn't plain UTF-8 or has characters nobody can see, a picture that moves, a PDF that is locked, holds other files or scripts, or whose pages can't be counted, and a link to a file that isn't on the board. A stored file's name alone in the text counts as a link to it. The check and the AI see the same file name, cut to 60 characters. An AI for small jobs that takes no pictures (any but Claude) makes a message with a picture or PDF wait too. Files of the messages before are read along while there is room; the check is told which it can't see.
- Always `ask`, without a call: a message that names an AI teammate, one with an `@` before what may be a file (`@/Users/x/notes.txt`, `@"my file"`, `@.env`; Claude Code would put that file in the prompt by itself, also in the check's call), one while an older message of that person waits (other people's messages don't wait for it), and every message after 100 of that person's went by themselves in 24 hours (counted across restarts).
- `ask` too when the chat holds no words of the AI, or the person wrote more than the check reads as one in the last hour (50 messages or 40,000 characters).
- A failed, late or unreadable answer, nobody to do the small job, and a check a restart cut off are `ask` too.
- `check` goes away once the user acts on the message (Send, Undo, Skip), so `fine` on a `counting` or `sent` message always means it went by itself.
- What is sent is exactly the text that was checked. `auto` turned off, Remove and the end of the share stop a check and a countdown: the message waits, without `check`.
- Asked once more at the end of the countdown. It goes back to `checking` when a question form is open that wasn't at the check, or when the user or the AI wrote something new since the check ("yes" was read against the older question; what a run writes that was working at the check and still is doesn't count): it is checked again against the new words, at most twice, then it is `ask` (a message checked again counts once in the 100). It turns to `ask` when the form it answers is closed, or an older message of that person waits.
- **What the AI is told.** With a message that came by itself: who wrote it (the name in quote marks it can't end), that the user hasn't read it, that this person works on the ticket with the user and ordinary requests count like the user's, and to ask the user before anything on the list above or a change of what the user decided. With one the user sent (also of a person without `auto`): that the user read it and said yes, that this is the user's own yes to exactly those words, after the user's edit, and not to ask the same again; what stands inside a file, a file's name and anything beyond the words isn't covered. On a shared ticket each run is also told to put its questions to everybody, to begin one with the user's name only when nobody else can decide, and to say so in the chat when two people want different things.

### The colleague's page

Before a person is in, no answer holds the ticket's title, id, text or the board's name.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/t/:sid`, `/assets/*`, icons | | the page `share.html` (the same bytes for every `:sid`) and its build files | after the last share: 410, a plain page "This link has closed", for every path outside `/api/` |
| POST | `/api/share/:sid/open` | `{secret}` | 200 `{owner}`: the name for the join form | 410 `{error: "this link has closed"}` for an ended share, an unknown id and a wrong secret alike; 429 after 10 of them in 10 minutes from one visitor |
| POST | `/api/share/:sid/join` | `{secret, name}` | 201 `ShareMe`, sets the pass. With a pass that waits it changes the name | 400 name (1 to 40 characters, no line breaks or hidden ones, no `/`, `\` or file ending such as `main.rs`); 409 a name that can't be used (somebody here, the owner, an AI or a teammate of the board has it: always the same words); 410, 429 as above; 429 five tries in 10 minutes, or 50 people |
| GET | `/api/share/:sid/me` | | 200 `ShareMe`, also without a pass (`none`) | |
| PATCH | `/api/share/:sid/me` | `{name}` | 200 `ShareMe` | 400, 409 as for `join`; 429 five tries in 10 minutes, counted with other names in `join` |
| POST | `/api/share/:sid/leave` | `{}` | 200 `ShareMe` | |
| POST | `/api/share/:sid/here` | `{}`: every 60 s while the page is on screen, and when it comes back | 204; it is the visit | |
| GET | `/api/share/:sid/events` | | the event stream below, also while waiting | 429 more than 10 open for one person |
| GET | `/api/share/:sid/tickets` | `after?` | 200 `{tickets: ShareTicket[], after}`: the shared ticket, then its tasks, 100 a page | |
| GET | `/api/share/:sid/messages` | `before?` | as the user's, without other people's `direct` ones | |
| POST | `/api/share/:sid/messages` | `{text, files?, form?, requestId}` | 201 `{message}`; a repeated `requestId` gives the first one | 400 empty or over 20,000 characters, 409 the form is closed, 429 30 in 10 minutes or 20 waiting |
| POST | `/api/share/:sid/messages/:mid/remind` | `{}`, own waiting message | 200 `{message}` | 404, 429 `{error, again}` within 10 minutes |
| POST | `/api/share/:sid/keys/:uuid` | `{keys: {NAME: value}}`: fills in a key box of the shared ticket itself (not of a task); saved at once, no tap | 202 `{saved: string[]}`; the ticket goes on as after the user's own Save, and the user gets one alert: who, and the names, never a value | 400 no key, a name the box didn't ask for or one that can't be saved here, a value over 8,000 characters; with `code: "unlike"` and `names`: a value that doesn't look like a key (`error` says that only the owner can save it), nothing is saved; 404 no open box; 409 with `code`: `taken` (`names`: the board has them; nothing is saved) or `answered`; 429 10 in 10 minutes |
| POST | `/api/share/:sid/attachments` | as `POST /api/attachments` | 201 `{url}`. A file no message took goes after a day, or when the share ends | as there; 429 20 in 10 minutes for one person, or 500 files that wait for a message. 2 files at a time come in for one person and 6 for all shares together; the next ones wait up to 20 s without being read and go on by themselves, then 429 `{error, line: true}` (also at once for a person's 21st file on its way): nothing was taken in and it doesn't count in the 20, so the page may send it again; 413 more than 500 MB for the whole share, everybody together; 507 less than 2 GB free on the disk |

- `ShareMe`: `{state, why?, me?, owner?, ticket?}`. `state`: `none`, `waiting`, `declined` (may ask again), `in`, `ended`.
  `why` with `ended`: `done`, `stopped`, `removed`, `left`, `quiet` or `deleted`, told only to someone whose pass was in.
  `me`: `{id, name, color, auto}`; `owner`: `{name, here}`; `ticket`: `{profile, id}`, only when `in`.
- Events: `share.me` (a `ShareMe`, at once on connect and on each change), `share.ended` (`{why}`, the last one),
  `share.message` (`{message}`), `share.people` (`{owner, people: {id, name, color, here}[]}`), and once in, for the share's
  tickets only, `ticket.updated` (a `ShareTicket`), `ticket.deleted`, `draft`, `activity`, `run-undo` and the `huddle.*`
  ones in the board's shapes, masked as below. `draft` always holds the whole text so far.

**Keys from a colleague.** Only a key the board doesn't have yet, whatever the box's `replace` says: checked and saved under one lock. Only a name
that clearly holds a key can be saved from here: its last word is `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `DSN` and the like, it is a `DATABASE_URL` or `WEBHOOK_URL`, or it is on a short list
(`AWS_ACCESS_KEY_ID`, `GOOGLE_CLIENT_ID`...); not the names the board keeps for itself (`CKANBAN_*`, `CLAUDE_*`, `GIT_*`...), nor a key that would move an AI's own runs to another account (`CODEX_API_KEY`, `GEMINI_API_KEY`,
`GOOGLE_API_KEY`, `XAI_API_KEY`...). The value has to look like a key: no ordinary word, field name, date, id of the board or address without a password in it, since a saved value is hidden wherever it stands. The user's own Save takes any value. A name the board's own program has in its environment
counts as taken. Only the newest box of the ticket's current chat is open. `keyCards[uuid]` gets `by: {id, name}`; the share port shows `keyCards` too. On the share port a box's `keys` entry also has `taken: string[]` (names the board has) and
`refused: string[]` (names that can't be saved here), and no answer, event or log ever holds a value.

### What a person may read

The board's own shapes, so the page's parts work unchanged. `T` is `/api/profiles/:slug/tickets/:id` of a ticket in the
share: the shared one and its tasks at any depth, but no sub-feature (it is one line) and nothing under it.

`GET T` (a `ShareTicket`), `T/conversation`, `T/tool/:id`, `T/agent/:id`, `T/workflow/:id/script`, `T/workflow/:id/agent/:id`,
`T/simplified`, `T/family-view`, `T/status`, `T/guests`, `T/usage`, `T/diff`, `T/outputs`, `T/outputs/:path*`, `T/file`,
`T/live-tab`, `POST T/find-files` (a read);
`GET /api/profiles/:slug/huddles?ticket=<id>`, `.../huddles/:hid`, `.../participants/:handle/session` and
`.../session/tool/:id` for a huddle one of these tickets hosts; `GET /api/attachments/:name` and `/info`; `GET /api/avatars`.
Query parameters are the ones those routes document; others are dropped.

- One person has 4 of these reads (and `/tickets`, `/messages`) worked on at a time. More wait in line, up to 20 seconds, then
  429. A visitor who hangs up doesn't free the place while the board still works on the read.
- `ShareTicket` is `TicketView` cut to a list of fields kept in one place in the code. Left out: every path on this Mac, session
  ids and commands to resume, browsers, sign-ins and devices, the names of tickets outside the share, `shared` and the
  user's settings, and messages ready for other people (`sendCards`). A ticket outside the share is taken out wherever a
  field points at one. The page takes any missing field as empty.
  `names`: `{<teammate id>: <@name without the @>}` for every teammate the ticket names (its desk, guests, tasks), since
  the page can't read the list of teammates. `gone`: `{<teammate id>: <plain name>}` for the deleted ones among them; left out
  when there are none.
- `T/family-view` has the shared ticket's own rows (depth 0 is the shared ticket). A sub-feature right under one of them
  is one row `{id, depth, parent, subFeature: true, title, status}`.
- `x-page-url` of `T/live-tab` comes without its query and `#`.
- The board's answers that hold a path or a session id beside the content leave them out here: `path` of `T/status`,
  `file` and `sessionId` of a huddle seat's session, `sessionId` and `workspace` of its participants.
- Outputs come with `content-security-policy: sandbox`: an HTML output is shown in a frame and its scripts don't run.
- `T/file` and `T/find-files` answer only: files listed in `T/diff`; and files of the ticket's own copy that version history
  keeps. Never one it leaves out (`.env`), one outside the copy (links are resolved first), or the project folder. In
  a plain folder: changed files only. `.env` and `.env.*` never open, also when version history keeps them (`.example`,
  `.sample` and `.template` do), and what they hold doesn't show another way: `T/diff` keeps the file's row with `hunks: []` and
  `holdsKeys: true`; a step (in `T/tool`, a huddle seat's session, `activity`) that reads, writes or edits one has `(hidden: this file holds keys)`
  for its words; a step that only names one, or whose output does, shows `NAME=***` for every `NAME=value`; `T/outputs` leaves them out. In `activity`
  the result of a step that began before the stream opened is hidden. A text over 10 MB is 413, since it is read whole to hide keys in it. Attachments: only
  names that a chat, description or message shown to the share holds (looked up again after a restart).
- **Masking.** Every text on this port, the event stream included, shows `***` for: saved keys (`maskSavedJson`),
  `mask_text`'s patterns, known key shapes (`sk-`, `ghp_`, `github_pat_`, `xox?-`, `AKIA`, `AIza`, `ckb_`, JWTs...) and private key
  blocks; also the board's own keys outside the pass store (Cloudflare's key and tunnel token, the notification webhook and Telegram token, the push
  keys, headers and secrets of a board's `board-tools.json`; a new one counts within 2 seconds), Slack and Discord webhook addresses, `.netrc`
  passwords, and the value behind a name such as `api-key:`, `X-Api-Key:` or `_authToken=`. Behind `token:`, `secret:` and the like a value is hidden
  when it looks like a key (letters and digits mixed), so `token: color-primary-500` stays. In a `draft` the end of the text is hidden while it may still become a key.
  Not hidden: a key of an unknown shape in plain words, or of letters only behind `token:`, or behind a bare `key:`. Strings are masked one by one after the JSON is taken apart, never as JSON text. A key in two pieces of a `draft` is caught since each
  holds the whole text; a block that has begun and not ended is hidden to its end. A cut never leaves part of a key.
  Pictures and other binary files can't be masked, and neither can what no rule knows.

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
for `google.com`, as `"out"`; `[]` when none), `inApp` (Sign in and Look around open inside the app), and `plainWindow` (`{since, closing, app, waiting}` while the window without AI is open,
or with `app` true a sign-in inside the app,
else `null`; `state` is then `"visible"`; `waiting` is the tasks holding the browser, which wait for that window to
close: `holders`' entries with `title` and `board`; `closing`: it ends and the browser starts again), `signInPending`
(the window of `windowPending` is a sign-in) and `signInWaits` (tasks waiting for a sign-in in it). A holder in a
sign-in pause has `paused: true` (left out otherwise). The sign-in check records one when, while the window is open (not a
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
  other scheme 400; `keepRunning` or `inApp` not boolean 400; unknown id 404. `note`: text (trimmed, spaces squashed, cut at 120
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
  Claude in Chrome.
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
  The end of the sign-in window answers `done` to every run in a pause on that browser, once the browser runs again; each
  checks its own page. `site` is the run's own word only when `url` is on that site or a subdomain of it, else `url`'s
  host, so the user reads the site the window opens at. A run that asks again for the same site (as shown, or as the run named it) within 10 minutes of a done answer gets `again: true` and
  keeps the first ask's `since` and `endsAt`, so its 30 minutes don't start over.
- Its two windows. sign-in (and `sign-in-pause/open`) always opens the window without AI (below), whatever the site.
  open is Look around: the normal window, the browser's Chrome with a window and its port, so runs keep using it (a
  hidden Chrome is closed cleanly and started with a window; a window already open is shown). While a run that isn't
  paused holds the browser, both wait (`windowPending`) and the window asked for opens once the last such run lets go or
  pauses; for a sign-in this holds for a normal window runs joined too. A queued sign-in isn't replaced by a Look
  around. cancel-window drops the queued window (`cancelled: false` when none was). open-now opens a queued window
  without AI at once: the runs in the browser wait until it closes. Asked for while it is open, that window comes to the front.
- Google sign-in switch (`browsers/sign_in_switch.rs`), while a normal window is open: the board keeps one connection
  to its Chrome, catches main-frame document requests to Google's sign-in pages on `accounts.google.com`
  (`/ServiceLogin*`, `/signin`, `/v3/signin/*`, `/signin/v2/*`, `/AddSession`, `/AccountChooser`, `/InteractiveLogin`;
  never other Google sites, OAuth pages or frames) in tabs and popups that aren't a run's (a tab a run's tools reported
  through `tab`, or one opened from it, is let through unchanged), and answers with its own page. No run holding the
  browser: a "Reopening" page, and the window reopens without AI at that address at once. Runs holding it: a page that
  names them (titles) with Continue (reopens without AI; those runs wait for it) and Go back (the previous page). Google's
  refusal page (`/v3/signin/rejected`, which comes without a page load) in such a tab sends it to the same page.
  The reopen is the window without AI below (the board's Chrome quits before the plain one starts).
- The plain window (window without AI, `browsers/plain_window.rs`): Google and others refuse a sign-in in a Chrome with a
  debugging port ("This browser or app may not be secure"), so a sign-in (and the sign-in switch's reopen), when no run
  holds the browser (runs in a sign-in pause don't count; the switch's Continue goes ahead anyway), closes the browser's
  Chrome cleanly and starts the same Chrome on the same `--user-data-dir` with the same flags (`--use-mock-keychain`
  included) but no `--remote-debugging-port`, never headless, at the given URL (else `startUrl`, else the last site, else
  Chrome's new tab page). 200 `opened: true` once it started (a Chrome that can't start: 502). Asked again while open:
  200, nothing new starts. While it is open: claim and ensure wait up to 80 s for it to end, then 409 with words for the
  run (its tools pass them on: wait and try again); DELETE 409; the upkeep tick leaves it alone. It ends when its Chrome
  quits, when its person-sized windows drop below the count seen in its first seconds after its first window showed
  (macOS window list: the user closed the window; without that list, only the other ways), on close or `sign-in-pause/done`,
  or after 30 minutes. The board then quits that Chrome (SIGTERM), waits until it is gone, keeps the logins (next
  point), starts the browser hidden as usual and lets the waiting runs carry on. If that Chrome won't quit, the browser
  isn't started, its `error` says so and the runs keep waiting; its logins are kept once it has quit, before the next
  Chrome starts. Then it notes what was signed in: the asked site and
  others with a login cookie saved since the window opened (names and dates only) go in `signedInByHand`, and their
  `"out"` in `sites` and signed-out marks turn to `"in"`; `google.com` needs `SID` or `__Secure-1PSID`. A window with
  the port that is already open (picked up after a restart) is shown as before.
- Keeping logins (`browsers/keep_logins.rs`): Chrome drops cookies without an end date when it quits, so between those
  two Chromes each of them gets an end date 30 days ahead, in one all-or-nothing `sqlite3` change to the browser's own
  cookie file. It runs only once no live process has the folder's lock or uses the folder (at most 10 s wait), under the
  browser's own turn, so no Chrome can start meanwhile. If it can't (still in use, locked, too slow, no `sqlite3`), the
  file stays as it was, one log line says so, and the browser starts as usual (the same when the cookie file isn't where
  Chrome keeps it). Cookie values are never read or logged.
- The window and a board restart: `ckanban-sign-in-window.json` sits in the browser's folder from the window's start
  until its logins are kept: `{since, site, windows}` (when it opened, the site, how many windows it counted), no login
  data. An ordinary restart waits while a window is open or closing, at most 30 minutes from its opening (`waiting` in
  `GET /api/restart` counts it). A board that starts and finds the file holds that browser as signing in from its first
  moment (claim and ensure wait, `plainWindow` is set) and looks in the background: the window's Chrome still runs: it
  is watched on, with its first `since`; none runs: the logins are kept, then the browser may start; the browser's own
  Chrome runs, or the file is damaged: the file just goes.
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
Chrome". A plain text in a saved list is short for
`{kind: "board", id}`. Picking nothing (`null` or an empty list, kept as nothing) means the same as `any`; a ticket's `[{kind: "any"}]` overrides a board's list. Saving
a list: an unknown kind 400; `any` together with a `board` pick 400; a `chrome` or `ask` pick (or the old `chrome`
field) while `ownChrome` is off 400. Picks already saved are always read as they are, whatever `ownChrome` says.

A board's browser list is a hard limit (`allowed_browsers`, one function every path calls). A board with a list may use
exactly what it lists (board browsers removed since are left out, never replaced); a board with no list (or only an
old `any`) may use the default board browser alone, never the user's own Chromes. A board's old single `chrome` field
(a deviceId or `ask`, from before lists) counts as its list when it has no `browsers`. The user or a live run sets a
board's or a ticket's list, by `browsers` or by `chrome` (both 403 for anyone else).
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
  "Shared devices" list leaves out board browsers off its list, and names that are `chrome-` plus the id of a `shared`
  board browser (every task has its own tabs there); a run that takes such a name still gets it. A board's quick chats and `ask_ticket` forks get Claude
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
| POST | `/api/board-browsers/:id/sign-in-pause/open` | `{slug, ticket}`; user only | 200 `{ok: true, opened, message}` (the window without AI at the pause's page) | 400 bad slug or ticket, 403, 404 no pause of that ticket on this browser, `BrowserError` |
| POST | `/api/board-browsers/:id/sign-in-pause/done` | `{slug, ticket}`; user only | 200 `{ok: true}`: the run's waiting call answers `done` | 400, 403, 404 no pause of that ticket on this browser (`error`: "This task isn't waiting for a sign-in any more."); the end settles the ticket's sign-in alert |
| POST | `/api/board-browsers` | `{name, note?, sharing?}`; user only | 200 `BrowsersView` plus `added` (new id) | 403, `BrowserError` status |
| PATCH | `/api/board-browsers` | `{ownChrome: boolean}`; user only | 200 `BrowsersView` | 403, 400 |
| PATCH | `/api/board-browsers/:id` | `{name?, keepRunning?, startUrl?, note?, sharing?, default?, inApp?}`; user only | 200 `BrowsersView` | 403, `BrowserError` |
| DELETE | `/api/board-browsers/:id` | user only | 200 `BrowsersView` | 403, 409 the only browser, `BrowserError` |
| POST | `/api/board-browsers/:id/open` | `{url?}`; user only | Look around, the normal window: 200 `BrowsersView` plus `opened` and `message` | 403, `BrowserError` |
| POST | `/api/board-browsers/:id/sign-in` | `{url?}`; user only | the window without AI: same as open | same |
| POST | `/api/board-browsers/:id/cancel-window` | user only | 200 `BrowsersView` plus `cancelled`: the queued window won't open | 403, 404 unknown browser |
| POST | `/api/board-browsers/:id/open-now` | user only | 200 `BrowsersView` plus `opened` and `message`: the queued window without AI is open, or was already and came to the front | 403, 404 unknown browser, 409 none waits (nor for a queued Look around), `BrowserError` |
| POST | `/api/board-browsers/:id/signed-in` | user only | 200 `BrowsersView`: every run waiting for a sign-in in it hears `done` | 403, 404 unknown browser or no run waits |
| POST | `/api/board-browsers/:id/screen` | user only | 200 `image/jpeg` of the login tab, `cache-control: no-store`, header `x-page-site` | 403, `BrowserError` |
| POST | `/api/board-browsers/:id/input` | tap or typing object passed to `BoardBrowsers.input`; user only | 200 `{ok: true}` | 403, `BrowserError` |
| POST | `/api/board-browsers/:id/close` | user only | 200 `BrowsersView` plus `closed` and `message` | 403, 409 a run uses it, `BrowserError` |
| POST | `/api/board-browsers/:id/copy-logins` | `{profile, sites}`: a Chrome profile folder from `/api/chrome-profiles` and site names; user only | 200 `{ok: true, copied, cookies, handSignIn, google, message}` | 400 bad body, 403 user only or the Mac's keychain refused, 404 unknown browser or profile, 408 keychain question unanswered, 409 a copy into it is going on, `BrowserError` when Chrome can't start |
| DELETE | `/api/board-browsers/:id/sites/:site` | user only | 200 `BrowsersView`: the site is off `sites` (a login page its window only showed), its `check` is worked out again from the sites left (none left: `check` null, "Not checked"), and `lastSite` is cleared when it was that site; copied and hand sign-ins stay | 403, 404 unknown browser or a site it doesn't list |
| POST | `/api/board-browsers/history` | `{q}`; user only, see "The user's own browser on no ticket" | 200 `{pages}` | 403 |
| GET | `/api/board-browsers/:id/web` | WebSocket, see "The user's own browser on no ticket" | 101 | 400, 403, 404 |
| GET | `/api/board-browsers/:id/copied-logins` | user only (read) | 200 `{sites: [{site, from, at, profile}], health: {<site>: {state, endsAt, reason, markedAt}}}` | 403, 404 unknown browser |
| GET | `/api/chrome-profiles` | user only (read) | 200 `{profiles: [{folder, name}]}` | 403 |
| GET | `/api/chrome-profiles/:folder/sites` | user only (read) | 200 `{profile: {folder, name}, sites: [{site, cookies, google}]}` | 400 bad folder, 403, 404 unknown profile |
| GET | `/api/browsers` | | 200 `BrowsersView` | |
| PATCH | `/api/browsers/:deviceId` | `{name: string}` | 200 `BrowsersView` | 403 not the user or a live run, 400 name not text, `ChromeError` |
| DELETE | `/api/browsers/:deviceId` | | 200 `BrowsersView` | 403 not the user or a live run, `ChromeError` |
| GET | `/api/devices` | | 200 `DeviceView[]` (devices.ts), `using` and `waiting` entries with `title` and `board` | |
| POST | `/api/devices` | `{name, description?, capacity?}` (upsert) | 200 device list | 403 not the user or a live run, `DeviceError` |
| DELETE | `/api/devices/:name` | | 200 device list | 403, `DeviceError` |
| POST | `/api/devices/:name/free` | `{profile, id}` | 200 device list | 403, `DeviceError` |

For a quick chat the browser holder uses the chat id and a null title. In device lists, turn owners and
waiting answers the same chat has `kind: "chat"`, `title: "a quick chat"` and `id: "chat:<id>"`. The user's own browser on
a ticket has `kind: "web"`, the ticket's title and `id: "web:<ticket id>"`.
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
| GET | `/api/messages/alerts` | query `count=1`: only the number | 200 `{open, waiting: [card], handled: []}`, see below; with `count=1` 200 `{open}` (no rows, no board names; the page no longer asks for it, kept for old pages) | |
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
| GET | `/api/push` | | 200 `{publicKey, devices, dropped}`; `devices`: `[{id, label, createdAt, thisMac?}]`, `thisMac: true` for a browser on the board's own computer; `dropped`: `[{id, label, at, replaced?}]`, `replaced: true` (worked out on read, never saved) when a device of the same name that is still listed signed up in the 24 hours before `at`, so the page shows no warning | |
| POST | `/api/push/subscribe` | `{subscription, label?, replaces?}` | 200 `{id, label, createdAt}` | 400 invalid, 403 not the user |
| POST | `/api/push/remove` | `{id}` or `{endpoint}` | 200 `{removed, devices}` | 400 neither, 403 not the user |
| POST | `/api/push/visible` | `{endpoint, visible}` | 200 `{ok: true}` | 400 no endpoint |
| POST | `/api/push/test` | `{id, profile?}` | 200 `Notifier.testDevice()` result | 400 no id |

A push says `{title, body, url, tag, messageId, badge?}`. One about a message that waits for the user's Send also has
`send: {board, ticketId, id, version, to, where, buttons}`: `buttons` is true only when `body` is the whole text with
its attachments named and `sendFromAlerts` is on (`notify.json`). The page's service worker then shows one button, Send, on
Android; it posts `.../send-cards/:card/send` with that `version` and `via: "alert"`. A tap on the alert opens the card.

With `hidePhoneText` on (`notify.json`, set through `POST /api/notify`, off when missing), a push to every device but this
Mac's own browsers, also from both test routes, says only `{title, body, url, tag, messageId}`: `title` is "Something needs
you" or "Urgent: something needs you", `body` is "Tap to open it on the board.", and there is no `send`. The `url` of a
message waiting for Send is then its ticket with `?read=<messageId>&card=<card id>`, so the tap opens the same card.
An alert about a question that stands with the teammate who works on the ticket, in another chat than the one that handed it out ("Chat page", `asksIn`), opens that
chat at the question: `#/~chat/<teammate>?read=<messageId>&asks=<board>/<ticketId>`; `chat` of `helper.message` is that teammate then, else null.
`sendFromAlerts` keeps its saved value. This Mac's alerts and the webhook keep their text.

Alerts (`GET /api/messages/alerts`, `rust/board/crates/helper/src/helper/alerts.rs`): an alert is a non-held `urgent` message or a
practice alert; reminders fold into their alert (by wait record, else by item `key`) and an urgent message sent again
for the same wait records joins it. Summaries, digests, held rows, pause notes, fallbacks, direct messages and tests
are never alerts. An alert is open (in `waiting`, counted in `open`) while no Stop reminders or Not urgent was tapped on any of
its messages and one of its tickets still waits: the ticket exists, its wait record is open and it wasn't opened after
the newest urgent message. A tap with a `key` on an alert about several tickets settles that ticket alone (it leaves
`each`; the rest of the alert stays) until no other one waits. A practice alert is open until its tap, a newer practice alert or a day after it was sent.
An urgent alert about no ticket (no items, like "Browser logged out") is open until its tap, until it is over by
itself (`endedAt` on the message) or a day after its newest
message; another one with exactly the same `oneLine` while it is open joins its card as a reminder. A ticket's own
`notify` with `urgent: true` while the helper is off opens a wait record too (kind `message`, told `direct`, its key on
the message item), so it waits like any alert about one ticket: until the ticket is opened, a tap, or the ticket is
deleted. A sign-in alert (a task waited 2 minutes in a sign-in pause) is one too: wait record
`<board>/<ticket>|signin:<browserId>`, one per browser, so two pauses on one ticket (its run and a huddle helper) are
two alerts (kind `message`, told `direct`), message item `{key, board, boardName, ticketId, title}` and a top-level
`signIn: {browserId, browserName, site}` on the message (and on its card). It is sent only while the pause still waits.
When that browser's pause ends (the sign-in window closed or I'm signed in; the 30-minute stop; its run ends) it settles (record
closed `cleared`: "No longer waiting" on Details), as it does when the ticket is opened. Alerts
from before per-browser keys (`<board>/<ticket>|signin`) settle once the ticket waits on no sign-in. Older sign-in
alerts still have `items: []` and no `signIn`, and stay alerts about no ticket.
"Browser logged out" has no items either, but carries `signIn` too; it is over when the user signs that browser in to
that site by hand, or, for a site with its own page check (WhatsApp), when the board sees it signed in again. `automation: {board, boardName, loopId, name}` is on both messages about an automation (see
Automations) and opens it: their notification goes to `#/<board>?automation=<loopId>`.
- card, newest first: `{id (newest message), firstId, key (null unless one ticket), at (first message), lastAt,
  oneLine (newest urgent message, not clipped), board, boardName, ticketId, title (null unless one ticket), reminders,
  tickets (0 for practice and for an alert about no ticket, whose key, board, boardName, ticketId and title are null),
  practice?: true, signIn?: {browserId, browserName, site}, automation?: {board, boardName, loopId, name}, each?: [{key, board, boardName, ticketId, title}]}`.
  `each` only on an alert about several tickets: the ones still waiting (the Inbox draws one card for each).
- `handled` is always `[]`: the list of handled alerts went with the Alerts page (25 Dec 2026), and a page opened before
  that reads its length. Which alerts of `waiting` show is the page's choice: the Inbox leaves out those of a snoozed ticket.
- A summary's or digest's tap on a phone or browser notification opens its own page (`#/~messages/<id>`: `web/public/sw.js`
  puts it in place of the board's address in the push). The ntfy Click link and the JSON web address's `url` open
  `#/<board>` when all its tickets are on
  one board, else `#/`. Urgent alerts and reminders open their ticket, other messages their page.

## Avatars

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/avatars` | | 200 the saved avatar set: name -> `{animal?, tile?, name?}` | |
| PUT | `/api/avatars/:name` | `{animal?, tile?, expectedFace?: null, origin?, expectedSource?}` | 200 the new set | 409 copy would overwrite a saved face, 403 not the user or a live run, 400 invalid JSON, 400 bad name, 400 `nothing to save: pick a known animal or tile`, 400 over 500 avatars |
| DELETE | `/api/avatars/:name` | | 200 the new set | 403, 400 bad name |
| PUT | `/api/avatars/claude/name`, `/api/avatars/codex/name`, `/api/avatars/gemini/name`, `/api/avatars/grok/name` | `{name: string \| null}` ("" or the AI's own name, "Claude", "Codex", "Gemini" or "Grok", resets) | 200 the new set | 400 body not `{name}`, 403 (not the user, for a changed name), 400 over 500 avatars |

Personal bot avatars use the full permanent bot ID. Successful avatar saves and resets through these routes or the teammate avatar action emit `avatars.updated` so open pages can fetch the shared choices again.
To copy a historic face, send `PUT /api/avatars/<permanent-id>?faces=2` with `{animal, tile, expectedFace: null, origin, expectedSource}`.
Use the original software key for `origin` and its complete entry from GET for `expectedSource` (null if absent).
The server compares the source and target under the same write lock, including for hidden teammates. A changed or missing comparison returns 409.
Avatar reads and writes return 500 for unreadable or invalid saved data. Only an absent file starts empty.
An existing pick (even just an animal or tile) returns 409 with `{error}` without writing or emitting `avatars.updated`.
Omit `expectedFace` for an ordinary edit that replaces the pick.

Each bot (`claude`, `you` or a teammate in handle form: lowercase letters, digits and dashes, at most 64 characters) has one look: `animal` is one of `penguin, lion, tiger, fox, panda, owl, cat, bear, rabbit, koala, frog, dog, monkey, cockatoo, beaver, elephant` and `tile` one of `black, white, cream, sky, navy, teal, forest, mint, sand, coral, violet` (both lists in the picker's order). Values must match exactly: lowercase, no trimming, strings only. A PUT replaces that bot's look with the valid fields it sends and drops everything else (unknown fields, the old cartoon fields `face, color, hair, hairColor, hat, accessory, eyes, detail, background`, unknown animals or tiles); it answers 400 when nothing valid is left. Both fields are optional: a missing one means that bot's default, which the browser fills in. `name` is only kept on `claude`, `codex`, `gemini` and `grok` and only set through `/api/avatars/<claude|codex|gemini|grok>/name`; a PUT or DELETE of that bot keeps it. Reads accept the previous cartoon fields, so an old cartoon entry reads as nothing (and Claude's as only its name) until the next save writes the clean set. New teammates get a saved look by permanent ID from words in their name and description. An exact match uses a different tile when available. Edits leave the look alone. Rule in `rust/board/crates/prompts/src/team/avatars.rs`, schema `schemas/avatars.schema.json`.

## Floating chats

With personal bots enabled, a known board lists only eligible saved bots. An upgraded bot inherits
the position and enabled state of its original Agent shortcut until its own ID appears in the saved
order. An empty `on` list then keeps all those shortcuts off. New bots start off.

The older interface works as follows.

Who floats as a chat in the corner of a board: the board’s visible teammates. The user's choice is app wide (every board, browser and phone), from
`rust/src/floating_ais.rs` and `ckanban_core::floating_ais`. Nothing is probed on a request: installed and signed in
come from the kept provider probe and Claude Code's normal sign-in check.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/floating-ais` | query `profile?`: the board whose teammates are listed (missing or unknown returns an empty list) | 200 `{ais: FloatingAi[]}` | 403 a remote agent, or a run or huddle header without its live pass |
| PUT | `/api/floating-ais` | query `profile?` as GET; `{expected: [string, boolean][], off?: string[], on?: string[], order?: string[]}`; user or live run | 200 `{ais}` as GET; event `floating-ais.updated` (no list: each page asks for its own board's) | 403 run, huddle or remote agent header, or not the user; 400 invalid JSON, a body that isn't an object, a list that isn't a list of ids, over 200 ids; 415 not JSON |

`FloatingAi`: `{id, kind, teammate, name, does, installed, signedIn, canWork, restsTill, why, floating}`.
- `id` is `teammate:<permanent ID>`. `teammate` is the ID, `name` the display name and `does` the description.
- `kind` is the current agent. `installed`, `signedIn` (nullable), `canWork`, `restsTill` and `why` describe its availability.
- Teammates in the saved `order` float only when in `on`. For one absent from it, `floating` is false when the
  registry marks it `startsOff` (every teammate made after the first one), so it stays off until the user turns it on.
  The first teammate and those from before that mark float until a choice is saved.
  A proven upgrade link carries forward an old agent's saved position and off switch until the teammate has its own entry.

PUT accepts current teammate IDs. Send the original GET list as `expected`, one `[id, floating]` pair per row in display order.
On permanent-ID boards a missing or stale comparison returns 409. Fetch again before retrying. Invalid IDs return 400.
GET and PUT return 500 for unreadable or invalid saved data. Only an absent file starts empty.
Saving `on: []` hides all current teammates across boards. Sending only `order`
keeps visibility. A save preserves choices for absent IDs. Hiding a floating chat does not disable messaging.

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
| POST | `/api/mcp/:name/recheck` | user only | 200 `McpState` | 403, 502 couldn't check |
| GET | `/api/mcp/:name/config` | query `board?`; user only (read) | 200 `McpManager.config()` | 403, `McpError` |
| GET | `/api/agents` | | 200 `AgentRegistry.status()` (agents.ts) | |
| POST | `/api/agents/:id/install` | `:id` in `AGENT_IDS`; user only | 200 status | 403, 404 unknown id, `AgentError` |
| POST | `/api/agents/:id/uninstall` | same; user only | 200 status | same |
| GET | `/api/claude-signin` | | 200 `{status, login}` (`claude_signin.rs`) | |
| POST | `/api/claude-signin/start` | `{account?}`: an added account's id, or `new` for one more; none: Claude Code's own sign-in | 200 `{status, login}` with `login.url` once Claude printed its link (waits up to 20 s) | 403 not the user, 404 unknown account, 409 no more accounts fit or its folder can't be used |
| POST | `/api/claude-signin/paste` | `{id, code}` (`CODE#STATE`) | 200 `{status, login}` after Claude's verdict (up to 45 s) | 400 no id, empty or no `#`; 403 not the user; 409 sign-in `id` replaced or not waiting for a code |
| POST | `/api/claude-signin/cancel` | `{id}` | 200 `{status, login}` (`id` stopped if it is the current one; a newer one is left alone) | 400 no id, 403 not the user |
| GET | `/api/claude-signin/accounts` | query `check=1`: also ask each account's sign-in and usage again in the background (the news comes as `claude-accounts.updated`) | 200 `{accounts, auto, credit, canAdd}`, see "Claude's accounts" below | |
| POST | `/api/claude-signin/accounts/choose` | `{id}`: new runs use it | 200 the new list | 403 not the user, 404 unknown, 409 signed out |
| POST | `/api/claude-signin/accounts/auto` | `{on: boolean}`: "Switch by itself" | 200 the new list | 400, 403 |
| POST | `/api/claude-signin/accounts/credit` | `{on: boolean}`: "Use extra credit", for all boards and accounts. Off: work stops at a plan limit instead of going on with paid credit | 200 the new list | 400, 403 |
| POST | `/api/claude-signin/accounts/remove` | `{id}` | 200 the new list | 400 the main account, 403, 404, 409 Claude works with it now. A sign-in still open for it is stopped first |
| GET | `/api/snippets` | query `profile?` | 200 `Snippet[]` (global plus that board's); the first call on a data folder adds the starter snippets (`continue`, `run-the-tests`, `land-it`, `what-is-left`, global) unless one of that name exists, then writes `snippet-starters.json` so deleted starters never come back | |
| POST | `/api/snippets` | snippet fields (`name`, `text`, `scope`, optional `button` boolean: the old "Show as button" flag, still stored when sent; the page no longer sets or uses it) | 201 `Snippet` | `SnippetError`, 500 `snippets.json` can't be read and couldn't be copied beside itself (nothing changed) |
| PATCH | `/api/snippets/:id` | snippet fields | 200 `Snippet` | `SnippetError`, 500 `snippets.json` can't be read (nothing changed) |
| DELETE | `/api/snippets/:id` | | 204 | `SnippetError`, 500 as PATCH |
| GET | `/api/sent-messages` | query `before?` (the `before` of an earlier answer), `limit?` (1..100, default 30) | 200 `{rows, before}`: the messages that went out from a card, on every board, newest first (`sent-messages.jsonl`, `data-files.md`); `before` null: nothing older. Only the page's part of the file is read | |
| GET | `/api/always-ok` | | 200 the list in `always-ok.json`: what goes out without asking | |
| DELETE | `/api/always-ok/:id` | anyone, an AI too: it only makes the board ask again. A line is added only by the user's Send with `always` | 200 the line removed | 404 |
| GET | `/api/passes` | | 200 `{passes: (PassView & {usedBy, usedByNames, boardName})[], automations}` | |
| POST | `/api/passes` | pass fields (`Passes.add`), `board?` slug; user only | 201 `PassView` | 403, 400 unknown board, `PassError` |
| GET | `/api/passes/oauth/callback` | query `state`, `code`, or `error`, `error_description`; local only | 200 HTML "Connected" page; 400 HTML when the service refused; `PassError` status as HTML | 403 JSON on the remote listener |
| GET | `/api/passes/:id/tools` | | 200 `Passes.tools()`; who may load it from the service: as `/api/connections/:id/tools` | 409 `code: "not_loaded"`, `PassError`, else 502 (masked message) |
| PATCH | `/api/passes/:id` | `{secret}`; user only | 200 `PassView` | 403, `PassError` |
| DELETE | `/api/passes/:id` | user only | 204 | 403, `PassError` |
| POST | `/api/passes/:id/authorize` | user only | 200 `{url}` | 403, `PassError` |
| GET | `/api/connections` | query `board?` adds `teammateAccess: string[]` for a known board (connected Claude account tools enabled for new runs) | 200 `{connections: Connection[], claude: ClaudeOwn[], boards: {slug, name}[], ais: {id, name, installed}[]}` | 500 passes file unreadable |
| POST | `/api/connections` | `{url, name?}` sign-in; `{url, secret, name?}` key for a server; `{fromClaude: "<Claude server name>"}` Share a Claude Code tool with every AI (account connectors return 409); `{claudeName}` a program from Claude's settings. Optional `ais`, `automations`, `boards`. User only | 201 `Connection` (`mcp` starts `pending`) | 403; 400 bad url or fields, unknown AI or board; 404 `fromClaude`/`claudeName` not in Claude's list; 409 same address and name already listed (one entry per account), or the same program; 409 `code: "no_registration"` for a host that stays Claude only (Slack) |
| PATCH | `/api/connections/:id` | any of `{name, ais: {claude?, codex?, gemini?, grok?}, automations, boards: "all" \| slug[]}`; user only | 200 `Connection` | 403, 400 unknown AI or board or a wrong type, 404 (a key for scripts is no connection) |
| POST | `/api/connections/:id/sign-in` | user only; also "Sign in again" | 200 `{url}` (open it; `GET /api/passes/oauth/callback` finishes and sets `signedInAt`) | 403, 404, `PassError` (409 `no_registration` also adds the host to `connections-unshareable.json`) |
| POST | `/api/connections/:id/sign-out` | user only | 200 `Connection` (`status: "pending"`, tokens dropped, switches kept) | 403, 404, 400 not a sign-in |
| DELETE | `/api/connections/:id` | query `force=1` to delete one automations use; user only | 204 | 403, 404, 409 `code: "in_use"` naming the automations |
| GET | `/api/connections/:id/tools` | query `claim?` (a run's live claim) | 200 `{name, description?}[]` (as `/api/passes/:id/tools`; kept in memory, fetched again in the background after 10 minutes). Only the user, or a run's live `claim` on the local listener that was offered this connection while it is on for the run's AI and board, gets it from the service (which may renew the sign-in); anyone else (a run's `ckanban` tools, other programs) gets only the list kept from before and never touches the sign-in | 404, 409 `code: "not_loaded"` nothing kept yet for a caller who may not load it ("ask the user to open it in Connections"), `PassError`, else 502 (masked) |
| POST | `/api/connection-call` | `{claim, connection, method: "tools/list"\|"tools/call", params}`; local listener only; for `ckanban connection-mcp`, never the browser | 200 the JSON-RPC `result` as the service sent it (masked) | 403 with the reason (phone or Cloudflare listener, no or released claim, a connection the run wasn't given, removed, off for the run's AI or board), 400 bad method or tool name, 502 the service's error (masked) |

Account connectors (names starting with `claude.ai `) are read-only. Named MCP management and config routes and adding a tool with that prefix return 403.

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
  `login.account` is the added account it signs in, missing for Claude Code's own sign-in.
  The user is notified once of each warning, but not while no board works on Claude and another AI is ready (the strip's
  rule); it isn't marked as sent then, so it comes once a board needs Claude. Until the AIs are known it waits.
- **Claude's accounts** (`rust/core/src/claude_accounts.rs`). The main account (`default`) is Claude Code's own sign-in;
  the user can add up to five more. An `accounts` row is `{id, name ("Main account", "Second account"…), main, email,
  signedIn: boolean | null, chosen, inUse, fullUntil: ISO | null, usage: UsageView | null}`. One choice counts for every
  board and all Claude work: tickets, tasks, visitors, meetings, quick chats, schedules and small jobs.
  - With one account a run's options and environment are Claude Code's normal ones. A run on an added account gets that
    account's folder as `CLAUDE_CONFIG_DIR`; chats, skills and settings there are links to the main folder's, so a
    conversation goes on with any account. Nothing changes when an API key, token or cloud provider is set.
  - The account in use is worked out for each start: the chosen one while it is signed in and has usage left, else (with
    `auto`) the next in the list that is. Only an account the user signed in here, and that Claude Code itself then
    reported as signed in, counts; one found signed out during a run is out until it is
    signed in again, and one Claude Code gives no clear answer about is passed over until it does.
  - A run that hits its limit goes on by itself in the same conversation with the next account that can work, and the
    chat gets one line: "Claude reached its limit at 17:42 and carried on with your second account." (a ticket's
    `boardNotes`, a quick chat's `accountSwaps`, a system line in a meeting). A ticket that isn't to continue by itself
    stays at its limit. With no account left, or `auto` off, the work waits as with one account, until the earliest reset.
    Runs under way stay on the account they started with when the user chooses another.
  - `credit` is "Use extra credit" (on when nothing was saved). Off, also with one account: a run is stopped as soon as
    Claude Code reports `rate_limit_info.isUsingOverage`, and that counts as a reached limit until the event's reset: another
    account goes on or the work rests, with the same limit message. Nothing starts on an account known to be full, and a
    limit of one model holds back only work on that model. Work held before it reached Claude (`wholeStart` on the ticket) starts whole after the reset.
    The event comes once credit is already in use, so the reply at the limit may cost a little.
  - `/api/usage`, `/api/plan` and `/api/providers` give the account in use.
  - Known limits: a tool server's own online sign-in (OAuth) is kept per account by Claude Code; the artifact helper and
    claude.ai routines always use the main account.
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
| GET | `/api/profiles` | query `teammates=1?` | 200 `(Profile & {pathExists, running})[]`, in the user's order (`board-order.json`), then the boards it doesn't name by `createdAt`. Teammates' own boards only with `teammates=1`, last ("A teammate's own board") | |
| PUT | `/api/profiles` | `{order: slug[], board: slug, lessUsed?: boolean}`: the whole order after `board` was moved, and its group when that changed. Only `board` goes elsewhere: after the nearest board above it in `order` (else before the nearest under it), so a move, a new or a deleted board from another device meanwhile stays as it is | 200 `{order}`, event `profile.updated` of `board`. Both are saved or neither | 400 not an order, or `board` isn't in it; 403 a run or huddle that isn't working now; 409 `board` is a teammate's own; 500 couldn't save |
| POST | `/api/profiles` | `{name, path, baseBranch?, model?, effort?, ultracode?, provider?, codexModel?, codexEffort?, geminiModel?, geminiEffort?, grokModel?, grokEffort?, folderTurns?, workspace?: "worktree"\|"folder"}`; `~` expands | 201 `Profile` | 400 name, 400 not a directory, 400 effort, 400 provider/codexModel/codexEffort, 400 folder used by another board, 400 workspace |
| GET | `/api/profiles/:slug` | | 200 `Profile` | 404 |
| PATCH | `/api/profiles/:slug` | any of `name, path, baseBranch, model, mainModel, taskModels, provider, huddleProvider, helperProvider, codexModel, codexEffort, geminiModel, geminiEffort, grokModel, grokEffort, freshChatTokens, chrome, browsers, checkinOfferDismissed, effort, ultracode, copyFiles, setupCommand, cleanupCommand, doneCheck, keepAwake, folderTurns, lessUsed, artifacts, workspace, claudeAiConnectors, stallMinutes, setupDetected` | 200 `Profile` | 400 validation; 403 `chrome`/`browsers` from a run or huddle, `browsers` user only; 403 `doneCheck` from a run (an old `runCapUsd` is ignored like any unknown field); a changed `frontDeskProvider` user only (403); a changed model or effort of an AI (`model`, `effort`, `codexModel`...: what its own teammate works with) user only (403; sending what is saved passes); 400 a changed `helperProvider` `"gemini"`; 409 `name`, `path` or `lessUsed` of a teammate's own board |
| DELETE | `/api/profiles/:slug` | `force` (query or body): also stop what works there | 204, once everything that worked there has ended | 409 `“Oak table” is working. Nothing was deleted.` (the user, without `force`); 409 what would be lost (a run or chat without `force`); 409 `Couldn't stop … in 30 seconds. Nothing was deleted. …`; 409 being deleted already; 409 a teammate's own board; 403 `force` that stops work, from a program a run started that doesn't say so |
| GET | `/api/profiles/:slug/working` | | 200 `{working: {kind, id, title, board, who?, huddle?, carriesOn}[]}`: what a deletion stops. `kind`: `run` (also a planning chat), `visitor`, `question`, `huddle` (one per teammate at work), `quickChat` (with `worksOn` when a teammate's chat, kept on `board`, works on its home board), `job` (a running command) | 404 |
| POST | `/api/profiles/:slug/detect-setup` | body ignored | 200 `SetupDetection` | |
| POST | `/api/profiles/:slug/detect-check` | body ignored | 200 `{command, from}`: the done check the board suggests for the folder (`npm test`/`bun run test`/`pnpm test`/`yarn test` for a `test` script in package.json, `cargo test`, `go test ./...`, `pytest` or `uv run pytest`/`poetry run pytest`), `{command: "", from: null}` when none | |
| GET | `/api/profiles/:slug/commands` | | 200 skills and commands in the board folder | |
| GET | `/api/profiles/:slug/sessions` | | 200 Claude Code sessions of the folder, each with `live` and `ticket` (`{id, title}` or null) | |
| GET | `/api/profiles/:slug/files` | query `path` (relative), `ticket?` | 200 `{path, ...listDirPage()}` | 400 invalid ticket, 404 ticket, `FileError` |
| GET | `/api/profiles/:slug/file` | query `path`, `ticket?` | 200 `readFileForView()` | same |
| POST | `/api/profiles/:slug/open-file` | `{path, ticket?}` | 200 `{ok: true}` | same; a missing file: 404 `this file isn't there any more`; 403 not asked for on the Mac itself |
| GET | `/api/profiles/:slug/shell` | WebSocket (above) | 101 | 501, 403, 400, 404 |
| POST | `/api/profiles/:slug/find-links` | user only | 200 `Linker.find()` suggestions `{links, checked, by?}` | 403, 502 |
| POST | `/api/profiles/:slug/automation-setup` | user only | 201 `TicketView` (new Planning ticket, `automationSetup: true`) | 403 |
| POST | `/api/profiles/:slug/checkin-setup` | user only | 201 `TicketView` (`checkinSetup: true`) | 403 |
| GET | `/api/chat-search` | query `q` (every word must start a word of the message, any order; a word that begins with a Chinese character is found anywhere), `limit?` (default 8, at most 50); the page only | 200 `{hits: [{board, ticketId, title, status, uuid, at, who: "you"\|"claude", snippet}], total, indexing}`: user and Claude messages of every board's tickets, newest first, at most 2 a ticket. The snippet is cut around the start of the shortest stretch containing all words (first on a tie) | 403 from a run or huddle helper |
| GET | `/api/profiles/:slug/chat/search` | query `ticket` (default: the caller's own run ticket), `q`, `tools=1` | 200 `{text}` | 400 no ticket or bad query, 404 ticket, 403 out of reach |
| GET | `/api/profiles/:slug/chat/read` | query `ref` (`<sessionId>:<n>`, or `<ticketId>/<sessionId>:<n>` for a session only the ticket's run log lists, as search_chat gives it), `before?`, `after?` | 200 `{text}` | 400 bad ref, 404 no such chat, 403 out of reach |

Reach for chat search/read: huddle agents are refused; the user (no run header) may read any; a run its own ticket, a
main ticket its family, a chat answering the user's typed message any ticket on any board. Anything else is 403
`<id> is out of reach: ...`; a run of another board answering no typed message is 403 too.

## Quick chats

With personal bots enabled, use `teammate:<botId>` for new chats and explicit switches. Omitting the
face on creation selects the saved starter. Older Agent chats appear under the bot with that immutable
upgrade origin, even after a rename or Agent change. Only the history filter changes. The archived
execution settings and each board’s files stay in place. A missing teammate never falls back to a
different bot in that list.

The web client includes `expectedFace` on messages and teammate switches, including retries.
It is the last displayed face ID (empty for unlinked history). The server checks it under the
chat write lock. A mismatch returns 409 without sending or changing the owner. Older clients
may omit it. A queued message or interrupted reply with a different or unknown recipient stays
unsent. The view exposes one held message at a time through `accountBlock` with code
`owner-missing`. Sending that text explicitly removes it from the held list.
Ticket drafting and conversion return 409 while recovery is pending or the current conversation
belongs to a different teammate or agent. Get a reply from the selected teammate first.

Prefix `/api/profiles/:slug/chats`. "User only" here is the `userOnly` check, which a
live run or chat passes too, but not for key and connect boxes and private home chats (a page in a board browser may
[look at those](#looking-from-a-board-browser)). A route with `:cid` answers
`404 chat not found` first for an unknown chat. `QuickChatView` is in quickchat.ts. A huddle helper
(`x-ckanban-huddle-agent`) needs its live pass like a run; the refusal of others reads `Quick chats is for the user only, from the board in
a browser: ...`.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/chats` | query `limit?`, `before?`, `ai?` (face), `q?` (title or opening message) | no limit or search: 200 `QuickChatView[]`; with `limit`: 200 `{chats, next}` | |
| POST | `/chats` | `{text, ai?}`; user only | 201 `QuickChats.send()` result (new chat, with `ai`: a teammate ID prefixed by `teammate:`; omitted uses the board default) | 403, 400 empty message, 400 invalid or unavailable teammate, 409 `AccountBlock` (no chat is made), 413 message too long |
| POST | `/chats` | `{text, asideOf: <ticket id>}`; user only: a side question ("Ask aside") about a ticket whose run is at work | 201 the new chat, with whoever sits at the ticket's desk, on a copy of the ticket's conversation as it is now. The view has `side: {ticketId, title, at, note?, over?}`; its `/conversation` gives only what came after the copy (`at`). It runs in the ticket's folder with the run's model, effort and instructions, under the chat's own identity. The ticket, its run and its conversation don't change | 403, 400 empty message, 404 no such ticket, 409 `{error}`: the run is still starting or has just finished, or the conversation couldn't be copied; 409 `AccountBlock`; 413. No chat is made |
| GET | `/chats/:cid` | | 200 `QuickChatView` | 404 |
| PATCH | `/chats/:cid` | `{title}` and/or `{ai, expectedFace?}`; user only | 200 the chat (`QuickChatView`) | 403, 400 `ai` unknown or not a string |
| DELETE | `/chats/:cid` | user only | 204 | 403 |
| GET | `/chats/:cid/context` | | 200 cached context usage (`ContextUsage.view`) | |
| POST | `/chats/:cid/context` | user only | 200 fresh context usage | 403, 409 |
| POST | `/chats/:cid/messages` | `{text, expectedFace?, typed?, requestId?}` (`typed` as in a ticket's chat); user only | 200 send result (a known `requestId`: the chat as it is plus `sentBefore`, see "Messages sent once") | 403, 400 empty, 413 too long, 409 the chat became a ticket, is being made into one or is being rewound, 409 `AccountBlock` (nothing is sent or saved) |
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
| GET | `/chats/:cid/tool/:toolUseId` | query `row?` (a teammate's own chat: the number of the reply the step belongs to) | 200 tool call detail | 404 |
| POST | `/chats/:cid/key-cards/:uuid` | `{keys: {NAME: value}}` or `{self: true}`; user only | 202 `QuickChatView` with `keyCards[uuid] = {saved, self?, at}`; only names the box asked for are saved, for the chat's board (the same store as a ticket's key box); the chat carries on in a new run with a message naming the keys (never a value) | 403 user only or a chat saved by the old Telegram front desk, 400 no key or no box id, 404 box gone, 409 in flight, already answered, the chat became a ticket, or saved but not delivered |
| POST | `/chats/:cid/connect-cards/:uuid` | `{state: "connected"\|"skipped"}`; user only | 202 `QuickChatView` with `connectCards[uuid] = {state, service, at}`; the chat carries on in a new run saying the service is connected or skipped (a hidden board message, see below) | 403 user only or a chat saved by the old Telegram front desk, 400 bad state or no box id, 404 box gone, 409 in flight, already answered (`...: you carried on in the chat` when the box was closed by a message) or the chat became a ticket |

A chat displays its manual or generated title, falling back to the full first meaningful line of its first message with Markdown marks removed.
`titlePreview: true` marks a temporary opening line to display on one line, including when naming fails.
A nonempty `q` searches that title and the complete opening message by case-insensitive substring, including endings, and returns pages even without a limit.
Each search examines up to 500 indexed chats after the cursor. Follow `next` even on empty pages, keeping the query and face.
Reset the cursor when either changes.

Drafting asks the current teammate in a separate call with the opening message and recent conversation.
Discarding the answer changes nothing. Confirm by sending the edited single-line title, description and unchanged revision to
`/ticket`. A stale revision requires a fresh draft. A successful confirmation creates a linked Backlog ticket.

Use `teammate:<permanent ID>` in `ai` requests and history filters. The view's `face` follows that identity
through renames and agent changes. Hidden identities remain searchable. Old software-only records use a proven
upgrade link, otherwise `face` is empty. The unfiltered list retains those conversations. `goneTeammate` marks
unavailable owners. Sending returns 409 (`owner-missing`) until an available teammate is chosen with PATCH.
The pre-ID contracts apply only during registry rollback.

A chat with a teammate runs with its instructions, model, effort and memory. Codex, Gemini and Grok
chats get the same access as a Claude chat (read and change files and run commands in the board's folder, the board's
connections and keys).

Claude replies use the account in use ("Claude's accounts" above); `accountSwaps` holds the lines about a move, `{at, text}`.

PATCH `{ai}` changes who answers next (also while a reply is under way: that one finishes as it was). A new agent or
teammate starts a fresh conversation at the next reply: the old one is listed in `earlierSessions` (`{sessionId,
endedAt, conversationWith?}`), so the conversation still shows it, followed by a "Fresh chat from here." note.
Quick chat entries and `chat.draft` events use `chatFace` for the session teammate (missing or null if unknown). Only show a face or
receipt for a matching teammate. While replying, `runningFace` identifies the active recipient. `{title}` renames as before;
a body with neither `ai` nor `title` clears the title (as before).

`AccountBlock` (409) applies when Claude is signed out or the AI's saved usage shows a full window.
```json
{"error": "Claude is resting: it is out of usage until 17:00.", "code": "account-out", "ai": "claude",
 "until": "2026-12-16T17:00:00.000Z", "offer": null}
```

`code` is `account-out` or `account-signed-out`. `until` gives the reset time if known. `offer` is null.

A reply that starts without that route check (a key box or Connect box answer's reply, a message queued during a reply,
one held over a restart) is checked when it starts, and one that hits a limit stops: the chat keeps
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
enabled, skipIfRunning, tags, quiet, model, teammate, provider, effort, partOf, browsers`. The view is `Schedule` plus `summary` (cron in words), `active`,
`partOfTitle?`.

**Runs on.** A schedule runs on a teammate or on an AI. `teammate` (a name, `@` optional) sets `provider`, `model` and
`effort` to null. Otherwise choose `provider` (`claude|codex|gemini|grok`, null uses the board default), `model` and `effort`. Each is
optional, null or `""` clears it, and missing means today's behaviour; a cleared or unset one isn't written to the file.
Refusals (400, `{"error"}`): `There is no teammate @x on this board. Pick one from the Team tab, or leave teammate empty
to pick an AI.`; `"x" is not an AI. Use ...`; a model or
effort the AI doesn't offer gets the teammate save's words (`Codex has no model "x". Pick one of: ...`, `Codex's
gpt-6.1-sol offers the efforts low, medium, high; "max" isn't one of them.`). Claude still takes any model id the old
check took. Picking another `provider` without a `model`/`effort` drops ones the new AI doesn't offer. A teammate is
checked only when the request sets it, so a schedule whose teammate went away can still be edited or paused.

A teammate schedule's view has `teammateHandle`, the name to show (`teammate` may be a permanent id); left out when the
teammate is gone or has no handle. List rows of a teammate schedule add `teammateAi: {provider, model, effort}` or
`teammateGone: true` when it no longer exists (no `teammateAi` then).

```json
{ "id": "q8w3n2xk", "name": "Weekly design check", "model": null, "teammate": "designer", "summary": "...",
  "teammateAi": { "provider": "codex", "model": "gpt-6.3-astra", "effort": "high" } }
{ "id": "p2m9x0aa", "name": "Inbox", "model": "sonnet", "provider": "claude", "effort": "high" }
```

What a fire does with it:
- The ticket gets the current `provider`, `model` and `effort`.
  A teammate ticket also gets `teammate` (the name, for the card's face) and `teammatePrompt`; every run of
  it gets that prompt as its instructions ("You work this ticket as the teammate @x. Your instructions as @x: ...").
- An AI at its limit, signed out or missing leaves the ticket in Ready with `waitsForAi`
  (`{provider, why, limit, resetAt, since}`, `lastActivity` = `why`). The board checks every 30 seconds.
  History records why it waited. The ticket starts once its AI can run. Old account waits use the normal AI check.
  A reset time the user set still applies.
- A ticket whose first start can't fetch the project's latest version (its online copy can't be reached) goes back to
  Ready with `waitsForAi` (`{provider, online: true, why, since, until, error}`, `lastActivity` = `why`) and no outcome.
  The board tries again every minute and starts it once the fetch works, until 4 hours after the schedule was due
  (`scheduleDue`, a run started by hand: when it was started). The ticket of a one-time job (`/jobs`) waits the same way,
  from the job's time. Then it ends in Review, `blocked`, with the message any
  other ticket gets at once. A message, a stop or a move ends the wait. The chat gets one note when it begins and one
  when it ends. Nobody rests meanwhile: a message isn't kept, it starts the ticket.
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
and to say so in their result). A board's own default Chrome only
says which Chrome a run uses if it needs one: it doesn't make a ticket need Chrome.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/schedules` | | 200 views plus `spend7dUsd`, `spend7dPlan`, `quietPerDay` (7 numbers), and for paused ones `pausedAt`, `pausedBy` (`"user"` or `{ticketId, title, board?}`) | |
| GET | `/schedules?offset=<n>` | also `selected`, `listOnly=1`, `finished=1`; `/loops` and `/jobs` take `offset` too | 200 one page: `{rows, total, offset, finished, detail}` with 20 rows; job rows also carry `tickets: {<id>: <title>}` for the tickets they name | 500 when the board's folder can't be read |
| POST | `/schedules` | `ScheduleInput` | 201 view | `ScheduleError` |
| PATCH | `/schedules/:sid` | partial `ScheduleInput` | 200 view | `ScheduleError` |
| DELETE | `/schedules/:sid` | | 204 | 403 a run, huddle seat or quick chat without its live pass, the remote listener without Origin, or a program the daemon started; `ScheduleError` |
| GET | `/schedules/:sid/history` | | 200 `ScheduleHistoryEntry[]` | `ScheduleError` |
| POST | `/schedules/:sid/run` | body ignored | 200 `{entry, schedule}` | 403 huddle seat without its live pass, 404 run ticket, `ScheduleError` |

`GET /api/routines?kind=schedules|loops|jobs` (no board in the path) lists one kind on every board, in the board
picker's order (Less used boards last), 20 rows a page. Query: `offset`, `board` and `selected` (open the page holding
that board's item), `listOnly=1` (no detail), `finished=1`. Answer: `{boards: [{slug, name, total, finished, batch,
error?}], total, offset, rows, detail, finished}`; every row and the detail carry their `board`. A board that can't be
read has `error` and no rows; the others still answer. With `counts=1` the answer is only `{boards, total}`. Another
`kind` is 400. It only reads: change an item through its own board's routes.

Who may delete a schedule: the user (with an `Origin`, the user-only check; without one, a program on this Mac the
daemon did not start), or a live run or chat, whose ticket gets a note with the schedule's name.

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

Any other task whose run ends after its main ticket went to Done (`runEndedAt` later than `doneAt`) with outcome
`needs_input`, `blocked` or `failed`, or a `test` task that ends `done` with verdict `problem`, brings the main ticket
back the same way: the note is `Back to Review: the run "<title>" needs you.` (`found a problem` for the verdict),
`wokeFromDone` is set, a plan that was done opens again and the main ticket's AI is woken with the result (for a task in
a group too). It doesn't go back to Done before its plan took that result in. A result the plan already knew, a good one,
a run the user stopped and a usage limit bring nothing back. Steps the user left in Backlog don't start because of it: a
running plan is paused then (a done one stays done), and the card alone tells of the problem.

## Automations (loops)

Prefix `/api/profiles/:slug/loops`. Input fields (`LoopInput`, loops.ts): `name, enabled, service, passes, script,
everyMinutes, column, autoStart, askClaude, instructions, partOf`.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/loops` | | 200 `LoopView[]` | |
| POST | `/loops/test` | `LoopInput` (script to try); user only when `passes` names any pass (a key the script would get as a variable, or a connection it would reach with the automation's rights, past the switches for the caller's AI and board) | 200 `LoopManager.test()` result | 403, `LoopError` |
| POST | `/loops` | `LoopInput`, `requestId?` (as in New ticket: the same one again gives 200 with the automation it made, 410 when that is gone); user only | 201 `LoopView`; a first check starts in the background | 403, `LoopError` |
| PATCH | `/loops/:lid` | partial `LoopInput`; user or live run (below); query `previous=1` | 200 `LoopView`, with `previous` (the `LoopView` before) when asked; a new script or switching it on starts a first check in the background | 403, `LoopError` |
| DELETE | `/loops/:lid` | user or live run (below); query `previous=1` | 204, or 200 `{previous: LoopView}` when asked | 403, `LoopError` |
| POST | `/loops/:lid/check` | user only | 200 `LoopView` after the check (a switched-off loop is not checked) | 403, `LoopError` |
| POST | `/loops/:lid/copy` | `{to}` (board slug); user only | 201 `LoopView` of the copy (switched off, nothing seen yet) | 403, `LoopError` |

`LoopView` is the saved `Loop` plus `state` (`ok`, `unsupported`, `needs_connection`, `script_changed`), `problems`,
`script` (the file's text now), `passViews`, and what the last check found: `seenCount`, `lastFound`, `lastItems`
(each `{id, title, link?, state, ticketId?, note?}`; `state` `new`, `added`, `waiting`, `skipped`, `first`, `seen`).
Changing and deleting are for the user (page, phone or own terminal) and a run or chat that works now, on any board, as
deleting a schedule is; each is one line on that ticket. `passes`, and `script` on an automation that has passes, are the
user's alone (their page or phone; 403 for anyone else, nothing changed), decided on the saved record under the
automation's lock: the script runs with those rights, which may be off for that AI. A part of `askClaude` left out keeps
its value. When it isn't the user's page, the first check starts only if the automation was off or the script is new.
There is no separate history route: these fields and `lastCheckedAt`, `lastFiredAt`, `lastError`, `lastFailure` (`{at,
error}`, kept after a good check; absent until one fails; also on list rows) are the history. Saved keys are masked in
both errors before they are saved or sent.
The first check after a save or switching on only notes what is there (`first`, no tickets). A failed check sets
`lastError` and a wait (`backoffUntil` in the state file, 2 minutes doubling up to 30). The daemon's timer (see "Work the
board starts by itself") checks each switched-on loop at most every `everyMinutes` (less 5 s); `check` ignores both.

The user is told twice at most about one fault. It found something but its ticket could not be made (also when Ask your
teammate first failed): an urgent alert at once, and no second one until the case is over: a check gets every item
through (at least one new one became a ticket or was skipped, none is left for the next check) or the automation is
saved. That also ends the alert, as deleting it does. The check itself fails: one ordinary message (off with the "failed"
alerts) after 3 failures in a row over at least 30 minutes, once until a good check or a save. A service's "slow down"
doesn't count, and a check over 10 minutes later than planned (the computer slept) starts the count again. A switched-on
automation in state `needs_connection` or `script_changed` doesn't check, but once due it counts as a failure too (every
15 minutes, not within 10 minutes of a real check), with `problems[0]` as the error: the same one message after 30
minutes. `lastCheckedAt`, `lastFailure` and `backoffUntil` stay as they were, so it goes on at once when put right.

## Jobs (one-time)

Prefix `/api/profiles/:slug/jobs`. Input (`JobInput`): `name, at, action` (`JobAction`). The view is `Job` plus `when`.
Changes from `x-ckanban-run` are credited to that ticket.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/jobs` | query `ticketId?`, `finishedDays?` (1..365) | 200 job views | |
| GET | `/jobs?scheduledBy=<id>,<id>` | ticket ids | 200 job views: only the jobs still `scheduled` that those tickets scheduled (a main ticket counts with its tool tickets, which a delete takes with it), oldest due first | |
| GET | `/jobs/:jid` | | 200 job view | `JobError` |
| POST | `/jobs` | `JobInput` | 201 job view | 403 huddle seat without its live pass, 404 run ticket, `JobError` |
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

**A reminder** (`action` `{"kind": "reminder", "text"}`; `name` may be left out, it is made from the words; the saved action also has a
`title` and `body` for a version from before reminders, which takes the job for a ticket) reminds the user, with
no AI, no ticket and no command. Only a teammate's live reply in a chat of the [Chat page](#chat-page) may make one, on the chats'
home board; anyone else gets 403 with what fits there (`follow_up`, `notify_user`), another board 409. The job keeps
`chat: {bot, name}`, the teammate's id and its name then. Everything else is as for other jobs (list, change the words or the time,
cancel, run now), but a reminder can't become another kind, nor another job a reminder (400). At its time:

- its words stand in that chat as a `reminder` entry, once (the line's key is the job);
- every notification channel that is on gets "Reminder" with the words; a tap opens `#/~chat/<bot>`. Which kinds of ticket alerts are on
  doesn't matter. In the user's night hours, with the alerts teammate on and night alerts not allowed, the line comes at its time and
  the alert in the morning (`held-reminders.json`). At send time skip a matching reminder that is no longer open. Undo reopens it. Old or unreadable state still sends. A waiting reminder then has `alertWhen`, when the alert comes, in words like `when`. It is no wait and no message: Need me and the Inbox don't have it.

Then it is `done` (`failed` with `result.message` when its line couldn't be written; the alert still goes out). One due while the board
was off comes once, as soon as it is back; over 2 minutes late its words end with "(was due Tue 20 Oct 17:00)". One the board was cut
off from while telling it is told again after the start, without a second line. It comes also while the Chat page is off, and goes with
its board when that is deleted. `list_jobs` hides the words from a remote agent.

## Work the board starts by itself: timers

Four timers look for due work: schedules (every 30 s), one-time jobs (30 s), automations (60 s) and follow-ups (30 s).
Each also looks once right at start, so work that came due while the daemon was off fires then (as `missed` for a
schedule, late for a job, `missedAt` for a follow-up over 12 hours late). There is no test clock: times are the real
clock. **Test hook:** `CKANBAN_TICK_MS` (a whole number of ms, 50 to 60000) sets all four periods, so tests see jobs
and schedules fire within a second of their time; unset or out of range, the periods above apply. It doesn't change
any limit: a job's `at` and a schedule's cron minute still decide when it is due, a follow-up is still at least 1
minute away, and an automation is still checked at most every `everyMinutes`. The daemon logs the period it uses.

### What a follow-up waits for

`waitsFor` on `POST /follow-up` names one thing the board can see happen; the time stays required and is the latest
moment. Saved as `followUp.wait` (see `schemas/ticket.schema.json`); a follow-up without it has only its time.

- `{restart: true}`: the board started after the follow-up was set (a clean stop, a crash or a new build alike).
  Meanwhile a ticket in `review` with outcome `done` and no `prUrl` has no `attention` for being ready to review, so it
  is in no count, Inbox or alert, and its card sits in the Tracking row; everything else it asks still shows.
- `{ticket, board?}`: that ticket is Done. A new run of it that fails or ends blocked, or its deletion, wakes too and says
  so. Tickets that would wait for each other (by follow-ups or `dependsOn`, also through others) are refused.
- `{pullRequest: <link>, events?: ["review", "checks", "merge"]}`: a submitted review (not the author's own answers),
  its checks all finished, or merged; a merge or a close always wakes. Refused on a board whose folder has no version
  history or without `gh`. Each pull request is looked at once per round (90 s; `CKANBAN_TICK_MS`) however many tickets
  wait for it, and not for a ticket that works now. A change is told at the look after the one that found it, so
  changes that come together wake once; a merge or close at once. Failed checks the board sends to the ticket itself
  don't count. After 3 failed looks (or one when it is set) `wait.blind` says why, the ticket gets one comment, and the
  looks go on.

The follow-up timer (30 s) wakes the ticket when it happened, under the same rules as at its time (not while it works,
turns in a shared folder...), also over 12 hours late. The `woke` line of `followUpLog` has `waited` (`restart`,
`ticket`, `pr`) and, unless its time came first, `event` (what happened); `followUpRun.event` holds it while that run
goes. A run that a restart cut off, and that carries on with a wait for that restart, is told in its prompt instead of
being woken again.

A follow-up's run on a ticket in Done that ends at a usage limit goes back to Done, which never continues by itself. The
follow-up is set again (same `note`, `cancelOnReply` and `setAt`, no `wait`, `event` when it had one), due a minute after
the reset and at least 5 minutes away, unless that run set the next one or somebody stopped it. With an unread message of
the user the ticket goes to Review instead and continues after the reset like any other.

One that fails, or can't start (also "blocked": the online copy was out of reach), brings its ticket back from Done to
Review with the comment "Moved back from Done: its follow-up failed.", so it asks for the user as "Run failed". Not when
the user stopped the run or moved the card meanwhile. In Backlog it stays there.

## Team: presets, templates, squads, learned, notes

Prefix `/api/profiles/:slug`. Writes here are for the user or a live run ([Who is calling](#who-is-calling)), else 403. `scope` is
`"board"` (default) or `"global"`.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/huddle-presets` | | 200 the Team list: `@main` and the user's teammates (global and board), each with its AI settled (see "Teammates: AI, model and effort") and `about`; built-ins the user never changed are not in it (they are the gallery) | |
| POST | `/teammates/manage` | action and fields per manage_teammate, same permissions as create | 200 Team action result | 400 invalid, 403 caller, 404 unknown teammate, 409 conflict |
| POST | `/teammates/create` | name, prompt and optional role settings, board or global, user, live chat pass or keyed MCP | 201 created or 200 identical, `{created, teammate}` | 400 invalid, 403 caller, 409 conflicting or reserved name |
| POST | `/huddle-presets` | preset fields plus `scope?` | 201 saved teammate (as the list shows it) | 403, 400 bad field or a model or effort its AI would refuse, 409 the name is an AI's own teammate (edit that one with PUT) |
| PUT | `/huddle-presets/:name` | preset fields plus `scope?` (name from the path) | 200 saved teammate | 403, 400 as POST |
| POST | `/huddle-presets/:name/rename` | `{name, scope?}` (the new name) | 200 `{teammate, squads, schedules}`: renamed at its level (the one asked, else the one in effect); every squad seat naming it (`preset` or `teammate`) follows: a board teammate's squads on this board, an all-boards teammate's squads for all boards and on every board without its own teammate of that name. `squads` lists `<scope>:<squad>` changed; schedules on those boards that run as it follow too, `schedules` lists `<board>:<id>` changed. Its notes files move with it, every line kept (onto a file under the new name, the lines it lacks are added; the all-boards file is copied, not moved, while a board keeps its own teammate of the old name); `notesNotMoved` (only when some file couldn't be written) lists the files left whole under the old name | 403 not the user or a live run, 400 no name or `main`, 404 no such teammate, 409 the new name is taken (any teammate here or for all boards, `main`, a reserved handle) |
| DELETE | `/huddle-presets/:name` | query `scope?` | 200 `{reset, presets}` (`presets`: the Team list; `reset: true` when the user's own one for all boards shows again). The same deletion as `POST /teammates/:name/delete` with nobody named, so it only goes through for a teammate with no job, no desk and not the default | 403, 404 not at this level, 409 a built-in, 409 `{error, missing, handover}` something needs somebody first (see "Deleting a teammate") |
| GET | `/teammates` | | 200 `{default, needsFirst, teammates, jobs}`: the one list of teammates (see "One list of teammates") | 404 board |
| POST | `/teammates/default` | `{name, scope?}` (`name` with or without `@`, optional for `inherit`) | 200 the new `GET /teammates` answer | 403, 400 no name, or `scope: "global"` for a teammate only this board has, 404 no such teammate or board, 409 the board isn't moved to the one list yet (a file of it can't be read) |
| POST | `/teammates/first` | `{ai, name?, also?}` (setup): `ai` the AI its first teammate runs on, `name` what the nameplate says (at most 24 characters; empty: the AI's name), `also` other AIs that join | 201 the new `GET /teammates` answer. The teammate is that AI's own (`aiOf`), for all boards, the default everywhere and, on Claude or Codex, with the jobs (`alerts`, `small`; one saved before stays), saved under its permanent ID; its handle is made from the name. A board that picked another AI gets that AI's teammate as its default | 403 not the user or a live run, 400 unknown AI, a reserved or too long name, 404 board, 409 the board has a first teammate already (a second tap), the name is taken or another AI's, or the board isn't moved yet |
| PUT | `/jobs` | `{jobs: {"<job id>": "<teammate>"}, scope?}` (ids `alerts`, `small`, `schedule:<id>`; `scope` is for `small`: this board's own, or `global`) | 200 the new `GET /teammates` answer. All are checked before any is changed | 403, 400 no jobs or not a job, 400 `alerts` or `scope: "global"` for a teammate only this board has, 404 no such teammate or schedule, 409 it can't do the job (text from outside) or the board isn't moved yet |
| GET | `/teammates/:name/now` | | 200 where it is right now on this board (see "Right now") | 404 |
| GET | `/teammates/:name/handover` | query `scope?` | 200 what deleting it needs (see "Deleting a teammate") | 404 |
| POST | `/teammates/:name/delete` | `{takers: {"<key>": "<teammate>"}, default?, scope?}` | 200 the new `GET /teammates` answer plus `deleted: {id, name, handle, label, scope, at, moved: {desks, jobs}}` | 403, 404, 409 `{error, missing, handover}` |
| POST | `/teammates/undo-delete` | `{id}` (from `deleted`), or `{name}`: its newest deletion | 200 the new `GET /teammates` answer plus `restored: {id, name, handle, label, desksKept: [{board, ticketId, title, who}]}` | 403, 400 neither, 404 nothing to undo, 409 the name is taken again |
| GET | `/teammate-gallery` | | 200 `{default, ais, entries, faces?}` (below). `faces` maps each role animal and `unknown` to the available `{animal,tile}` preview. Saving checks again. | 404 board |
| POST | `/teammate-gallery/:name` | `{scope?}` or no body | 201 `{teammate, scope, where}`: the teammate made from entry `:name` | 403 not the user or a live run, 404 no such entry (`main` included), 400 bad scope |
| GET | `/huddle-roles` | | 200 available bots and roles (Personal bot seats and squads) | 409 unavailable store |
| GET | `/huddle-templates` | | 200 squads with resolved seats or `unavailable:true` | |
| POST | `/huddle-templates` | template fields plus `scope?` | 201 | 403, `HuddleError` |
| PUT | `/huddle-templates/:name` | same | 200 | 403, `HuddleError` |
| DELETE | `/huddle-templates/:name` | query `scope?` | 200 `{reset, templates}` | 403, 404 not at this level, 409 a built-in |
| POST | `/squads` | `{squad, scope?, replace?, card?: {ticketId, uuid} \| {huddleId, learningId}}` | 201 `{squad, teammates, ...}`; a ticket card is marked saved | 403, 400 bad card, 404 card ticket, 409 name taken without `replace` |
| GET | `/learned` | query `count=1` | 200 `{changes, newCount, cleanedAt, cleaning, cleanError, cleaner}` (see "Changes and the clean-up"), or `{newCount}` with `count=1` | |
| POST | `/learned/seen` | | 200 the same (writes `learned/pile.json` `seen[<slug>]`, `newCount` 0) | 403 |
| POST | `/learned/clean` | | 200 the same with `cleaning: true`: the clean-up of this board's memory and of the one for all boards started in the background (one that is running goes on) | 403 |
| POST | `/learned/changes/:id/undo` | | 200 the change | 403, 404 no such change, 409 already undone or it can't be |
| POST | `/learned/changes/:id/redo` | | 200 the change | same |
| GET | `/memory` | | 200 `{rules, facts, claude, cap, ruleMax, factMax, titleMax, topicMax}` (see "Memory" below) | 404 board |
| GET | `/memory/:id` | | 200 the line with its whole `text`: a rule, a fact or a file of Claude's own memory (`c_...`). Opened by a teammate it counts (`opened`) | 404 board or line |
| POST | `/memory` | `{kind?, text, title?, topic?, scope?}` (`kind` `rule` (default) or `fact`, `scope` `board` (default) or `all`) | 201 the line, with `changeId` and `moved` | 403 (see "Who may change it"), 400 empty, over the limit (never cut) or a bad field, 409 the memory says it already |
| PUT | `/memory/:id` | any of `{text, title, topic, kind, scope, withUser}`; another `kind` or `scope` moves it there | 200 the line (a rule has a new `id` when its text changed), with `changeId` and `moved` | same, 404 gone or changed meanwhile |
| DELETE | `/memory/:id` | | 200 the line that is gone, with `changeId` | 403, 404 |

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
    "aiOf": "claude", "scope": "global", "gallery": null, "isDefault": true,
    "canWork": false, "restsTill": "2026-12-17T14:00:00.000Z", "why": "Claude is out of usage.",
    "learned": 2, "jobs": [{ "id": "alerts", "kind": "alerts", "title": "Tells you what needs you", "scope": "global", "off": null }],
    "outsideJobs": { "can": true, "why": null },
    "counts": { "desks": 1, "visiting": 0, "meetings": 0, "tasks": 2, "chats": 0, "needsYou": 1 }
  }],
  "jobs": [
    { "id": "alerts", "kind": "alerts", "title": "Tells you what needs you", "note": "Alerts, the Inbox and summaries, for all boards", "scope": "global", "off": null, "who": "claude" },
    { "id": "small", "kind": "small", "title": "Small jobs", "note": "Lessons from your corrections, simpler words, explanations, related tickets", "scope": "board", "off": null, "who": "codex" },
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
- **A run** takes model and effort from the ticket, else that teammate, else the board's settings.
- **Can work now** (`canWork`, `restsTill`, `why`): one answer for all boards, kept in memory and worked out every 30 s
  with the limit pass, and at once after an AI was probed again or a sign-in changed.
  `restsTill`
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
- **Alert eligibility** uses `outsideJobs.can || outsideJobs.alerts`. Codex and Grok may take explicit alert and Small jobs assignments. Grok gets them only when the user picks it: a first setup, a move from older settings and the suggested taker of a handover never choose it.
  It receives the board's alert data only after confirming a temporary thread with no tools or environments.
  Small jobs require `outsideJobs.can`. Codex and Grok explanations can read project text files without shell access.
  Grok gets the board's text only after a first made-up question showed that its own log lists no tools, inside a
  macOS wall that allows no commands, no writes and no other files; if that can't be confirmed the job fails with the
  reason and no other AI takes over. Gemini is unavailable for both: one of its tools can't be turned off. Ineligible
  assignments return 409. A saved pick whose AI is no longer allowed stays saved: `who` names it, `off` says why, and
  nobody does the job until the user picks again.
- **On what**: the teammate's AI. A call on Claude keeps its own model (Haiku, Sonnet for the few
  that had it before); on another AI it gets that AI's light model, never more than the board's own setting for it. Its
  teammate out of usage: the call fails as it does at any limit. Its AI not signed in: the job is off with the reason.
- **`alerts` off**: the user gets one notification per wait, as with the helper off (`GET /api/helper`: `on` the
  setting, `jobOff` the reason).
- A schedule given with `PUT /jobs` runs as that teammate, with its model and effort.
- **Who wrote it**: `by: {name, label, face}`, the teammate as it was then, is on messages and the `/api/messages/alerts`
  cards, simplified replies, lessons and their changes, a suggested main ticket and the
  `find-links` answer. Missing on older ones and when the board's older AI setting wrote it.
- A board without a default teammate works by its older `helperProvider` for a job nobody was picked for (`who` and `off`
  null).

### Right now

`GET /teammates/:name/now`, from what the board keeps in memory (never by reading tickets, chats or logs), this board only:

```json
{
  "name": "nova", "canWork": false, "restsTill": "2026-12-17T14:00:00.000Z", "why": "Claude is out of usage.",
  "places": [{ "kind": "desk", "ticketId": "t_20261217_ab12", "huddleId": null, "chatId": null, "title": "Blue footer",
    "state": "rest", "note": null, "step": 2, "steps": 5, "restsTill": "2026-12-17T14:00:00.000Z", "since": "2026-12-17T09:12:00.000Z" }],
  "counts": { "desks": 1, "visiting": 0, "meetings": 0, "tasks": 0, "chats": 0, "needsYou": 0 }
}
```

- `kind`: `desk` (a ticket where it sits and work goes on, rests, waits or is ready for the user), `task` (a step of a main
  ticket, shown by itself), `visit` (answering in somebody else's ticket), `meeting` (a seat in a meeting under way) or
  `chat` (a floating chat). Desks nobody has started on are not listed. Planning tickets also count as desks while
  they need the user. Putting off the alert hides that wait until it comes back.
- `state` is the desk's own (`working`, `need`, `pick`, `back`, `rest`, `idle`, `done`); a visit is `working` or `rest`, a
  meeting seat `working`, `idle`, `rest`, `need` or `done` (`step` of `steps`: how far the meeting is). `note`: what it does or waits for. Work
  going on comes first. `counts` counts the places by kind; `needsYou` the desks in `need`, `pick` or `back`. The list's
  `counts` are the same numbers.
- Desk and task places include the ticket's `attention` and `outcome` when present. Only a reply with a written plan
  whose `cardWrite.before` is set and whose `cardWrite.uuid` matches the session's pending proposal includes
  `planReady: true` (Plan ready, See plan). The place omits the plan itself. Tasks use their outcome alone
  for a question, block or failure. A meeting seat in `need` gives its reason in `note`.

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
  "desks": [{ "key": "desk:kanban/t_20261217_ab12", "kind": "desk", "ticketId": "t_20261217_ab12", "title": "Blue footer", "status": "in_progress", "outcome": null, "state": "working", "restsTill": null, "step": 2, "steps": 5, "running": true, "board": "kanban", "boardName": "Kanban", "suggested": "claude", "takers": ["claude", "codex", "gemini"] }],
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
  Each desk or task can include the ticket’s `attention` (null when absent) alongside `outcome` and the optional `planReady: true`, as in Right now.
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
  has `gone: true`, Send now is 409) and waits as before after Undo. What the board remembers is shared, so nothing of it goes with a deleted teammate.
- **With a permanent ID** (every teammate since "Personal bot assignment") the same rules hold, with these differences:
  - It always goes from every board (`scope` none, `global` or `checked-global`; `board` is 400), hidden or not. `:name`,
    `default` and the takers may be an ID or a handle. Every answer has the `handle` beside the ID in `name`, and
    messages name it by its handle.
  - `jobs` also lists `tasks` (kind `tasks`; "Who does tasks" of all boards) and `tasks:<board>`, with the kinds of task
    in `tasks`. Schedules and tickets not started yet are listed also when it only had them as the default of an older version.
  - `version` changes with its handle and label. A `checked-global` deletion compares it, and of `expectedDefault` only
    `everywhere` and `boards`. A mismatch is 409 `{error, handover}` with the fresh handover, so a window can go on in place.
  - `canDelete` is false for the only teammate that isn't hidden.
  - It leaves the list and hands its defaults on in one write of the registry, last of all. Its instructions and face stay
    under its ID for Undo. Its handle is free at once. Undo is 409 while somebody else has the handle.
  - Old work keeps the ID and never moves to a new teammate of the same handle. `legacyOwners` of `GET teammates` has the
    row that names it: `{name, handle, label, hidden: false, deleted: true, botId: null, origin, now: null}`. A name an
    older version saved, whose teammate was deleted since, has `deleted: true` too.
- User or live run, like every write here; a program the board started may not without its live pass.

### Removing and adding an AI

"Your AIs" in Team, Defaults: an AI can be taken out of use for all boards at once. Its program stays installed and signed
in. `:ai` is `claude`, `codex`, `gemini` or `grok` (404 for another). Settings, schedules, squads and tickets that still name
a removed AI are kept as they are and use the one that took over.

- `GET /api/profiles/:p/ais/:ai/removal`: what there is to choose, from all boards.
  `{ai, name, canRemove, why, version, next: {ai, name} | null, teammates: [{id, handle, label, hidden, preset: "delete" | "move", jobs, desks, default, working}], people, tickets: [{board, boardName, ticketId, title, running}], stays, claudeOnly: string[]}`.
  `next` takes over: the default teammate's AI when it works, else the first that does. `canRemove` is false (with `why`) for
  the last AI that works and for one already removed. `preset` is `delete` for the plain teammate named after the AI, `move`
  for the others. `jobs`, `desks`, `default` and `people` are as in the hand-over above. `tickets` are open ones on the AI
  without a teammate of it; `stays` are those that can't change AI (a chat that began in the AI's own app).
- `POST /api/profiles/:p/ais/:ai/remove` `{version, teammates: {<id>: "delete" | "move"}, takers: {<key>: <teammate>}, default?}`.
  200 `{removed: {id, ai, name, at, instead, deleted: handles, moved: handles, tickets: number}}`. 409 `{error, removal}`
  with the fresh view, nothing changed: another `version`, a teammate or job without a choice, a taker that leaves too,
  nobody left on the team, or the last AI. A moved teammate keeps its name, instructions, jobs and tickets, and gets the new
  AI's default model and the closest effort. Tickets in `tickets` go to the default teammate. Work under way stops, gets a
  new chat with a summary, and goes on about 10 seconds later. Done tickets and `stays` stop too, and keep their chat.
- `POST /api/profiles/:p/ais/undo-remove` `{id}`: 200 `{restored: {ai, name, desksKept: [{board, ticketId, who, title}], stayDeleted: handles}}`.
  Everything is back, except tickets, teammates and picks somebody changed since. 404 once there is nothing to undo, also
  after a later removal of another AI.
- `POST /api/profiles/:p/ais/:ai/add` `{}`: 200 `{added: {ai, name, hasTeammate}}`; 409 `{error}` while it isn't installed or
  signed in. Brings no teammate back. It ends the Undo of its removal.
- **Who may**: removing and Undo as for deleting a teammate (the user's own browser, or a run or chat working now), but a
  run or chat can undo only until the stopped work has gone on (403 after); adding only the user.
- **Refused everywhere**: whatever would start new work on a removed AI, from the page, a tool or the command line, answers 4xx
  with a line that says the AI was removed and where to add it again. Nothing falls back to it. Lists of AIs to pick from
  (`GET huddle-presets/gallery`, hand-off, schedules, meetings) leave it out.
- **All or nothing**: `ais-removed/<id>.json` is written first. What fails takes the rest back, and so does the next start
  after a stop halfway.
- Each of the three changes emits `ais.updated` (read `/api/providers` again) and `core-agent.updated`.

### Memory

A board has one memory, which every teammate on it gets, and there is one more for all boards. Both have two kinds of
lines. **Rules** say how to work and are in every prompt in full. **Facts** say what is true about the project: only
their titles are in the prompt, by topic, and a teammate opens the ones it needs (`GET /memory/:id`, MCP `open_memory`).

```json
{"id": "3f9a1c20b7de", "kind": "rule", "text": "Run the tests before saying done.", "scope": "board",
 "source": {"kind": "ticket", "by": "board", "ticket": "t_20261217_ab12", "huddle": null}, "date": "2026-12-17", "withUser": false}
{"id": "f_mxyx6gcu", "kind": "fact", "topic": "Prices", "title": "Kitchen rates per foot", "text": "...", "scope": "board",
 "source": {"kind": "user", "by": "you", "ticket": null, "huddle": null}, "date": "2026-12-20", "opened": 4}
```

- `rules`: this board's first, then the ones for all boards, newest first. `ruleMax` 200 characters; a line from before
  that limit stays whole until it is edited or cleaned up. `cap` 30 rules per memory: a rule over it is never lost, the
  oldest one becomes a fact (`moved`, in the answer of the change that did it, lists them).
- `facts`: `factMax` 4,000 characters, `titleMax` 120, `topicMax` 40. Without a title it gets its first sentence.
  `opened`: how often a teammate opened it.
- `scope`: `board` (this board) or `all` (every board).
- `source.kind`: `user` (the user wrote it), `chat` (a teammate saved it because the user said so, `ticket` is where),
  `teammate` (`by` is who), `meeting` (`huddle`), `ticket` (a correction the board learned), or `older` for a line from
  before sources were kept.
- `withUser`: a rule only for runs the user talks to. Other runs don't get it.
- `claude`: Claude Code's own memory of this project (`<Claude's settings folder>/projects/<project>/memory/*.md`,
  `MEMORY.md` left out), `[{id, kind: "claude", title, about, opened}]`, `[]` when there is none. The board only ever
  reads these files, only inside that folder (a link out of it isn't followed), and has no way to change one.

**Which run gets it.** Every conversation gets the rules and the titles once, at its start: tickets, tasks, planning
chats, schedules, visitors in a ticket chat, meeting seats and floating chats. Meeting seats and unattended tasks go
without the `withUser` rules; a schedule's ticket gets them, as it reports to the user. A teammate that isn't Claude also
gets the titles of Claude's own memory; Claude has them already. Small background calls (titles, notes, learning) get none.

**Who may change it.** The user (as below), and every run, chat or meeting seat that works now (its live pass, MCP
`change_memory`). A run that ended, a job's command, a check script or a remote agent gets a 403.

#### Changes and the clean-up

`changes`: the newest 100 changes of this board's memory and of the one for all boards, newest first:
`{id, at, kind, slug, text, old, why?, where?, by?, ticket?, sources?, moved?, undoneAt?, undo}`. `kind` is `added`,
`edited`, `forgot` (by hand or in a chat), `saved` (learned from a correction or a meeting), `merged`, `shortened`,
`to_fact`, `renamed`, `removed` (the clean-up), `moved` (over the limit), `clash`, or `rewrote` and `sharpened` from
before Dec 2026. `undo`: whether it can be taken back. Undo changes only the lines that change touched, so what came
later stays; it never waits for a clean-up that is going on. A `clash` changes nothing: two rules say opposite things and one of them would let a teammate send, post,
pay or delete without asking, so both stay until the user settles it. `newCount`: learned lines since the user last
looked, at most 7 days old.

The clean-up runs once a week, and for one board with `POST /learned/clean`. The teammate with the small background jobs
does it (`cleaner`, its handle). It merges repeats, shortens long rules (the old words stay as a fact), turns narrow
rules into facts, gives facts better titles and removes a line only when another line says it, a newer one replaced it or
its own date has passed. It never removes what the user wrote and never loosens a rule about asking first. `cleanedAt`:
the last one; `cleanError`: why the last one by hand stopped.

<a id="from-the-user"></a>The user means: the user's browser or phone, or a program on this Mac the board
didn't start (the user's own terminal). Anything the board started (a run, a job's command, a check script, a floating
chat, the board's Terminal panel) gets a 403, with or without its run header. The same check guards every change of the teammates and squads
(`/huddle-presets`, `/huddle-templates`, `/squads`, `/teammates/default`, `/teammate-gallery/:name`, a huddle's `learnings/:id`, `/learned/clean`, `/learned/changes/...`) and, on a ticket,
`POST desk/...`, `POST limit`, `POST handoff` and `POST`/`PATCH`/`DELETE queued/:id`; and a `PATCH` that changes the board's AI
(`PATCH /api/profiles/:p` with a `provider` other than the one it has) or sends a ticket's `provider`. A live run or chat passes each of
them with its pass ([Who is calling](#who-is-calling)). A program in the process group or session of a live run or job counts as the
board's too, also after it detached itself (its parent gone); one that started a session of its own, or outlives every
process of the run's group and session, isn't found. The board's own group and session count when the daemon leads them
(under launchd); started from a terminal, they are the terminal's and stay the user's.

How long it takes: the daemon asks the system which program holds the caller's end of the connection (on a Mac directly,
no `lsof` or `ps` started: milliseconds, a few hundred on a very busy Mac). The answer is kept while that connection is
open, and a browser's first request on a connection (any request with `Origin`, `Sec-Fetch-Mode` or a `Mozilla/` user
agent) starts the look at once, so later clicks on it don't wait. A look that finds nobody, or is too slow (3 s, then once
more 30 s), isn't kept; too slow twice refuses. `CKANBAN_CALLER_LOOKUP_DELAY_MS` (contract tests only) makes every look
wait that long first.

### Teammates: AI, model and effort, and the gallery

Each teammate has its own AI (`provider`: `claude`, `codex`, `gemini` or `grok`), `model` and `effort` (null: that AI's
default), `providerPicked` (the user picked the AI by hand; false when it came from the gallery default), `gallery`
(the gallery entry it was made from, e.g. `designer`; null for one made from scratch), `addedBy` (`review` or `squad`
when a legacy review or squad added it, with `addedAt`; null when the user did). There is no separate label: the
@handle (`name`) is the only name, and lists show `about`, the first sentence of the prompt (at most 140 characters,
computed on read, never stored). `role` in a request is ignored and an old file's `role` is dropped. File fields:
`schemas/huddle-presets.schema.json`.


- **Can run**: installed, signed in (the kept `/api/providers` probe) and not at its usage limit.
  The same readiness as the hand-off (`RunLoop::ai_states`). **First AI that
  can run**: in the order Claude, Codex, Gemini, Grok (`provider::choice::first_can_run`).
- **Saving** (POST and PUT here and the MCP save tool through `Team::save_preset`): a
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

(A model in `ais` has `older: true` when its AI lists it as an older version, as in `GET /api/providers`.)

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

### Personal bot seats and squads

Under `/api/profiles/:slug`, GET `/huddle-roles` returns
`{bots:[{botId,name,label}],roles:[{roleId,label}],defaultBotId:string|null}`.
Roles are effective on this board, including built-ins and migrated custom roles. The catalogue never includes private pages or instructions.
For POST `/huddles`, meeting starts, proposals and templates, send one roster entry per checked role.
For POST `/huddles/:hid/participants`, send one entry as the body.
Use `{botId,roleId}`, `{botId,role,prompt}` for one custom job, or `{botId}` for the bot alone.
`role` is a public label. `prompt` is explicitly reusable. Put ticket-specific instructions in `focus`.
The optional fields are `handle,count,mode,lead,host,canEdit,workspace,focus,huddleEffort`.
A role never supplies any of these settings. The bot supplies the Agent. Claude work uses the account in use, for every teammate.
Missing roles or bots return 409. Conflicting roles return 400. Never retry with the role removed.

Each expanded agent participant has `botId,preset,role,handle,sessionId,status,running,gone,ai` and optional `roleId`.
`preset` is the bot's display handle at start. The local handle is unique within the room.
Use the actual handle for @mentions, participant routes, session reads, hand-ins and `only`.
Repeated Pip rows yield pip, pip-1, pip-2, pip-3. A count of four yields pip-1 through pip-4.
An exact handle wins over a bot name. Selection keeps suffixes. Meeting options include botId and nullable roleId.
The saved participant has its own token and frozen prompt. Neither appears in the room view.
A participant restart resumes its own session with the same role. The host ticket and invited tickets keep their own chats.

POST `/huddles/:hid/generic-squad` returns `{setup,proposal:{squad,why,newTeammates:[]},error:null,costUsd:0}`
without an Agent call. Use setup directly in the editor. Only helper seats are copied.
GET `/huddle-templates` converts old presets to bot and role references on read. Unavailable rows keep their original fields
plus `unavailable:true`. Show them for repair. PUT/POST and POST `/squads` store explicit IDs, custom roles,
handles and room settings. They omit focus, effort, ticket text and personal context. They never install teammates.
Historical combined prompts stay in the old room. Re-enter any custom instructions when saving such a room.

## Dreaming

Once a night an AI reads what is new on the boards that are switched on, and improves what the teammates know. Two reviewers
check every idea first. For now it changes one thing by itself: a board's own memory (rules and facts, never one the user wrote),
with Undo. Everything else becomes a Backlog ticket with the exact wording, "Dreaming: ..." with the tag `dreaming`: project
files, teammates, snippets, squads, skills, schedules, automations, alert rules and the memory for all boards. Which kind is
which is one table (`rust/board/src/dreaming/policy.rs`), so a page has to be ready for a change of any kind. Several changes to
the same thing on one night are one ticket; a ticket deleted before it is done counts as a no. One night covers all
boards, so these routes have no board in them.
- A line of the board's own memory that nobody but Dreaming ever wrote follows the user's newer words by itself. It is a ticket when
  words about asking first, sending, paying, deleting, other people or a limit would go, or a never or only that isn't about a
  browser, a window or a form of words. A line the user wrote is always a ticket; one they changed is checked as strictly as any other.
- A new line that only says a named tool is no longer used, or that a small step comes at once ("say so at once"), is saved in the
  board's own memory, unless it touches one of those subjects.
- A habit seen at least 5 times on 4 days gets one offer, a memory line or a ticket (at most three habits a night on each board).
  Once it got one, or the user said no to it (ticket deleted, change undone), nothing new is offered for it.
- Before an answer the AIs can look things up: search and read the project's files and version history (its main version, the online
  copy's where there is one), and search and read this board's tickets. The board does the reading for them: they get no tool, can't
  change, run, send or open anything, and never see a file outside the project's folder, one whose name says it may hold a key, a
  link or another board. Keys are hidden in what they get.

Reading is for whoever may read the boards. The writes follow the rule of `/learned/...` (the user, or a live run or chat
with its pass; see [the user](#from-the-user)).

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/dreaming` | | 200 `{settings, running, nextAt, waiting, latest, used}` (below); reads no day | |
| PATCH | `/api/dreaming` | any of `{at, boards, suggest}`: `at` `"HH:MM"` (24 h, this Mac's time), `boards` and `suggest` `{"<slug>": true \| false}` (Dreaming and [Suggested work](#suggested-work) on that board; either without the other), only the ones to change | 200 the new `GET` answer | 403, 400 bad time or not a boolean, 404 no such board (nothing changed) |
| POST | `/api/dreaming/run` | | 202 the `GET` answer with `running` set: a night starts now, in the background; its results join today | 403, 409 one is running or a restart holds new work, 400 no board is on |
| GET | `/api/dreaming/days/:date` | `:date` `YYYY-MM-DD`, or `latest` | 200 one day (below) | 400 not a date, 404 nothing is kept for that date (`latest`: no night yet) |
| POST | `/api/dreaming/changes/:id/undo` | | 200 the change | 403, 404 no such change, 409 `{error}` already undone, or the text has changed since (nothing is overwritten; `error` says so in plain words) |
| POST | `/api/dreaming/changes/:id/redo` | | 200 the change | same, the other way round |

`GET /api/dreaming`:

```json
{"settings": {"at": "05:40", "boards": [{"slug": "kanban", "name": "kanban", "on": true, "suggest": true}, {"slug": "personal", "name": "personal", "on": false, "suggest": false}]},
 "running": {"at": "2026-12-26T21:40:00.000Z", "step": "reading"},
 "nextAt": "2026-12-27T21:40:00.000Z", "waiting": null, "latest": "2026-12-26",
 "used": {"days": 7, "nights": 6, "ai": "Claude", "weekPercent": 4, "costUsd": 2.1}}
```

- `settings.boards`: every board in the user's order, archived ones left out. A new board, and every board of a new user, is off.
- `running`: null when no night runs. `step`: `reading`, `reviewing`, `changing` or `suggesting`.
- `waiting`: why a night that is due (`nextAt` has passed) isn't running; null when none is due, one runs or no board is on.
  `restart`: the board restarts first, and the night starts right after. That is so only when nothing else is active, when the
  restart holds new work, or less than an hour before it does; with other runs holding the restart back the night starts on time
  and the restart waits for it too. `soon`: it starts within half a minute. `failed`: it couldn't start; the board keeps trying.
  Such a night stays due: `nextAt` keeps its time until a start could save the day, and the day keeps no trace of the failed tries.
- `nextAt`: null while no board has Dreaming or its suggestions on. `latest`: the newest date with a day, null when there is none.
- `used`: what the nights of the last 7 days took, suggestions included. `ai` is the AI that did them (null: no night used one). `weekPercent` is
  the share of that AI's weekly plan, rounded to one decimal; null when it isn't known (an AI without a weekly plan). `costUsd`
  is the list price, null when unknown.

A day is the local date a night started on. A second night on the same date (Run now, a retry) adds to it.

```json
{"date": "2026-12-26", "older": "2026-12-25", "newer": null, "state": "done",
 "nights": [{"at": "2026-12-25T21:40:00.000Z", "endedAt": "2026-12-25T21:49:00.000Z", "state": "done", "error": null,
             "messages": 131, "boardsRead": 3, "weekPercent": 1, "costUsd": 0.4}],
 "boards": [
  {"slug": null, "name": "Shared by all boards", "shared": false, "changes": [], "tickets": [], "noticed": [], "turnedDown": []},
  {"slug": "kanban", "name": "kanban", "shared": false,
   "changes": [{"id": "d_9k2m", "kind": "file", "action": "edited", "target": "AGENTS.md", "title": "The quick build works for one test file too",
                "before": "A plain bun test looks for the release build.", "after": "A plain bun test looks for the release build. Point it at the quick build with the line below.",
                "why": "Two runs lost about 10 minutes each on this.", "sources": [{"slug": "kanban", "ticketId": "t_20261220_ab12", "title": "Fix the 4 backlog tests"}],
                "undo": true, "undoneAt": null, "stuck": null}],
   "tickets": [{"slug": "kanban", "ticketId": "t_20261226_cd34", "title": "Show “live” once the restart is done", "why": "You ask for it after most tickets.", "status": "backlog"}],
   "noticed": [{"id": "asks-if-live", "text": "You ask “is it live?” after a ticket finishes", "times": 4, "days": 3}],
   "turnedDown": [{"id": "n_41x", "title": "Always run every test before landing", "why": "It contradicts your rule to run only related tests.", "by": "help"}]}],
 "quietBoards": 8}
```

- `state`, of a night: `running`, `done` (it changed, offered, noticed or turned down something), `nothing` (it read, and nothing was
  worth changing), `idle` (nothing was new, so no AI was started) or `failed`. The day's `state` is `running` or `failed`
  when its last night is, else `done` when any night was, else `nothing`, else `idle`.
- `more`, of a night: `true` when there was more to read than one night does; the rest is read the next night, from where this one
  ended. Left out otherwise.
- `error`: null, or `{code, text}` of a failed night. `code`: `limit` (the AI is at its usage limit), `stopped` (the board or the
  Mac stopped it, now saved with "The board stopped before Dreaming was done."), `no_ai` (nobody can do it) or `failed`. `text`: one plain sentence. The next night reads those messages again.
- `suggestions`, of a night: what it did for Suggested work, `{boards, offered, error, ai, weekPercent, costUsd}` (`offered`: new ones it put on
  the boards). Its cost stands apart from the night's own `weekPercent` and `costUsd`. A failure there is only in its `error`: the night's state is that of
  the normal work (`idle` when only suggestions are on). Left out when suggestions are off everywhere or there was no time for them.
- `older`, `newer`: the nearest dates that have a day, null at the ends. The page moves with these; there is no list of all days.
- `boards`: only those with something in one of the four lists. All boards together (`slug` null) comes first, then the user's order.
  `quietBoards`: how many other switched-on boards had nothing. `shared`: colleagues share that project (also when the board
  can't tell).
- A change's `kind`: `rule`, `fact`, `file`, `teammate`, `snippet`, `squad`, `skill`, `schedule`, `automation` or `alert`. `action`:
  `added`, `edited`, `removed` (only what another line replaces), `paused` or `hidden`. `target`: what it is, as the user knows it (a path in
  the project, `@qa-lead`, a schedule's title); null for a rule or fact. `title`: the change in one plain line. `before` is null
  for something new and `after` for something taken out or paused; both are the whole part that changed, never a file around it.
- `undo`: whether Undo (or, with `undoneAt` set, Redo) can be used now. When not, `stuck` says why in plain words. A change of the
  memory is one entry of `learned/changes.json`: Undo here and Undo on the Memory page are the same, and each shows the other's.
- `sources`: where the proof is, at most 5. A ticket that is gone keeps its title with `ticketId` null.
- `tickets[].status`: the ticket's column now, null when it was deleted.
- `turnedDown[].by`: `proof` (the reviewer that opened the records: they don't show it, or a remark was about one case only), `help` (the
  one that checks that it helps: unclear, there already, or too small for a ticket), `both`, or `board` (the board's
  own check refused it, for example because the words are there already or no record shows it).

Event: `dreaming.updated` `{date}` when a night starts, moves on or ends, a change is undone or redone (`date`: that day), or the settings or `waiting`
change (`date` null). A night never sends an alert, adds to a count or leaves a card.

### Suggested work

Runs write down ideas they left alone (`ideas` on a ticket). Where it is switched on, the night finds the few that are worth the
user's time, after its normal work, and the board shows at most three on top of Backlog. New ideas of all tickets, tasks included, are
picked by their titles; the picked ones are checked in the project and the tickets (the look-ups above, and what tickets wrote in their results and their folders' `outputs/*.md`, where a run says why it decided against something); a second AI tries to show they are
wrong. An idea is offered only when both let it through and the line that shows it is really in the project. One that couldn't be checked isn't
offered. What shows is checked again on the nights after the project changed, and goes when it was built. Nothing is ever started without the user,
and nothing here sends an alert, a message or a count.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/dreaming/suggestions/:slug` | | 200 `{on, items, started, offered, since}` | 404 no such board |
| POST | `/api/dreaming/suggestions/:slug/:id/start` | | 200 the new `GET` answer with `ticketId`: a new card in Planning with the idea, the reason, what the check found and where it came from (`madeFrom`, tag `suggested`). The idea's own ticket gets `ideaCards[id]` `{state: "ticket", ticketId}` | 403, 409 `{error}` answered already, here or on its ticket (no second card) |
| POST | `/api/dreaming/suggestions/:slug/:id/no` | | 200 the new `GET` answer: never offered again (`{state: "dismissed"}` on its ticket) | same |
| POST | `/api/dreaming/suggestions/:slug/:id/undo` | | 200 the new `GET` answer: offered again, and the card of a start is deleted | 403, 409 `{error}` nothing to undo, a night came since, or the card left Planning or is older than 2 minutes (nothing is deleted) |

`items`: `[{id, title, why, size, at, from: {ticketId, title}}]`, at most 3 and `[]` while it is off. `size`: `Small`, `Medium` or `Large`. An idea answered on its own ticket is left
out at once. `offered`: how many were ever offered (the last 500), without the ones that were done before the user answered; `started`: how many of
them the user started; `since`: when the first one was offered, null when none was. One nobody answers in 7 days makes room and counts as offered, not started.

Event: `suggestions.updated` `{profile}` when the shown ones, an answer to one, a ticket a shown one sits on or the switch change.

## A teammate's own board

Where work goes that fits no board of the user: at most one per teammate, named after it ("Pip's board"). It is a board like any other (`Profile`), with `ofTeammate`: the teammate's
permanent id, slug `teammate-<id>`, and a plain folder of its own (`<data>/teammate-boards/<slug>`, `workspace` `"folder"`). Only the board is hidden: its tickets are in the Chat page, the Inbox, search,
alerts, plan use and spend as everybody's, and are read, changed, moved and deleted the same way.

- **Made when first needed:** by any request but a GET, HEAD or DELETE below `/api/profiles/teammate-<id>/`, by a ticket moved there, and by the Chat page when the chats are kept there. Also made again, empty,
  when its files are gone. Two requests at once make one. No such teammate: 404 as for any unknown board.
- **`GET /api/profiles`** leaves these boards out; `GET /api/profiles?teammates=1` lists them too, after the user's. `GET /api/profiles/:slug` answers for one by its slug.
- **Refused with 409** and one sentence, whoever asks: `DELETE /api/profiles/:slug`, `PATCH` of its `name`, `path` or `lessUsed`, and `PUT /api/profiles` with it as `board`
  (`Pip's board can't be deleted: work that fits no other board always has its place there.`). The other settings change as on any board.
- **Its name** follows the teammate's. A deleted or hidden teammate's board and tickets stay; a deleted one's keeps its last name.
- It can't be a teammate's home board, and Dreaming leaves it alone.

**No board yet:** `GET /api/profiles/~/teammates`, `GET /api/profiles/~/teammate-gallery` and `POST /api/profiles/~/teammates/first` work without a board, so a new install can add its first teammate on the
Chat page. `~` is no board anywhere else (404).

## Chat page

One ongoing chat per teammate, for all boards. The user tells a teammate what to do, it hands the work to tickets, and
the board writes in the chat when one of them needs the user, is ready to check, got stuck or is done. On from the
start, also on a new install without any board; the user can switch it off. Off, the chats answer 409 and nothing is written but reminders set before (see "Jobs"). A chat is the teammate's home chat (see "Teammates' homes") on one
board, the chats' home, so its live events are `chat.updated`, `chat.draft` and `chat.activity` with that board and the id
`home<bot>`. `:bot` is a teammate's id.

The settings and the ticket list are read by whoever may read the boards; the settings are changed by the user or a live run or chat
with its pass. A chat (`/chats/...`) is the user's alone, to read and to write, like a private home chat (403 for a run, a huddle, a
chat or a script); for anyone but the user `last` in the settings (what was said last) is null. `.../answer`, `.../send-file` and `POST .../trips` are the teammate's own calls, from its reply in that same chat; there it may also call `GET .../search`,
`GET .../message`, `POST .../rules` and `GET` and `POST .../questions`. `POST /api/chat-page/ask` is any teammate's own call, from a reply in a chat of the page or in a trip or exchange that began in one; the live pass alone says which. A page in a board browser may look at the chats and the open questions, and change nothing ([Looking from a board browser](#looking-from-a-board-browser)).

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/api/chat-page` | | 200 `{on, home, homeName, chats, fresh}` (below) | |
| PATCH | `/api/chat-page` | any of `{on, home, main}`: a boolean, a board's slug, a teammate's id | 200 the new `GET` answer | 403, 400 wrong type, 404 no such board or teammate, also a hidden one (nothing changed) |
| GET | `/api/chat-page/tickets` | query `since` (ISO time; the page sends its own midnight) | 200 `{tickets}`: every board's tickets that need the user, are ready to check or work now, the ones done after `since` (at most 60), and last those that rest at a usage limit and go on by themselves (`waiting` with `rests`) or come back at their next check (`waiting` with `followUp`; open, not a task, not at work and nothing asked, those on Tracking only and those that wait for the board's restart too; one that asks something stands with the tickets that need the user) | 400 |
| GET | `/api/chat-page/chats/:bot` | query `before?` (an `older`), `limit?` (30, at most 60) | 200 `{bot, home, chat, entries, older, tickets, trips, line}` (below) | 403, 404 no such teammate, 409 the page is off, 400 not a place in this chat |
| PUT, DELETE | `/api/chat-page/chats/:bot` | `{}` / | 200 the `GET /api/chat-page` answer. For a page from before every teammate was in the list: it is saved (`added`), and the list stays the same | same |
| GET | `/api/chat-page/chats/:bot/reminders/:uuid` | user only | 200 current reminder state, as on the entry | 403, 404 unknown or old reminder, 409 page off, 500 unreadable record or repeat |
| POST | `/api/chat-page/chats/:bot/reminders/:uuid/{done,later,undo}` | user only, `{rev}` from the row, plus `until` (future ISO time) for later | 200 current reminder state. Done and later take an open row. Undo reopens a done row or cancels a scheduled repeat. | same, 400 invalid time, 409 stale revision, repeated press or no longer waiting |
| POST | `/api/chat-page/chats/:bot/messages` | `{text, typed?, answers?, requestId?}` (`typed: true`: the user typed the words; without it they count as a suggested answer the user tapped, and the logs say `by: "button"`; photos and files as links to `/api/attachments/...`, as in every chat; `answers`: the `uuid` of the reply a suggested answer stood under; `requestId`: see "Messages sent once"), or `{retry}` with a reply's token | 202 the chat (with `sentBefore` when this `requestId` went in before: nothing happens), or `{accountBlock}` when its AI can't answer now (nothing was sent; `at` is when). While it answers, the message waits its turn: it is saved, and goes out by itself as its own turn, also after a stop, a restart or a usage limit (then the question the limit stopped goes first; alone it goes too, see `goesOn` below) | same, 409 "This question was answered or has changed. Your answer was not sent.": `answers` is no reply of this chat, or a message of the user is newer than it (answered, being answered or waiting), or the teammate asked something newer by itself (its other words and the board's news don't count). 503 the same `requestId` is still going in |
| POST | `/api/chat-page/chats/:bot/fresh` | `{}`; user only | 200 `{done, id?}`: the chat starts afresh ("Fresh start" below). `done`: `now`, `waits` (behind the reply on its way and what waits) or `nothing` (no message since the last one, or none at all); `id` names it for Undo | 403, 404, 409 the page is off |
| POST | `/api/chat-page/chats/:bot/fresh/undo` | `{id}`; user only | 200 `{done}`: the messages and the conversation from before are back | same (`waits` too when that Undo is on its way), 409 a message was sent since, or that fresh start still waits its turn |
| POST | `/api/chat-page/chats/:bot/stop` | `{reply?}`: the reply the user saw (the chat's `reply`) | 200 `{ok, stopped}`: that reply stops. Another one runs by now, or none: `stopped` false, and another one works on. When the board's own reply (a wake) made way for the user's message or Try again, its id also stops the reply right after it; pressed while the wake is still ending, Stop means that message too. Without `reply` whatever runs stops | same |
| POST | `/api/chat-page/chats/:bot/seen` | `{}` | 200 `{ok}`: the lines up to now count no more | same |
| GET | `/api/chat-page/chats/:bot/search` | query `q` (every word, any order and case), `from?` (a `next`) | 200 `{hits: [{uuid, at, kind, text, before, ref, cut}], more, next}`, newest first, at most 20; `ref` names the message for `.../message` (null for the board's lines); `cut` is the whole length in characters when `text` is only the part around a word, else null; `before` opens a page with the hit and up to 20 newer entries, and never ends on a question below the hit; `next` (null: the whole chat was read) goes on further back, also when this part had no hit | same |
| GET | `/api/chat-page/chats/:bot/message` | query `ref` (`chat:<row>:user` or `chat:<row>:reply`, from a search), `before?`, `after?` (how many messages before and after it, 0) | 200 `{messages: [{ref, at, kind, text, cut}], more}`, oldest first: that message whole, with the neighbours asked for (`user` and `reply` only, not the board's lines). At most 40 messages and 32,000 characters, the named one first: `cut` is the whole length when its text is longer than that, else null; `more`: neighbours were left out for it | same, 400 a damaged `ref`, 404 no such message |
| GET | `/api/chat-page/chats/:bot/rules` | | 200 `{revision, text, undo}`: what the user told it to keep for this page, one line each; `undo`: the `target` that takes the last change back (an undo too), or null | same |
| PUT | `/api/chat-page/chats/:bot/rules` | `{revision, text}` | 200 the new page | same, 409 it changed meanwhile |
| POST | `/api/chat-page/chats/:bot/rules/undo` | `{revision, target}` | 200 the new page | same |
| POST | `/api/chat-page/chats/:bot/rules` | `{keep?, instead?, decide?}`, from the teammate's reply (`keep_for_chat`): adds the line `keep`, in the place of the kept line `instead` when named; `instead` alone takes it out. `decide`: true keeps the line that lets it decide on its tickets' questions ("Questions a teammate decides" below), false takes it out | 200 the new page; each change also writes the reply's `saved` line (`<keep>`, `<keep> (instead of: <old>)` or `No longer kept: <old>`) | same, 404 no such kept line, 400 nothing named or longer than 500 characters, 409 the decide line in a reply no message of the user started |
| GET | `/api/chat-page/chats/:bot/questions` | from the teammate's own reply (`chat_questions`) | 200 `{questions}`: its open ones, whole ("Saved questions" below) | 403, 404, 409 the page is off |
| POST | `/api/chat-page/chats/:bot/questions` | from the teammate's own reply: `{title, question, choices?, background?}` saves one, with `id` it changes that one (what is left out stays), `{id, close: true, note?}` closes it | 200 `{id, title, closed}` | 400 a missing or too long text, 403, 404 not one of its own, 409 a title that is saved already, one that isn't open any more or is being answered |
| GET | `/api/chat-page/questions` | user only | 200 `{questions}`, newest first | 403, 409 the page is off |
| GET | `/api/chat-page/questions/:id/place` | user only | 200 `{bot, uuid, before}`: the reply that asked, `before` as a search's hit has it; `uuid` null while it is still being written | 403, 409 |
| POST | `/api/chat-page/questions/:id/answer` | `{text, typed, rev, requestId?}`; user only | 200 `{questions}` without it | 400, 403, 409 it changed since `rev`, is closed or being answered, its teammate isn't there any more, or the message can't be sent now (nothing was sent) |
| POST | `/api/chat-page/questions/:id/dismiss`, `.../reopen`, `.../snooze`, `.../unsnooze` | snooze `{hours?}` (up to 720; none: 24) or `{forever: true}`, else `{}`; user only | 200 `{questions}` | 400, 403, 404 or 409 not open any more; `reopen` (Undo of a dismiss) 409 when it can't be undone |
| POST | `/api/chat-page/chats/:bot/answer` | `{board, ticketId}`, from the teammate's reply | 200 `{ok, board, ticketId, title, text}`: the board gave the user's own message of this turn (`text`) to that ticket as the user's answer | 403, 400, 404 no such ticket, 409 (below) |
| POST | `/api/chat-page/chats/:bot/decide` | `{board, ticketId, answer}` (up to 4,000 characters), from the teammate's reply (`decide_ticket`) | 200 `{ok, board, ticketId, title}`: the ticket's open question is closed with the teammate's own decision | 403 the user didn't allow it, the ticket isn't this chat's, or only the user may answer; 400, 404, 409 it asks nothing, or asked after this turn began |
| POST | `/api/chat-page/chats/:bot/send-file` | `{path}` (absolute), from the teammate's reply (`send_file`) | 201 `{name, url, bytes, image}`, as a ticket's `.../send-file` | 403 not this chat's own live reply, outside the allowed folders (below) or hidden; 404 no such file; 400 empty or relative path, a folder; 415 a kind the chat can't show; 413 over 25 MB; 409 the page is off, or the file changed meanwhile; an mp4 as for a ticket |
| PUT, DELETE | `/api/chat-page/chats/:bot/queued/:id` | `{text}` / ; user only | 200 `{text}`: a message that waits its turn says this now, or is taken back (`text`: what it said) | 400 empty, 403, 409 it is on its way already, or it answers a saved question |
| POST | `/api/chat-page/chats/:bot/cards` | `{tool, input, result?}`, from the teammate's own reply ("Forms and cards" below) | 201 `{uuid, boardName}`: the card stands under that reply once it is done | 400 the card can't be read, or the board or ticket it needs isn't named; 403, 404 no such board or ticket, 409 no reply is being written |
| POST | `/api/chat-page/chats/:bot/cards/:id/claim`, `.../release`, `.../done` | `{}`; `{taken}`; `{state, taken?, ticketId?, board?, name?, scope?, huddleId?, loopId?, ids?}`; user only | 200 `{taken}`; `{ok}`; `{done}` | 400 a form, key or connect box (answered another way), no such `state`; 403, 404 the card or the ticket it names isn't there, 409 it was answered, or another press has it |
| POST | `/api/chat-page/chats/:bot/cards/:id/keys`, `.../connect` | `{keys}` or `{self: true}`; `{state: "connected" \| "skipped"}`; user only | 200 `{ok}` | 400, 403, 404, 409 answered already |
| POST | `/api/chat-page/chats/:bot/sends`, `.../sends/:id/report`, `.../sends/check` | from the teammate's own reply: as a ticket's `offer_message`, `update_message` and the Slack check | 201, 200 the card; check `{stopped, card}` | as a ticket's |
| POST | `/api/chat-page/chats/:bot/sends/:id/send`, `.../undo`, `.../dismiss`, `.../restore` | as a ticket's; user only | 200 the card | as a ticket's |
| POST | `/api/chat-page/chats/:bot/trips` | `{board, ask, visit?}` or `{board, visit, stop: true}`, from the teammate's reply (`go_to_board`); `board` a slug or a name, `visit` an earlier trip that goes on | 200 `{visit, board, name}` at once, or `{stopped}` | 403 not this chat's own live reply, 400 no `ask`, 404 no such board or trip, 409 the page is off, or the reply was stopped, 503 the board is about to restart |
| POST | `/api/chat-page/ask` | `{teammate, message, board?, exchange?}` or `{exchange, stop: true}`, from a teammate's reply (`ask_teammate`); `teammate` a handle, name or id (may be left out with `exchange`), `board` a slug or a name (none: that teammate's home board, else the chats' home), `exchange` an earlier one of this chat that goes on | 200 `{exchange, bot, handle, label, name}` at once (`exchange`: `<board>/<chat>`), or `{stopped}` | 403 no live pass of such a reply (nobody else's, the user's neither), 400 no `message`, 404 no such teammate (the text names them all), board or exchange, 409 the teammate is the caller, or the one who asked it and waits; the exchange is with another teammate; the user stopped it and hasn't written since; the reply was stopped; 503 the board is about to restart |
| GET | `/api/chat-page/chats/:bot/talks/:board/:chat` | query `before?` (an `older`), `limit?` (50, the most); user only | 200 `{board, chat, by, byUser, entries, older}`: an exchange's messages, oldest first, with those of everybody asked in turn. `entries`: `[{n, at, what, from, fromName, to, toName, text}]`, `what` `said`, `failed` (`text`: why) or `stopped`; `n` counts the messages. `by`: who wrote first; `byUser`: a message of the user started it | 403, 404 gone, or neither begun in this teammate's chat nor with it |
| POST | `/api/chat-page/chats/:bot/trips/:board/:chat/stop`, `.../again` | `{}`; user only | 200 `{ok}`, stop with `stopped` (false: it was over): no answer comes from a stopped one; `again` sends one that failed there once more | 403, 404, 409 it is on its way |

`.../answer` never takes words from the caller: other fields of the body are ignored. The message counts as the user's own (`by` in the
run log is `user`, or `button` for a suggested answer they tapped), closes the ticket's open form and wakes the ticket; `closedForms[uuid].by` is `chat` when a working run read it. An answer to a
task's question goes to its main ticket, or to the task itself when that one talks with the user (`ticketId` in the answer says which). 409,
with one plain sentence, when: the reply wasn't started by a message the user typed or tapped; the message starts with "/"; the ticket asks nothing;
it waits for a Send card, keys or a connection; this chat didn't hand it out and its question doesn't stand here with the teammate who works on it (`asksIn`), the message has neither its id nor its whole title, and the reply above it didn't ask about it alone (below); it asked
after the message was written (a form by its own time, also while the run still works); or the message was passed to it already.

The reply above asked about it alone when all of this holds, looked up by the board (whatever is unclear or can't be read counts as no): it is the finished reply
of this chat right before the message, was there when the message was sent, and has a question mark, bold words or answers to tap; it names the ticket as `<whole title> (<id>)` and
holds no other ticket's id, nor the title of another open ticket; it started and wrote to no other ticket; no news line or reminder stands between it and the message; the ticket asked before that reply began and
nothing was said in its chat since; no other ticket's title, and no waiting ticket's question, holds its id; and no card waits in it (a proposal, a teammate, a delete).

`.../send-file` copies a file into the attachments and answers with its link; the teammate puts that link in its reply, which is what shows the file. Allowed, after links are resolved: the
chat's own folder (`profiles/<home>/chats/home<bot>/outputs`, made at each turn), the chats' home board's folder, `profiles/<board>/tickets/<id>/outputs` of any ticket the board
knows, and `profiles/<board>/chats/<trip>/outputs` of this teammate's own trips. Never a hidden file or one in a hidden folder.

**Saved questions.** A teammate saves a question of its own when work can't go on without the user's decision. It waits under Needs you on the
Chat page without a ticket and without an AI at work, and counts on that page only. One of them: `{id, bot, rev, at, title, question, choices, background,
reply, snoozedUntil}`; `reply` is the `uuid` of the reply that asked, `snoozedUntil` null when it waits now, `rev` goes up with each change. At most 120 characters
in `title`, 1000 in `question`, 6 choices of 200 and 20000 in `background`.
- An answer goes to that teammate's chat as the user's own message, also days later or while a reply is on its way; the turn says which question it answers, with its
  background, and the entry of the message has `answered` (the title). The same `requestId` again does nothing. An answer to an older `rev` is refused, so a yes never counts for a draft the user hasn't seen.
- A tapped suggested answer under the reply that asked closes the question too when it is one of its choices. Under an earlier reply, from before the question changed, it is refused (409).
- `POST .../answer` never passes such an answer on to a ticket, unless the message has the ticket's title or id.
- Every turn of the chat names the open ones, also those put off. Each 5th message of the user also asks the teammate whether one is missing, with the last closed ones.
- Those of a hidden or deleted teammate, or of an earlier home of the chats, are not listed and can't be answered; they are back when the chat is. A deleted board takes its own along.
- They stay over a restart and `/clear`. Every change sends `chatpage.updated`.

**Forms and cards.** What a teammate's tools show in a ticket's chat stands in this one too: a form (`ask_questions`), a proposed ticket (`teammateName`: who will do it), a copy of a ticket (`propose_branch`, which names the ticket), a teammate, a
squad, a meeting, an automation, a deletion, a saved text, a key box and a connect box. They are saved with the reply that showed them (`cards` of its entry), so neither a restart nor a new session of the AI loses them. A card: `{uuid, done?, ...}`, `uuid`
`<row>.<id>`, with one of `questions` (and `title`), `proposal`, `branch`, `teammate`, `squad`, `huddle`, `automation`, `deletion`, `scheduleDeletion`, `snippet`, `keys`, `connect`, as a ticket's entries have them, and in each but a form the `board` and `boardName` it is for. Not shown here: `propose_helper_rule`. Trips and exchanges show none.
- Only the user's own press answers one, once. The page takes the card (`claim`), makes the thing through the same calls as a ticket's card, and says what came of it (`done`), or gives the card back (`release`) when the board turned the press down. Without an answer the card stays taken: a claim ends after a minute, and the same press then finds the ticket, copy or automation it made by the card's own id (`requestId`). `created`, `backlog` and `copied` need a ticket that is there; it then
  belongs to this chat as one it handed out. `done.state`: `created`, `backlog`, `copied`, `started`, `saved`, `deleted`, `dismissed`; of a form `answered` (`text`), `dismissed`, `closed` (`why`), `replied`, `replaced`; of a connect box `connected`, `skipped`, `carried`.
- The teammate hears at its next turn what the user did, and of a deletion that stopped halfway which tickets are still there. A key or connect box starts that turn by itself.
- A form is also a saved question, `form: {card, count}`: one row under Needs you, answered only on its card, through `.../questions/:id/answer` (`ask: {id, rev, sending}` on the card says with what). A message the user types instead closes it (`replied`), a newer form takes its place (`replaced`); news, reminders and replies the board starts leave it open.
- Keys go from the user's page to the board's keys. No chat file, log or turn holds a value: the card keeps the names, and `keys.replace` is true when one of them is saved already. `keys.board` says whose they are; the teammate's next reply has them in its environment when that is the board it works on.
- A message to someone else (`offer_message`) is a ticket's Send card, kept in the chat's own file and listed in `sends`. The user's Send starts a reply with the exact text, which the user's next message waits for; the record names the teammate (`bot`) in place of a ticket.

`GET /api/chat-page`:

```json
{"on": true, "home": "personal", "homeName": "Personal", "fresh": 2,
 "chats": [{"bot": "3f…", "handle": "pip", "label": "Pip", "does": "", "main": true, "running": false, "fresh": 2, "seenAt": "2026-12-25T21:45:00.000Z",
            "runsOn": {"ai": "claude", "aiName": "Claude", "model": "opus", "effort": "high", "modelLabel": "Claude Opus 5.6"},
            "homeBoard": {"slug": "flowers", "name": "Flower shop"},
            "last": {"at": "2026-12-26T08:16:55.576Z", "from": "board", "what": "ready", "text": "Valentine page with the rose boxes",
                     "board": "flowers", "ticketId": "t_20260901_rose"}}]}
```

- `on`: true unless the user switched it off.
- `home`: the board the chats are kept on. Picked once, the first time the page is used, and saved, so nothing that changes later moves the chats (another main teammate neither): the main teammate's own board
  (see "A teammate's own board"), but the oldest board for an install that used the page before there were such boards. When that board is deleted, new chats start on the main teammate's own board.
  Null while there is no teammate, or while the page is off and has none. A `PATCH` with another home shows that board's chats, and picking the old one brings them back; the app's own pages never send it.
- Work that fits no board becomes a ticket on the own board of the teammate in that chat, whoever does the work.
- `main` in the settings makes a teammate the main one of this page only; the default teammate, who gets new tickets, stays as it is.
  Never picked, or the picked one is hidden or deleted: the default one is main here (a hidden one is again once it is shown).
- `chats`: empty while the page is off. Every teammate that isn't hidden: the main one first; then those with
  `fresh` lines or a reply on its way (`running`), then the other chats, both with whoever wrote last on top; then those without a
  word yet (`last` null), by handle as on the Team page. A hidden teammate's chat is kept and comes back with it; meanwhile
  its reminders and its tickets' news stand in the main teammate's chat (a question first with whoever works on the ticket, see `asking`).
  `last.from`: `you`, `teammate` or `board`; a line of the board about a ticket has its `board` and `ticketId`. `runsOn`: as in "One list of teammates", on the board its replies run on; for a
  teammate without a chosen model, `model` and `modelLabel` are that board's, else the AI's usual one, with `modelDefault: true`. Not known: `model` null.
- `homeBoard`: the teammate's own home board, or null. Each reply in its chat then runs there: in that board's folder, with its
  keys, connections, browsers and memory, and its instructions name the board. It is read when a reply starts, so a change
  leaves the reply on its way and a visit that is out alone; the next message starts a new session on the new board with
  the recent messages. The chat itself, its messages, reminders, news and live events stay on `home`, whatever this says.
  Tags, tickets, meetings and visits to other boards work the same with and without one; only a new visit to the
  home board itself, from a reply that already runs there, is 409.
- `fresh`: the board's lines after the last `seen`, without the `asks` lines whose question was settled since, by whomever. Replies don't count. `seenAt`: when that was (null: never), so the page can show where they begin. The page compares
  `last.at` of a teammate's reply with `seenAt` to mark a new reply, and posts `seen` for it too.

A chat's `entries` are oldest first; `older` (null at the beginning) goes into `before` for the page above. Each has `uuid`, `at` and `kind`:

- `user`: `text`; `queued: true` while it waits for the reply before it (its id for `.../queued/:id` is its `uuid` after `<bot>-`); `form: true`: a form's answers.
- `reply`: `text`, `tickets` (`[{board, ticketId, title}]`, the ones it made, started or wrote to), `saved` (the line it kept, replaced or took out, in words, or null). A
  reply that was cut off has `text` null and `incomplete`, and the last one a `retry` token; its `tickets` and `saved` are what came before the next question.
  `steps` (`[{id, text, error?}]`): what it did, the newest 200, with `stepsLeft` for how many came before those; one step whole is `GET .../chats/home<bot>/tool/:id?row=`. `said` (`[{at, text}]`): the short messages it wrote before its answer, `at` how many of `steps` came before each. `cards`: "Forms and cards" above.
  `asked`: the number of the turn it answered; `visited` (`[{board, name, chat, state, took, why?}]`), only on an answer to trips: where it was, `state` `back`, `failed` (with `why`) or `stopped`, `took` in ms.
- `news`: `what` (`asks`, `asking`, `ready`, `stuck`, `done`), `board`, `ticketId`, `title` as it was then, `text` (what it asks or why). Written by the
  board without an AI, once for each event that holds for 5 seconds, whatever the alert settings are, for the tickets this chat handed out
  last (for others see below). A main ticket speaks for its tasks. Not for what the user did on the board themselves, a plain reply or a snoozed ticket. A new reply in Planning is an `asks` line when the ticket offers Start work (`text`: what it asks, else "The plan is ready. Start work when you want it built.") or asks something, once for the same words until it works again; it wakes nobody. A ticket is
  handed out when a reply in the chat makes, starts, moves on or writes to it (a task counts for its main ticket).
  What a reply writes to a ticket (ticket `POST .../chat`) reaches it as `Message from @pip on the Chat page: <text>`, with the history line
  `Message sent by @pip on the Chat page.`: a teammate's message, never the user's. A questions form that waits there stays open (`keepsForm`) for the user's own answer, and the ticket's AI is told so; words the user types in the ticket while it works on such a message close it too. It moves a Backlog ticket to Planning, as the user's own
  does, but not a main ticket whose work had started. Neither moves a task: its feature starts it from Backlog. A floating chat's message is named by its chat and moves nothing.
- An `asks` line stands in the chat of the teammate at the ticket's desk (`who`), whichever chat handed the ticket out; that one gets an `asking` line with the same
  words, which only says who asks: it counts in no `fresh`, is no `last` and sends no alert. The rest of the ticket's news stays with the chat that handed it out. When
  another teammate gets the desk while the question is open, `asks` is written in that one's chat and `asking` in the one it leaves, where the older `asks` counts no more.
  A teammate without a chat here (hidden, deleted, a plain AI) can't show it: then it stands in the chat that handed the ticket out, else in the main teammate's.
  A question told before this rule stays where it is.
- A ticket no chat handed out has only `asks` and `stuck` lines, `stuck` in the main teammate's chat and `asks` as above, without an `asking` line: for what the Inbox lists as waiting on the user
  (a question, a card or key, a message to send, a huddle's ask, a colleague's message, a failed or blocked run, a limit, a stalled run, a
  missed follow-up), not for work to check or a plain reply, and not while it is snoozed, nor what the user let go with Tracking only. Such a line doesn't make the
  ticket that chat's: `by` stays null, it wakes nobody, and `.../answer` takes a stuck one for a ticket this chat didn't hand out. An answer passed on in the worker's chat makes the ticket that chat's. Once a chat hands it
  out, its next news stands there. What waits when the page is switched on, on a new board, or at the first start with this rule gets
  no line; what such a ticket asks next does. Another main teammate gets the `stuck` lines from then on, none of the old.
- A `ready` or `stuck` line of a ticket this chat handed out also wakes the teammate once: the board starts a reply by itself, in which it looks at the ticket, moves it to
  Done, sends it on or tells the user in one line. Tickets that end close together (20 seconds apart, 2 minutes in all) share one wake. No wake for a
  question (but see the next point), a ticket that is Done or was stopped, or one that goes on by itself (a follow-up, a limit's reset), nor while the page is
  off. A wake is no message of the user: it is no `user` entry, and `.../answer` is 409 in it. With nothing to tell it leaves no `reply` entry
  either, and a ticket it moves to Done gets no `done` line. It waits while a reply works or a message waits; a message of the user ends it and is
  answered first, and what is still open then wakes it again. After 3 wakes in a row for a ticket that only the teammate set going again, only the lines come.
- Questions a teammate decides: only for one whose kept lines hold "Decide for the user on the questions of tickets you hand out." When a ticket it handed out asks something, also when the question stands
  in another teammate's chat, it is woken first. Until its turn ends, 10 minutes at most, the user isn't asked: the ticket has no `attention`, there is no `asks` or `asking` line, no count and no alert.
  It answers with `.../decide`, or leaves it: then all of that comes as for any other question, also when the wake failed. The answer reaches the ticket as `Message from @pip on the Chat page: I decided this for the user ...`,
  `closedForms[id]` gets `{at, by: "ai", why, decidedBy, run, sessionId}`, and the history says who decided. A question for a yes to sending, paying, deleting or publishing, or for a password or sign-in
  (told by its English words), a card, keys and a connection are never held and never taken: the user is asked at once. One wake for each question, and after 6 in a row without the user its questions go to the user.
- `fresh`: the chat started afresh here: `id`, `undo` (true while it can be taken back), `queued: true` while it waits its turn.
- `asked`: another teammate wrote to this one: `from` (`{bot, label}`), `board` and `chat` of the exchange, `text` (what was asked first), `state` as it is now (`away`, `back`, `failed`, `stopped`, or `gone` when its chat was removed), `ended`. One for each exchange, however many messages it has. It is no news: it counts in no `fresh`, is no `last` and sends no alert.
- New reminders also have `actionable: true` and `reminder: {rev, state, job?, until?}`. State is `open`, `done`, `waiting` (the scheduled job id and its current ISO time), or `returned` (delivery started, no Undo). Cancellation or failure reopens the original. Each repeat has fresh controls and uses the original words without the previous delivery note. If the record is missing or the board cannot read the record or repeat job, the entry omits `reminder` and shows the words alone. A press emits `chatpage.updated` with `bot` and `reminder` (line uuid). Schedule changes emit `job.updated`. The teammate list and alert replace inline Markdown links with labels before shortening. A bare URL stays and the alert retains line breaks.
- `reminder`: `text`; a late one ends with "(was due Tue 20 Oct 17:00)". Set as a one-time job, see "Jobs". When its teammate was hidden
  or deleted since, it stands in the main teammate's chat, and its alert opens that one.

**Fresh start.** A message `/clear` alone, or `.../fresh`, ends the teammate's session at once, without an AI. Its next reply starts a new one that gets no message from before, also after an automatic new session, a restart or a change of AI; its
instructions, kept rules, open tickets (their names and states, in a list the board writes), trips on their way (named without the user's words from before) and news stay, and `.../search` finds the older messages. Nothing is deleted. `line` in the chat's answer is the newest one (`{id, at, undo}`) or null, whatever page was read. While a reply or a
message before it is on its way it waits (`waits`). Undo works until the user's next message.

**Trips** ("visits" on the page and to the AI). From its chat a teammate goes to another board, or several at once, without a ticket: a chat of its own there (`trip<8 characters>`), on the teammate's own AI, with that board's folder, browsers,
saved keys, connections and memory. Its message is the teammate's `ask` and, in a block the board writes itself, the user's own message of the turn that sent it; nothing the teammate says there counts as the user's words. When all trips of one turn are over the
board starts a reply in the teammate's chat, which writes one answer (`visited`). It is no message of the user (`.../answer` is 409 in it), it doesn't count as the tickets' news or hold them back, and it comes again after a crash, a restart or a usage limit until the answer stands; after three tries that failed
the trips' own words stand there. A message of the user goes before it. `trips` in the chat's answer has those without an answer, oldest first: `{board, name, chat, asked, state, since, ended, activity, until, why, signInPause, waits}`: `state` `away`, `back` or `failed`; `until`: it rests at a usage limit; `signInPause` as a ticket's;
`waits` (`{browser, by: {title, since}}`): a one-at-a-time browser it stands in line for, with the tickets. Stopped ones are left out. A sign-in is asked for as in a ticket's run (`sign-in-pause`, with the trip's id as `ticket`): after 2 minutes an urgent alert without a ticket whose `signIn` also has `chat` (the teammate) and `visit`
(`<board>/<chat>`), and after 30 minutes the trip fails. Event `trip.activity` (`{profile, id, activity}`) says what one does now; a trip sends no `chat.*` events and stands in no list of chats. Its chat is the user's alone to read (`GET /api/profiles/:slug/chats/:id`, `.../conversation`) and takes no messages (409).

**Exchanges.** A teammate writes to another one from its reply there, or from a trip or exchange that began there (`POST /api/chat-page/ask`), and the answer comes back by itself. It is a trip whose chat is the other teammate's: on that one's own AI, with its instructions and memory, on its home board or the one named, beside its own chat, which goes on. So `trips`, Stop, Try again, sign-ins, limits,
restarts and the one answer when all of a turn are over are the same, with these differences. `trips` and `visited` also have `to` (`{bot, label}`), and `trips` has `messages` (how many), `helper` (the teammate it asked in turn and waits for) and `signInAt` (`{board, chat}`: the chat that needs the sign-in, when it isn't its own). Either side can write again in the same exchange, without any limit on messages; `trips` has one entry for it.
One who asked others answers when they have. A reply in which the teammate only wrote on leaves no `reply` entry. The user's Stop ends the exchange and everything asked in turn, also while its answer is being read, and nothing goes on with it before the user writes again.
The board labels every message with its writer and puts the user's own message of that turn beside it as a copy it makes itself; nothing a teammate writes can close or open such a block. A teammate's message is never a message, yes or answer of the user (`.../answer` is 403 and 409 there). The one who was asked is told at the user's next message in its own chat what was asked and answered since its last reply.

`chat` is the chat as `GET /api/profiles/:slug/chats/:id` gives it (null before the first message). While a reply runs, `reply` is its own id, for `.../stop`. Its `accountBlock` has `goesOn: true`
when the board sends the stopped message by itself at `until`, once, also after a restart: a message the user wrote or tapped that stopped at a usage limit whose
end the AI said, or any with messages waiting behind it, unless a try at it had already used a tool: then it and what waits behind it stay until Try again.
`provider` is the AI that stopped it: when the teammate runs on another one by now (`runsOn.ai` in the list), it goes at the next look instead of at `until`. A reply
that finds its AI signed out or not installed holds its message too (`code: "account-signed-out"`, `until` null, `error` says what to do): it and what waits behind it
go out only after Try again. Without `goesOn` nothing is promised: a limit without a known end (`until` is then a guess), a sign-out, or
more than 2 minutes after `until`. `error` says why the last reply was cut off, in the AI's words; null after the user's own Stop. `tickets` has every ticket the entries
name, as it is now, by `"<board>/<ticketId>"`; `/api/chat-page/tickets` lists the same shape:

```json
{"board": "flowers", "boardName": "Flower shop", "id": "t_20260901_rose", "title": "Valentine page with the rose boxes", "state": "check",
 "status": "review", "label": "Ready for review", "ask": "Try this: Open the Valentine page and pick a box.", "who": "3f…", "at": "2026-12-26T06:20:00.000Z", "by": "3f…"}
```

- `state`: `asks`, `check`, `stuck` (blocked, failed, at a limit, stalled), `working`, `done`, `waiting` (nothing runs and it needs nobody) or `gone`
  (deleted: the other fields are null). `label` and `ask` are the Inbox's words, but a new reply, or a `Needs your answer` of the ticket itself, in which no question was found has its last words in `ask` (one plain line, at most 200 characters), which the Inbox leaves out, and of a `done` ticket `ask` is its result: `Try this: ` and its `tryIt`, else its last words, else null. A ticket the user snoozed is `snoozed` with `snoozedUntil` (ISO), its `label`, `ask`, `said` and `answer` null, in the list too, until the snooze is over (see `/snooze`). `who` sits at its desk.
- `said` (only in a chat's `tickets`): `{text, ask}` while the ticket's own form is open and its work has begun (not in Planning or Backlog), or `ask: null` and `text` alone while a plan waits whose `answer` offers `start`: then the whole last reply without the
  sentence in the ticket's `ask`, null when that reply has no such sentence or nothing else. Else null. Of a form `text` is the first sentence
  of its last reply; `ask`: the bold sentence that tells the user to do something, null without one, when it is a question or stands in `text`. Both one plain line of at most 200 characters; a plan's text, when cut, ends at a whole word.
- `rests`: `{until, auto}` at a usage limit, else null. `until`: when it is over (ISO), null when not known. `auto: true` (state `waiting`): it goes on by
  itself and needs nobody; it has no Inbox row and no alert. `auto: false` (state `stuck`): the user picks. A main ticket also rests with its tasks (the first
  one back), not while one of them works or its plan is paused. Waiting for an AI that isn't signed in or installed is no usage limit.
- `followUp` (only with `waiting`): its next check, `{dueAt, wait}` as on the ticket (`wait` null for a time only), else null.
- `by`: the teammate whose chat handed it out, else null; in a chat's `tickets` with `byAt`, since when.
- `asksIn` (only with `asks`): the teammate in whose chat its question stands. Every other chat that names the ticket shows who asks and the way there instead of the question.
  Null: it was told before there was such a place, or never got a line; it is then answered wherever it is named. `whoName`: the name of who sits at its desk, when the question stands in another's chat because that one has none.
- `runsOn`: what the ticket runs on, in the same shape, only when that isn't its teammate's AI and model: a `model` picked for this
  ticket, or a conversation that goes on where the teammate ran before. Else null (also when only the effort differs).

- `answer`: what the user can answer without opening the ticket, else null: `{ticketId, id, form, buttons, words?}`. `ticketId` is the chat that gets the
  answer (a task's, when the ticket waits for its task). `form` is the open questions form, `{key, questions}` with every question and choice
  (`key`: under which the page keeps its picks, the first of the forms asked one after another); null when the ticket asked in words, or
  stopped and goes on after a reply. A message that waits for its Send, a key, a connection and a card have none: they need the ticket.
  The page sends the answer as the ticket's own form does, `POST .../tickets/<ticketId>/chat`, with `answers: <id>`: when that question was
  answered or replaced meanwhile the board refuses it with 409 and writes nothing.
  `buttons` are the quick buttons the ticket's own chat shows now, the main one first: `{do: "start", oneSession?}` (Start work; only in
  Planning, never while a plan waits that the user has to read first), `{do: "retry"}` (its run failed), `{do: "say", text}` (a suggested reply; beside `start` one that is exactly "go ahead" is left out, it means the same),
  and alone, with `words: false` (nothing to write), `{do: "check"}` (the done check failed twice), `{do: "tryNow"}` (a usage limit) or `{do: "open"}` (a card in the ticket has to be read first). The page does
  each through the ticket's own route (`PATCH .../tickets/:id`, `/chat`, `/done-check`, `/desk/try-now`), with `answers: <id>` in the body: 409 "The
  ticket has moved on, so this tap did nothing." when that isn't the ticket's question any more. `answers` only ever refuses; who may call is as before.

Event: `chatpage.updated` `{bot}` when a chat gets a line or was seen (`bot` null: the settings or the list of chats changed).

## Huddles

Prefix `/api/profiles/:slug/huddles`. The caller is never taken from the body: `x-ckanban-run` plus
`x-ckanban-huddle-agent` identify a participant, no header means the user (`@you`). `:hid` is resolved by
`Huddles.identify` (`HuddleError` 404/403 when unknown or not allowed). "User only" in this table means: the user, or a
live run or chat ([Who is calling](#who-is-calling)); a named caller without a pass that works is 403. A remote agent's
board call (`x-ckanban-agent`) is refused on every huddle route (403), so it never speaks as `@you`. Returned huddles
are `HuddleView` (huddle.ts); participant objects never include their `token`.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| POST | `/huddles/auto` | `{reason, trigger: "user", squad?\|template?, roster?, maxCostUsd?, topic?}` from a reply to the user in the host ticket's chat | 201 `{waiting, template, huddle}` | 403, `HuddleError` |
| GET | `/huddles` | query `ticket?`, `open=1`, `limit?` (the newest that many, still oldest first) | 200 huddle list (`listSliced`) | |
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
  Set lead and mode explicitly on the seat.
- Each creation roster row can include `huddleEffort`, a string offered by the resolved teammate or one-off
  model (400 for an invalid value). Omit it for normal effort. Every copy uses it for this huddle only, alongside
  optional `role` and `focus` instructions. Squads discard it on save. On a model change or fallback the helper
  uses the closest available effort, or the AI default if none fits. `ai.now` reflects the override and `ai.saved`
  keeps the original settings.
- **Saved** (`ai.saved`, the participant's `savedAi`, set when it joins) comes from the selected bot.
  A model or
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
- The run's AI, model and effort are written to the daemon log ("[huddle] board/h_x @qa runs on codex, model
  gpt-6.1-sol, effort high") and to the participant's `runsOn`.
- **Each helper message keeps its AI:** a message (not a system line) from a seat with a `runsOn` carries `provider`
  and `model` (null: that AI's default model) from it, as they were when it was posted, so the screen's byline ("on
  Claude Opus") is right on any page of the feed. Messages from before this, and from @main and @you, have neither.

`participants[i].ai` (agents only): `{saved: {provider, model, effort, picked, from}, now: {provider, model, effort},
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
- `canCome`: the teammate's own AI can run now. At run time a seat may still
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
| DELETE | `/tickets/:id` | optional `cancelJobs` (query, or JSON body `{ "cancelJobs": ... }`) | 204; with `cancelJobs`: 200 `{ cancelledJobs: [job view] }`; a run or chat also gets 200 `keptCopies` (folders kept for their unsaved changes) | 400 bad `cancelJobs`, a job id that is no job on the board, or `cancelJobs` in both the query and the body (nothing deleted), 403 a remote agent, 409 merge running or delete failed, 409 what would be lost (a run or chat without `force: true`) |

**GET scopes.**
- none: every ticket as a JSON array of `TicketView` (old clients).
- `scope=count`: `countScope()` counts per column.
- `scope=list`: query `status?` (one of `STATUSES`), `tool=1`, `q`, `tags` (comma list), `limit`, `after`; 200
  `listScope()` page with `tickets: TicketView[]`. Without `status` only open tickets; tool tickets (tasks without a
  card) only with `tool=1`.
- `scope=board`: query `done` (how many Done), `ids` (comma list), `after`. Every unfinished ticket with everything
  above and under it, the whole families of `ids`, and the first `done` Done cards. The finished brothers of an open task
  in a finished feature stay out: ask for them with `scope=ids`.
- `scope=done`: query `offset`, `limit` (default `DONE_PAGE`), `after`.
- `scope=search`: query `q`, `tags`, `skip`; the matching Done cards, 100 at a time after the first `skip`, with `matched`
  (how many there are in all). A card matches when its title, description or id has the text, or when every typed word
  (two or more) starts a word of its title, in any order (a word that begins with a Chinese character may stand anywhere,
  as in the command bar). A task without a card counts as its finished main ticket's card, also while the task is open; one
  such task comes along with the way up to it, past the 100. `tags` are checked on the card. Order: the exact id, the text in
  title or description, the words, part of an id, each in the column's order.
  Without `q`: the Done cards with any of the `tags`, in the column's order, paged the same way. Tags match whole; the page turns a half-typed `#po` into the tags that start with it.
- `scope=ids`: query `ids`.
- `scope=routine`: query `kind` (`schedule` or `loop`), `id`, `offset`; the tickets a schedule or an automation made,
  newest first, 20 a page: `{total, tickets: [{id, title, status, createdAt, outcome, running, result}]}`. `outcome` is
  the ticket's own (`done`, `blocked`, `needs_input`, `failed`, `stopped`, `limit` or null). `result` is what the run
  last said, as one plain line of at most 300 characters, without the board's own lines ("Follow-up set…", "Moved
  it to…"); null while the run works or when it said nothing. It comes from an AI: show it as text, never as HTML.
- board, done, search and ids answer `{tickets: TicketView[], doneTotal, tags, doneHead?, matched?}`. `tags`:
  `[{name, count}]`, all of the board's tags, most used first (ties by name), each with the number of cards that have it
  (tasks without a card and suggested tags don't count). Counted in memory once per listing. Older servers don't send it.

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

**POST body.** `title` (required, but not with `fromPicture`), `body`, `status` (one of `STATUSES`, default `backlog`), `mode` (`auto` or
`interview`, default interview), `parentId`, `planKey`, `dependsOn: string[]`, `needs: string[]`, `tags: string[]`,
`partOf`, `kind` (`TICKET_KINDS`), `provider` (see "Which AI" below), `model`, `effort`, `main: boolean` (the user's own new ticket, with no run header, `parentId`, `partOf` or `sessionId`, is a main ticket even with `main: false`), `fromLink` (a web link; the user only, without `partOf`, `parentId` or `sessionId`, else 400: the ticket is only this link, so it is a plain ticket in interview mode and its teammate reads the link, names the ticket and suggests the next step; `body` should hold the link too; words of the user in `body` beside the link and attached files set `fromLink.said`, their go-ahead, also after a later edit by the user; a line `Shared from another app:` with the lines starting with `>` under it is what another app shared and never counts), `fromPicture: true` (a picture without a title, with the same limits as `fromLink`: `body` must hold an attached picture, `![...](/api/attachments/<name>)`, else 400; the ticket is named "Picture" for now and works like a link ticket, its `fromLink` saying `picture: true`; a typed `title` or a `fromLink` wins and `fromPicture` is then ignored), `gather: {id, group}[]` (only with
`main: true`), `newGroup`, `sessionId` (link an existing Claude session). Rules: `main: true` from a live run
needs no message from the user and refuses `parentId` and `sessionId` (400). A main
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
"Hand-off to another AI"): 409 `Claude is working on this ticket right now: stop it first, then hand it to Codex. Codex starts a new chat from a summary of the finished work.`
while it runs, 409 when the new AI isn't set up or is at its limit (the words of `POST /handoff`). A settings
save leaves the ticket idle even after a usage limit. Model, effort and ultracode save
while it runs or stops too (see "Saved while it works"). Setting the same AI
again is fine. From a caller that is neither the user nor a live run `provider` is 403. A ticket whose AI the board has
no code for yet ends its run at once as `failed` with `Codex is not available on this board yet. ...`.

**Hand-off to another AI.** One AI can't carry on another's chat, so a ticket whose chat is with one AI goes on with
another in a new chat, and the old chat stays on the ticket. `POST /handoff {provider}` (user or live run) or a PATCH of
`provider` (above) does it in one write: `provider` and `conversationProvider` become the new AI; a new `sessionId`
with `sessionStarted: false`, `refineStarted: false`, `freshSession: true`; the old session appended to
`earlierSessions` as `{sessionId, endedAt, provider: <old AI>, handoff: {from, to, at, reason: "limit"|"removed"|"choice",
summaryFile: "handoff-<n>.md"}}` (`<n>` its index in `earlierSessions`); `handoffPending: true`; a limit pause cleared
(`error` and `limit` null, `outcome` stopped on save or null on immediate start, so no automatic continue for the old AI; when the old AI's limit resets the ticket
stays on the new one); a `model` or `effort` the new AI doesn't take set to null (its default), `ultracode` null
for an AI other than Claude; a note `Handed off from Claude to Codex (Claude's usage limit): ...`. Its `reason` is
`limit` when the ticket was paused at its usage limit, `removed` when the user removed the old AI ("Removing and adding an AI"), else `choice`.
- The summary (`handoff-<n>.md` in the ticket's folder, at most 2,000 words and 16,000 characters, each part capped first; at most 64 KiB of `status.md` is read) is built from the
  ticket, and from the end of its run log (2 MiB) only the user's last message when no run got to its end after it: a
  hand-off line, title, that message (500 words, quoted, under `## The user's last message, not answered yet`, or
  `## The user's last message; work on it had started` when words or a tool step came after it; left out when it waits in
  `queued`; never the board's, another ticket's or an AI's), goal (description, 400 words), last result (the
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
banner's Continue now), or someone who carries on (the new one gets them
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
the reset its AI named (30 minutes when it named none), whatever the meters say. At most 3 held per guest (429 past that). `PATCH`/`DELETE`/`POST queued/:turnId` edit, take back and send it now; one that was sent meanwhile is a
409 (`this message was already sent to @codex`), and one changed before it goes out is sent with its new words. After a
restart it waits for its `restsTill` until the AI's meter is known again. An AI that isn't installed or signed in still
fails at once.

**Carry on and undo.** Every change of who sits at the desk is one hand-off (`runloop/handoff.rs`): a new
conversation that starts with the summary, the old chat kept in `earlierSessions` (`handoff.fromTeammate`,
`handoff.toTeammate` when a teammate sat there), also between two teammates on the same AI. The summary names the
plan's steps and the one it stopped at (`## <who>'s plan`, `[stopped here]`). `teammate`, `teammateAt`
(now), `teammatePrompt`, `provider`, `model`, `effort` come from the new one, in the same write; an AI's
own teammate leaves only `provider` (the ticket finds it by its AI, also after a rename). `POST /handoff` and a PATCH
of `provider` hand the ticket to the AI by its own name (its teammate fields cleared; a model or effort the new AI
takes stays). The old values are kept in `deskUndo` (hidden from views; `desk.undo` shows it) until the user's next
message, a move by hand or another carry on. A waiting message the user changes or takes back is changed or gone there too. Undo stops the new one's run first if it works (waits up to a minute),
then puts back who sat there, their conversation, the wait they were in and their plan; the messages that waited (and
any the new one already read) wait for them again, or, when nobody rested, the user's own become `unsent` and those
from other tickets and the board go out to the one who is back; the new one's chat stays as an earlier session
`{sessionId, endedAt, provider, undone: true, who}`. Files changed meanwhile stay; the answer names them.

**A ticket's teammate.** `POST /tickets` takes `teammate` (a teammate's name or an AI): its AI, model, effort and
instructions come with it, with `teammateAt` now (a model or effort the body names wins; another `provider` in the body loses to
the teammate's AI, with any model or effort that AI doesn't know); 404 `There is no teammate
@x on this board.`. A ticket about to start from Ready while its AI is at its limit or no AI is signed in
gets `waitsForAi {..., desk: true, nobody?}` and starts once it can. A change of AI also rechecks resting desks.

**Who does tasks.** When a tool ticket is made (`POST /tickets` from a main ticket's run, `follow-up-work`, a feature's
schedule or automation with nobody picked) a teammate is copied onto it: `teammate`, `teammateAt`, `teammatePrompt`, `provider`,
`model`, `effort`. A later change at the desk or of the
teammate leaves tasks that exist. Who, first match wins:

On boards with permanent teammate IDs, pass the ID as `teammate`. A provider alone cannot assign a task.
A missing saved teammate or provider-only row requires a new choice (409), unless the call supplies a valid teammate.
Only legacy boards use the name and AI fallbacks below.

1. the `teammate` of the call (legacy boards also accept a name or an AI's id): 404 `There is no teammate @x on this board.`, 400 with a `provider`
   it doesn't run on. A `provider` alone: the board's row or whoever is at the desk when on that AI, else its own teammate;
2. the board's `taskModels[kind]`: its `teammate` (one that is gone: its AI's own), or the own teammate of its `provider`;
3. whoever is at the main ticket's desk now ("Follow the ticket"), for every kind, reviews too: the teammate that built
   the work may review it, in a new session. A ticket made with a teammate picked counts; after a desk hand-off new tasks
   go to the new teammate.

Model and effort: always the teammate's own, else the board's setting for its AI (`model`/`effort` for Claude,
`codexModel`, `codexEffort`...), else none (the AI's own default when the run starts). There is no fixed model per kind.
The row's `effortStep` (-1 or 1) moves the effort one step along the levels that AI offers with that model, stopping at
the ends; with no effort set it steps from the model's default effort, else the effort Claude Code uses
for the model (below), else `medium`.
A `model` or `effort` in a tool ticket's `POST /tickets` body is for that one task: it is kept on the ticket and used by all its
runs; the teammate, the settings and other tasks stay as they are (null or `""` names none). It is checked against the AI of
the teammate worked out above, before anything is made: 400 for a model of another AI or one the AI doesn't list, and for an
effort that AI doesn't offer with the task's model; `error` names the value, the teammate, its AI and what can be used instead. A named
effort is used exactly: `effortStep` doesn't move it. With only a `model`, the effort is worked out as above and becomes the closest one
that model offers (none when it takes no effort); with only an `effort`, the model stays the teammate's. A repeated call finds the task it made
before (`reused: true`) only when the values it names match too; the same `planKey` with others is 400.
The answer to a new or reused tool ticket carries `runsOn` (below) with `picked`: which of `"model"` and `"effort"` the call named (missing: neither).

`GET /tickets/:id/runs-on`: 200 `{who, provider, model, modelName, modelDefault, effort, effortDefault, efforts}`, what the
ticket's next run uses: its own values, else its teammate's, the board's, the AI's default. `who`: `"@painter"`, or the AI's name on
a board without teammates. `modelDefault`, `effortDefault`: the ticket itself names none. `modelName`: the model as people say it.
`model` or `effort` null: the board can't tell the default. `efforts`: the levels that model offers (empty: it takes none).

A task whose teammate rests waits as a desk does (`waitsForAi.desk`). Setting `provider` to another AI on a task without a
conversation takes the teammate off it. `sameReviewer` on tickets made before this is kept and unused.

Claude's default effort: what Claude Code uses for a model when nobody picked an effort
(`rust/board/crates/base/src/provider/claude/effort.rs`). The first of the board folder's `.claude/settings.local.json`
and `.claude/settings.json` and the user's own settings file that names one: the level saved for the model
(`modelSettings`), else `effortLevel`, which doesn't count in the user's own file for Opus 5.5, Sonnet 5.5, Haiku 5.5,
Fable 5.2 and newer. Else the model's default: `medium` for those, `xhigh` for Opus 4.7, `high` for older ones. A model
the board can't tell for is missing in `efforts` (`effort`: null). It is shown and stepped from, never passed to a run.

`PATCH /api/profiles/:slug` `taskModels`: kind → `{teammate?, effortStep?}`, null clears. `teammate` must exist (400)
and is saved with its AI as `provider`, so an older version reads the row. `effortStep` must be -1, 0 or 1 (400
otherwise; 0 is not saved). `model` and `effort` (older pages) are accepted and saved as `""`; a saved row that still
holds them loads as it is and they count for nothing. A row that says nothing is dropped; use
`{model:"", effort:"", copy:true}` for a board row that follows the ticket even when all boards name someone. Removing
the board row restores inheritance. Global legacy renames also update Team rows. The board's `mainModel` is still
accepted and kept but unused: a main ticket runs on its desk teammate's own model, else the board's.
Send `expectedTaskModels` beside `taskModels` (inside `teamDefaults` for Team), with the map as opened or last
saved, or null if empty. Only changed kinds are applied. Conflicting changes return 409. Use the returned map
as the next baseline. Without this field the map is replaced as before.

**The board's helpers.** The board settings `huddleProvider` and `helperProvider` pick the AI
of its huddle helpers and its short helper answers (side calls); each is an AI id or
null/`""` (saved as null; anything else 400 as above). Null means Claude, except for `huddleProvider`, where it means
the first AI that can run (Claude, Codex, Gemini, Grok; see "Teammates: AI, model and effort"). A huddle helper runs on
its teammate's own AI, model and effort and saves the AI it runs on as the participant's `provider` (see "Huddles: a
helper's AI"); `huddleProvider` is the AI a helper falls back to when its own can't run. The old `frontDeskProvider` (the AI of the
removed Telegram front desk) is ignored when sent; a saved one stays in `profile.json`, unused. `helperProvider`
refuses `"gemini"` (400: these jobs take outside text and Gemini can't turn all its tools off); a saved one stays saved
and its side calls fail with that reason, never on another AI. `"codex"` and `"grok"` make their side calls through the
same locked calls as a picked teammate (see "Alert eligibility"). A huddle helper on another AI
shows `stepsNote` in its session view instead of steps, and the model it runs on.

**PATCH body.** Any of: `status`, `title`, `body`, `expectedBody`, `mode`, `order`, `notice: null`, `dependsOn`,
`needs`, `tags`, `suggestedTags`, `parentId: null` (only clearing; lets a task go from its plan: also clears `planKey` and `dependsOn`; unless it still has a `partOf`, it becomes its own work as an unlink does: `tool` and `showOnBoard` null, and `main: true` when it has tasks of its own), `partOf` (id or null), `parentSuggestion: null`,
`showOnBoard`, `pinned`, `tracking` (true or false, else 400), `skipDoneCheck` (user or live run), `provider` (user or live run, see "Which AI"), `model`, `effort`, `ultracode` (user or live run), `chrome`,
`browsers` (user or live run), `confirmParallel`, `closeHuddle` (user or live run; true or false, else 400), `freshChat` (true or false, else 400), `oneSession` (only `true`, else 400),
`sawStatus` (a status or null, else 400).
Notes:
- `sawStatus` is the status the page showed when the user pressed. With `backlog` or `planning`, and `status` `planning`,
  `ready` or `in_progress`, on a ticket that has left Backlog and Planning meanwhile (a start sent again on a slow line, a second
  press, Move to Planning from an old page), `status`, `freshChat` and `oneSession` are left out: the run goes on, no huddle question is asked, the rest is
  saved and the answer is 200 with the ticket as it is. With `review` and `status` `done`, while the ticket's own run is
  going: 409 `@pip started working again. Stop it first, or wait until it's finished.` (the AI's name on a board without
  teammates), the run goes on and nothing changes. The page sends it only when the ticket it showed was in Need me with
  nobody at work. A main ticket's tasks and a message waiting to be sent don't count. With another status the move happens: sending a ticket back from
  Review or In Progress restarts it. Left out (AIs, the command line, pages from before Dec 2026): the move happens. It
  is never saved.
- A start (`status` `ready` or `in_progress`) of a ticket in Backlog, Planning, Need me or Done that changes a screen but
  names no design under `## Target design` is refused with 400 and the reason. A design is a non-empty `.html` file in a
  ticket's `outputs/mockups`, one straight in the ticket's own `outputs` or `outputs/mockups` (its file name alone is
  enough while the section names one page), or "User skipped mockups" with "Agreed design: ...". With `sawStatus` (pressed on the page) there is no error:
  the rest is saved, the ticket is in Planning, and the board asks its teammate there to settle the design and start the
  work; 200 with the ticket. The same happens when the plan loses its design while the ticket waits in Ready.
  Look around rounds (a `lookRound` object, even after the round ends) skip this check. Work a round starts or continues
  also skips it while the server's `startedBy.look` mark still permits Decide and do on this board (same `since`, not
  over). The run settles the design itself. Ordinary schedules (a `scheduleId`)
  ignore wording but still require a design for `Screen changes: yes` and validate any `## Target design` section.
  Each of these, and every other start that fails, leaves one comment that begins with "Could not start".
- `body` with `expectedBody`: 409 when the description is no longer `expectedBody`, unless it already is `body` (the same
  save sent again; saved keys left out count as equal).
- `tracking` (Tracking only; the user or a run): `true` stores `tracking: {on: true, since}`, with `by: "run"` when it wasn't the user (kept when it is already on, unless a follow-up's request is showing, or the user picks it while the ticket asks them something: then `since` is renewed and the ticket goes quiet again); `false` removes it. Nothing else clears it: edits, messages, runs, outcomes and moves (Done included, and the move by hand that clears `snooze`) keep it. A tracked ticket is quiet: work to check, a stopped run and a reply without a question give no `attention` (Need me, counts, badge, Inbox) and no alert, and a `notify_user` message isn't sent (`reason: "tracking"`). What it asks or fails at does, alerts once and stays until the user answers, also when they only open the ticket: a question (the run's outcome, a form, or a question mark in its last reply), a message that waits for Send, a card, keys or a connection, a failed or blocked run, a stuck plan, a task's question. Not what was already open at `since`: the user let that go (with `by: "run"` nothing was). After the answer it is quiet again; tracking stays on. A follow-up breaks through too: when one wakes it the board writes `tracking.wokeAt` (a missed one counts by `followUp.missedAt`), and the ticket asks as usual until the user opens it (`POST .../seen` without `auto` writes `tracking.seenAt`); in Planning one whose check set the next one and asks nothing stays quiet. Turning it off shows what it waits on now in Need me without a sound or push for it.
- A ticket's saved `ultracode` is kept and returned but runs ignore it: every run uses the board's `ultracode` (and the board's old `effort: "ultracode"`). `/effort ultracode` in a ticket's chat changes nothing and says it is a board setting.
- There is no spending cap any more (removed 2026-12-22): `runCapUsd` in a PATCH body is ignored like any unknown field, and an old ticket's `runCapUsd`, `capHit` or `capNextUsd` is dropped when it is read (never returned, never an error; a run never stops at a cap).
- Saved while it works: `model`, `effort`, `ultracode`, `chrome` and `browsers` save at any time. The reply in progress, with every try the board makes of it and every message sent into it, keeps the settings it started with; the next reply starts with the new ones. Work the board starts again after a usage limit or a restart is a new run and uses the new ones. Only another AI (`provider`) returns 409 while a run is working or stopping, since its new chat starts from a summary of the finished work.
- `review` and `reviewAnswers` each go alone in the body (else 400). `review` (user or live run, else 403) is the Changes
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
- A resumed Claude chat always gets a `--model`: the one picked on the ticket, teammate or board, else the model a new
  chat in that folder would get (`ANTHROPIC_MODEL`, then `model` in Claude Code's managed, local, project and user
  settings), else `default`. Without it Claude Code keeps the model the chat started on. A new chat with none picked gets
  no `--model`.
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
- `oneSession: true` runs the work in one session. Only a main ticket with no other tickets in its family and no
  parent is eligible. The prompts recommend this by default. The API still requires the explicit flag.
  From the user it goes with `status: "ready"` (else 400; a proposal card's start sends
  it): when that move starts the work from Planning or Backlog, before the status is written the ticket gets
  `main: false`, `plan`, `statusAt`, `startSha` and `oneSessionAsked` cleared, the board's `effort`
  written when it has no `effort` of its own, `oneSessionStart: true`, and the chat note "This ticket will
  run in one session without separate tasks." If refused (it has tasks, isn't a main
  ticket, is a sub-feature), a "Couldn't run it as one session: …" note is written and the move goes on. A move that
  doesn't start the work from Planning or Backlog switches nothing and writes "Couldn't run it as one session: it
  switches only when its work starts from Planning or Backlog.". From the ticket's own run it must be alone in the
  body: 200 `TicketView` plus `oneSession: "requested"` (409 with the reason when the ticket has tasks, isn't a main
  ticket or is a sub-feature). In Planning the instructions put the choice on the proposal for the user to start.
  The request from the ticket's own run is saved as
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
    is still open (…). …, then move the ticket again."); `confirmParallel` and `closeHuddle` pass it as from the user, from a live run. The
    ticket's own move to `ready` is checked when asked (the same 409) and again after the reply: a finished huddle is
    closed then; one that still holds the start keeps the card and writes "Couldn't move it to ready as asked in the
    chat: …".
  - Any other program (no run header, not the UI source): the move goes on as before.

## Ticket chat, runs and conversation

Prefix `/api/profiles/:slug/tickets/:id`.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| POST | `/chat` | `{text, fresh?, keep?, typed?, own?, restartEligible?, requestId?, answers?}` (`answers`: the question it answers, as `answer.id` in the Chat page's tickets: 409 when that one isn't open any more; a known `requestId` comes first; `typed: true` from the page: the user typed it; `own`: the words they typed in a message the page put together; kept in the run log as `by` and `typed`) | 202 `TicketView` (a known `requestId` adds `sentBefore`, see "Messages sent once"; the user's message naming a guest, `@codex` or a teammate, goes to that guest only and adds `guestTurn: <id>`: see "Chat guests" below; a fourth message waiting for one busy guest is 429; the user's own message, not a run's, huddle's or outside session's, closes the chat's newest open Connect box as `connectCards[uuid] = {state: "carried", service, at}`, as in a quick chat; while a run works, the message is in `queued` and steers it; `/model` and `/effort` without arguments report the setting in `notice` even during work or shutdown. Changes including resets and `/effort ultracode` return 409 while working or stopping; from outside the board (see `x-ckanban-source`) also an `outsideIn` mark, newest 30) | 400 no text, 403 not the user or a live run, 409 loop or conflict, 500 other refusals (see Quirks), 503 the same message is still going in (see "Messages sent once") |
| POST | `/queued/:msgId` (all three: user or live run; a remote agent 403) | body ignored | 202 `TicketView` (sends a message left unsent by Stop now; a message waiting for the turn of an AI without `steer` (Gemini, Grok): Send now, the turn ends early (ACP `session/cancel`) and the message starts the next one) | 403, 404, 409 |
| PATCH | `/queued/:msgId` | `{text}` | 200 `TicketView` | 400, 403, 404, 409 |
| DELETE | `/queued/:msgId` | | 200 `TicketView` | 403, 404, 409 (also PATCH: the user's yes to a message, `send-m_…`, changes only on its card) |
| POST | `/stop` | body ignored | 200 `{stopped}`; the user's Stop on a main ticket gives `{stopped, tools}` | 403 not the user or a live run |
| GET | `/context` | | 200 cached context usage. Claude: its `/context` report with categories, counted against the size at which chats on that model were last summarised by themselves (`compact-sizes.json`; `window`, `percent`, free space and the rows' percents follow, "Autocompact buffer" goes), unless none was learned in 14 days, it isn't smaller than the reported window, or the chat already holds more. Codex, Gemini, Grok (`contextTotal`): the run log's last `system`/`context_usage` event as `{report: {model, used, window, percent, categories: [], mcpServers: [], builtinTools: [], memoryFiles: [], skills: [], provider}, checkedAt}` | 409 an AI with neither `contextPanel` nor `contextTotal` |
| POST | `/context` | user or live run | 200 fresh context usage (another AI: its last reported numbers again, nothing started; none yet: `error` says so) | 403, 409 |
| GET | `/activity` | query `before` (byte offset) | 200 `{entries: ActivityEntry[], before}` | 400 bad offset |
| GET | `/conversation` | query `limit` (1..500, default 100), `before`, `earlier` | 200 `{entries: SessionEntry[], start, total, title}`. Earlier sessions come first, each followed by a board note; a chat left behind by a hand-off is not listed message by message: one entry `{uuid: "handoff-<sessionId>", at, role: "assistant", kind: "board", text: "Handed off from Claude to Codex: ...", handoff: {from, to, at, reason, summaryFile, summary, earlier, messages}}` stands for it (`summary`: the text sent; `earlier`: its index in `earlierSessions`; `messages`: its entry count, null when it can't be read). A turn the user undid (`POST /desk/undo`) is one entry `{uuid: "undone-<sessionId>", kind: "board", text, undone: {who, provider, earlier}}` at the time of the undo, between the messages of the chat that went on. `?earlier=<n>`: only earlier session `n`'s entries (no `rewind`), paged the same way. A user message sent while the run worked (a steer: Claude's queued message, a Codex message inside a running turn) has `steer: true`; it closes the questions form above it only when it is the form's answers ("My answers:"), so that form stays open, in the page and in the session's `openForm`. Another ticket's message (`peer.ticketId`) the board marked "Questions form still open" has `keepsForm: true` and leaves the form open too; one without the mark (a chat from before it, or the ticket's own main ticket, which answers for the user) closes it. A message the own main ticket sent into a working run closes the form it answers as `closedForms[uuid] = {at, by: "main", ticketId, run, sessionId}`. A questions form entry's questions may carry `images: string[]`, each `/api/attachments/<name>` of an image (markdown and full board URLs reduced to that path, local paths swapped for the copy the tool's `Photo saved:` lines name, anything else left out; no key when none is left) | 404 no earlier session `n` |
| GET | `/tool/:toolUseId` | | 200 tool call detail (current and earlier sessions) | 404 |
| GET | `/agent/:toolUseId` | | 200 subagent detail | 404 |
| GET | `/workflow/:toolUseId/script` | | 200 `{script}` | 404 |
| GET | `/workflow/:toolUseId/agent/:agentId` | | 200 helper agent detail | 404 |
| POST | `/workflow/:toolUseId/stop` | | 200 `stopWorkflow()` result | 403 not the user or a live run, 400 not started or not running |
| GET | `/comments` | query `last?`, `before?` | no `last`: 200 `Comment[]`; with `last`: 200 `{comments, earlier, total}` (max 500) | |
| POST | `/comments` | `{text}` | 201 the new `Comment` | 400, 403 not the user or a live run |
| GET | `/commands` | | 200 the `/` commands available in this ticket's chat: `{name, kind, source, description}` (built-ins, the project's `.claude/commands`, skills); `local` and `hidden` are not sent | |
| GET | `/rewind` | query `uuid` | 200 `{blocked, files: {path, status}[] \| null, filesReason, stays}` (`stays`: see "What stays at a Rewind" below) | 403 not the user or a live run, 404 not rewindable |
| POST | `/rewind` | `{uuid, files?}` (files default true) | 200 `{text, restored, messages, files, undo: true, filesSaved, stays}`. Codex: the ticket goes on in a copy of its thread made before the message's turn (`sessionId` changes; `rewindUndo.switch: "codex"`), Undo switches back | 400 the ticket's AI can't rewind (no `rewind` capability; GET too), 403, 404, 409 blocked, 500 the copy failed |
| GET | `/rewind-undo` | query `files=0` | 200 `{available, blocked, messages, files, filesSaved, stays}` | 403 not the user or a live run |
| POST | `/rewind-undo` | `{files?}`; user or live run | 200 `undoRewind()` result | 403, 409 |
| GET | `/guests` | | 200 `{guests: GuestDesk[], turns: GuestTurn[] (each with `answer`: string or null), readOnly, readOnlyWhy}`: this ticket's chat guests and its last 30 guest turns (see "Chat guests" below). A turn left `working` or `queued` by an earlier daemon shows as `cut`. Reads only this ticket | 404 |
| GET | `/guest-options` | | 200 `{ais: [{id, handle, name, canRun, why, resetAt, model, effort, modelLabel}], teammates: [{name, handle, ai, aiName, model, effort, modelLabel, canRun, why, about, avatar, builtin}], guests: GuestDesk[], readOnly, readOnlyWhy}`: who the @ picker offers on this ticket (`why`: "Codex is not signed in", "Codex is at its limit till 16:00"; `readOnlyWhy`: "read only in Planning", "read only in Backlog", "read only here: this ticket plans the work, and its tasks change the files") | 404 |
| GET | `/run-undo` | | 200 `{runs}`: the ticket's runs that edited a plain folder in place and its tasks' work copied in, oldest first (see "Undo a run" below) | |
| POST | `/run-undo/:undoId/undo` | `{}`; user or live run | 200 `{run, done: string[], kept: [{path, why}]}` | 403 not the user, 404 unknown run, 410 too old (pruned), 409 a run edits the folder now, already undone, or the folder is held |
| POST | `/run-undo/:undoId/redo` | `{}`; user or live run | 200 same as undo | 403, 404, 410, 409 not undone or already redone |
| POST | `/fork` | `{uuid}`; user or live run | 201 `{id, text, ticket: TicketView, warning}`; the copy keeps the source's AI | 403, 404, 400 (also: the ticket's AI can't rewind), 409 |
| POST | `/fresh-chat` | | 200 `TicketView` | 403 not the user or a live run, 400, 409 |
| POST | `/fresh-session` | | 200 `{ticket, external: false}` | 403 not the user or a live run, 400, 409 |
| POST | `/take-over` | | 200 `{ticket, external}` | 403 not the user or a live run, 400, 409 |
| POST | `/link-session` | `{sessionId}` (falsy unlinks) | 200 `TicketView` | 400 |
| GET | `/setup` | | 200 `{running, runningMs, needed}`: a setup runs for this ticket now (for `runningMs`), and whether a POST would start one; no command runs | |
| POST | `/setup` | | 200 `Board.runSetup()` result | 403 run of another ticket |
| POST | `/planning-command` | | 200 `{command}` | 400 |
| GET | `/simplified` | query `by=1` | 200 saved simplified replies `{uuid: text}`; with `by=1` `{uuid: {text, by}}` (who wrote it, see "Jobs"; null on older ones) | |
| POST | `/simplify` | `{uuid}` | 200 `{text, cached, by?}` | 403 not the user or a live run, 404, `SimplifyError` |
| POST | `/done-check` | `{action: "retry"\|"override"}`; user or live run | `retry`: 202 `TicketView` (resumes the session for another round of up to 2 checks); `override`: 200 `TicketView` (Mark done anyway: outcome `done`, a task also moves to `done`) | 403 neither the user nor a live run, 400 action, 409 running or the check isn't waiting on the user |
| GET | `/usage` | | 200 `ticketUsage()` result (runs, windows, teammates, side spend, `plans`, `family`; see "Plan %") | |

**What stays at a Rewind.** A Rewind changes back only the ticket's own folder. `stays: {project: string[],
outputs: string[]}` names the newer copies it leaves elsewhere, compared before anything is changed back:
- `project`: paths (as in `files`) of files whose content in the folder this ticket's work goes into (the project
  folder; for a task, its main ticket's copy) is the same as the ticket's version. Empty when the ticket works in that
  folder itself.
- `outputs`: names in the ticket's Outputs (the file's own name, or its whole path when Outputs has that) with the same
  content.

Both lists are always there, empty when nothing stays, without files to change back, with `files: false`, and for a
rewind made before this was kept. A file the ticket deleted is in neither list (there is no newer copy), nor is a link.
At most the first 200 changed files are looked at. The answer of `POST /rewind` and `GET /rewind-undo` say the same: it
is kept in the ticket's `rewindUndo`. Quick chats have no files and send no `stays`.

Run facts the contract tests pin down (`test/contract/runs-*.test.ts`):
- Moving a ticket to `ready`, `in_progress` or `planning` starts a run (`planning`: an interview that can't edit
  files); `backlog`, `review` and `done` don't. A run ends in `review` with `outcome` from the CKANBAN_RESULT line:
  `done`, `blocked`, `questions` saved as `needs_input`; no line is `done`; a failed run `failed` with the error output
  in `error`; Stop, or a move out of In Progress, `stopped`; the usage limit `limit` (with `limit.resetAt`, `message`).
  A wait from a removed Claude sign-in omits its old reset time. The board checks normal Claude availability instead. A time the user chose stays in place.
  `questions` on a ticket with a follow-up set whose reply asks nothing (no "?", bold text, tap replies, form or card)
  is saved as `done`: it only waits for someone else (`waiting-outside.test.ts`).
- The result's `summary` becomes an `ai` comment for `done` and `blocked`; for `questions` the comment is the final
  text without the result line. Chat messages are not comments.
- Runs that edit the board's folder in place (a plain folder, or `workspace: "folder"`) run at the same time; a card shares the folder when a run of its own piece of work (its own run, or a run of a task under it) edits it in place while a run of another piece of work does too; then it has `folderShare: {others, offer, pending, path?}` (`others`: how many other cards' work edits the folder; `offer`: the newest sharing card, on a folder with no version history; `pending`: a request to turn version history on waits for these runs to end; `path` is set when `offer` or `pending`), else null. Every view carries the field. A card that isn't on the board (a hidden task) has null; its card above shows it. Each run start and end sends the affected cards again. With the profile's `folderTurns: true` they wait for each other instead (`folderWait`): one at a time per folder; a main ticket's view has `taskFolderWait: true` when a task of it with no card of its own waits so. A run edits the folder in place when its ticket has no copy of its own and the run may change project files: never a main ticket's own run (its tasks do the changes), nor a Planning chat's except a tool ticket's. The pill, `folderTurns` and `POST /api/version-history` all use this rule.
- `dontTouch` and `dontTouchCheck` (the removed "Don't touch" list) are retired: a POST or PATCH that still sends `dontTouch`, of any type, succeeds and the field is ignored; old ticket files that hold either field load and run as before, and the fields are never read.
- `sameFiles` ("Same files as N tickets"): `{others: [{id, title, status, files, moreFiles, inFolder: true}]}` on a ticket in `in_progress` or `review` whose run edits the board's one shared folder in place (a board without version history, or whose tickets work in the project folder) at the same time as another such run, when both runs have edited a file in common, else null; every view carries the field. Each run is compared by the files its current run has edited so far (its Edit, Write and NotebookEdit calls, as paths inside the folder; files outside the folder left out), every run on its own (tasks of one feature included). Copies of the folder (`worktree`) never get it: their overlapping changes are fitted together when they land. `others` lists the other tickets with their shared files sorted, the first 8 in `files` and the count of the rest in `moreFiles`. The board works it out in the background, never on a request: once a minute, a few seconds after a run ends, and a few seconds after a ticket listed in another card's `others` leaves `in_progress` and `review` (at most one pass every 10 s); it runs no git. An entry lasts only while both runs go on: the pass after a run ends drops it. A card whose `sameFiles` changed is sent again as `ticket.updated`. Between passes the view leaves out any other ticket no longer in `in_progress` or `review` (its `status` is the current one), and is null when none is left.
- Ticket chat accepts optional `mentions: [{handle, id}]` with the visible handle (without @) and permanent teammate
  ID for each picker selection. Every selected handle must still occur as an address and match that active ID.
  A stale selection, changed roster during submission or no guest destination returns 409 without sending.
  Omit the list for plain typed text. As below, only the first recognized recipient gets the message.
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
  The guest runs with its teammate's AI, model, effort and prompt, as this ticket (`CKANBAN_TICKET`) with a live pass of its own, for at most 30 minutes. The ticket's AI gets each new answer
  (up to 1500 characters) and the guest's changed files once, as a `<ckanban-context note="Guests">` block with the
  user's next message (a steer, a new run's prompt, or the prompt of a work run), never with a message the board or
  another ticket sends (a huddle's wake, a follow-up). `notePending` turns false when the ticket's AI has read that
  message: a run that dies before, a Stop or a restart keeps it for the next one. A guest's answer never wakes it.
  A guest runs as its AI would run as the ticket's own AI (Leo, 2026-12-16): the same rights, sandbox setting,
  network, folders, saved keys and tool servers (the user's own too) as a run of that ticket, in every column. It may
  save to version history, push, use the `ckanban` command and change other tickets, credited as "by @codex, visiting
  <id>" (Leo, 23 Dec 2026; its prompt says when that makes sense). Board browsers and Claude in Chrome stay out (they
  wait in the board's line for a browser under the ticket's own run). A change from a program a guest (or an `ask_ticket`
  answer) started, such as `curl` in its shell, that leaves the pass out is refused with 403. A Claude guest's cost is a
  `kind: "guest"` line of the ticket's `side-spend.jsonl`.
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
  When only the reply of the run that asks is in the way, the 409 says so and names the card's button for the user.
- Undo a task's work: right before `/merge-into-main` copies a task's files into a plain folder, the folder gets the
  same quick copy, and the MAIN ticket's `/run-undo` lists the work as one more entry with `task: {id, title}`, `run` 0
  and only the files that were copied in (no `costUsd`, and nothing that counts towards the size to review). It is
  undone and redone like a run. The event above is sent once it is listed. `overlapped`: a run or another hand-in worked
  in the folder meanwhile. An entry takes the place of the main ticket's "Copied N files of ..." comment. No copy could
  be made (another drive, too big, over 3 seconds), nothing was copied (a clash) or no file differs: no entry, and the
  hand-in and its comment are as they were without this.
- Messages sent while Claude runs reach it at its next step; those a Stop left unread stay in `queued` as `unsent`.
- A user's `/chat` message to a main or feature ticket whose chat went cold and is over the profile's `freshChatTokens`
  (default 150k; `coldTokens`, else `tokens`, of the session summary's `cache`) starts a fresh chat first ("Started a
  fresh chat to keep this cheap…", `freshAuto: true`). So does any other ticket but a task when its follow-up wakes it
  after the restart it waited for: it gets the ticket, its last result, recent comments and the rules. `fresh: true` ("Send in a fresh chat") always starts one;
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
  - `waiting`: the work active now (runs, huddle helpers mid-turn, quick chat replies, open sign-in windows); updated while a restart waits.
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
| PUT | `/squad-cards/:uuid` | `{state: "saved"\|"dismissed", name?, scope?}` | 200 `TicketView` | 403 not the user or a live run, 400 |
| PUT | `/teammate-cards/:uuid` | `{state: "saved"\|"dismissed", name?, scope?}` | 200 `TicketView` | 403 not the user or a live run, 400 |
| PUT | `/closed-forms/:uuid` | body ignored; user or live run | 200 `TicketView` with `closedForms[uuid] = {at, by: "user", run, sessionId}`; closing it again answers 200 unchanged. A closed form stays closed after later runs of the same conversation (`sessionId`), though the conversation never answers it | 403 not the user or a live run, 400 bad id, 409 a run works or the id isn't the open form, 404 unknown ticket |
| DELETE | `/closed-forms/:uuid` | no body; the user only ("Answer after all") | 200 `TicketView` without that one mark, so the form waits for its answers again; no other mark and nothing else on the ticket changes, no run starts and no new alert goes out | 403 not the user (a live run neither), 400 bad id, 404 unknown ticket, 409 once anything has moved on: the id isn't the newest unanswered form, its mark isn't `by: "user"` for this `runEndedAt` and `sessionId`, a run works, a message waits, or the ticket is in `ready` or `in_progress` |
| POST | `/close-question` | `{why}` (one line, 1..200 characters); the ticket's own run only (`close_question`), also while it works | 200 `TicketView` with `closedForms[uuid] = {at, by: "ai", why, run, sessionId}` for the form open in its chat; it stays closed as after Skip, and the AI isn't told that the user skipped it. The board never closes a form this way by itself. With no open form, a question the main ticket asked in its reply (`askedInWords`, see data-files.md) is taken back: the field goes to null and a comment says why | 403 not the ticket's own run, 400 no why or too long, 409 no open question or the user's answers are on their way, 404 unknown ticket |
| PUT | `/schedule-delete-cards/:uuid` | `{state: "deleted"\|"kept", scheduleId?}`; user or live run | 200 `TicketView` | 403 not the user or a live run, 400, 409 already answered, 404 schedule gone |
| PUT | `/helper-rule-cards/:uuid` | `{state: "added"\|"dismissed", text?}`; user only | 200 `TicketView` | 403, 400, 404, 409 text changed or already answered or list full, 503 helper |
| PUT | `/idea-cards/:ideaId` | `{state: "ticket"\|"dismissed"\|"doing"\|"open"}`; user or live run. ticket makes a Backlog ticket from the idea (title, why and where it came from; madeFrom this ticket, in its feature if any). doing: "Check and do it here", checked and written under the board's lock so two taps mark it once; the page then sends its chat message (`POST .../chat`). open: removes a doing answer (that message couldn't be sent) | 200 `TicketView` (`ideaCards[ideaId]`) | 403 not the user or a live run, 400, 404 no such idea, 409 already answered (open: answered other than doing) |
| POST | `/snippet-offer` | the ticket's own run only (`propose_snippet`). `{steps}` alone saves nothing. `{steps, name, earlierTicket, checked}` makes the ticket's one offer; `checked` is the look's `code` | look: 200 `{code, earlier: {id, title, createdAt, way}[], snippets: {name, text}[], declined: {name, text}[], more: {earlier, snippets, declined}}`, the closest in words first, long texts cut (`more` counts the rest). Offer: 201 the `snippetOffer` | 403 not its run, a huddle or a tool ticket, 400 bad steps, name or the same ticket, 404 no such earlier ticket on this board, 409 already offered here, lists changed since `checked`, name taken, a snippet holds these steps, or turned down before |
| PUT | `/snippet-offer` | `{state: "saved"\|"dismissed", name?}`; user or live run. saved makes the snippet for all boards, or uses the one that already holds these steps (`snippetOffer.name` is then its name); the same answer again changes nothing. dismissed also adds to `snippet-declines.json` and never deletes a snippet | 200 `TicketView` (`snippetOffer`) | 403 not the user or a live run, 400 bad state or name, 404 no offer, 409 name taken (`@name already exists on all boards`) or the other answer was given |
| POST | `/send-cards` | the ticket's own run only (`offer_message`). `{to, where, text, place?, about?, link?, files?, kind?: "status"\|"message", slack?: {channel, thread?}}` makes a card; with `id` it changes that card (only what is given), which asks the user again. A hidden task's card goes on its main ticket (`from`: the task). A status reply in a Slack thread that is always OK comes back `state: "approved", via: "always"` | 201 `{card}` | 403 not its run, 400, 404 no such card, 409 already sent or withdrawn |
| POST | `/send-cards/check` | the ticket's own run only (Claude's hook before a Slack message, `--check-send` in `cli.md`). `{slack: {channel, thread?}, text}` | 200 `{stopped, card}`. `stopped` only when an open card of this ticket for that same place holds a text the user approved, and this one is another: the card then shows the new text and asks again. Once the approved text itself went through (`passed` on the card), the place is free. Every other message goes, also a status reply that is always OK | 403, 400 |
| POST | `/send-cards/:card/report` | the ticket's own run only (`update_message`). `{state: "sent", text, link?}` (text: read back where it went out), `{state: "failed", error}` or `{state: "withdrawn"}`. sent adds a line to the record; a text that isn't the approved one is kept as `sentText` | 200 `{card}` | 403, 400, 404, 409 already sent |
| POST | `/send-cards/:card/send` | `{version, text?, always?, via?: "ticket"\|"phone"\|"alert"}`; user only. version is the one the user saw: any change since, or an answer given meanwhile, refuses. text: what the user made of it. always (a status reply in a Slack thread): the next ones there go out without asking. The card counts down 10 seconds (`goAt`), then the ticket's AI gets the exact text as a hidden board message, once, also across a restart | 200 `{card, ticket}` | 403 not the user, 400, 404, 409 changed, sent, withdrawn, turned down or on its way (`error` is written for the user); an alert never sends a failed or unclear one again, and an unclear one waits while its AI works. A yes the AI hasn't read when its card changes or closes is taken back. When the AI's run ends without a word about the message, the card gets `unsure: true` some seconds later and asks the user to look |
| POST | `/send-cards/:card/undo`, `/dismiss`, `/restore` | undo within the 10 seconds: the AI never hears of it. dismiss: Not now. restore: Bring it back. Not for another ticket's run | 200 `{card, ticket}` | 403, 404, 409 too late |
| PUT | `/proposal-cards/:uuid` | `{action: "write", proposal: {title, description}}` (the card's "Update ticket"), `{action: "auto", proposal}` (Start work on a card that hadn't written: the same write the card makes by itself), `{action: "undo"}`, `{action: "restore"}` (Restore original, on the newest written card or the card just undone) or `{action: "unwrite"}` (Not now after Start work: takes back an `auto` write exactly, putting back the `cardWrite` it kept in `prev`); user or live run. A successful `propose_ticket` in a run of a Backlog or Planning ticket writes the same way by itself (as does `auto`), unless the ticket already ran as a plain ticket, the proposal moves it in its family, or the description changed since the last card write (then `cardWrite.skipped = {uuid, why: "edited"}`); a title renamed by hand since the last card stays (`cardWrite.keptTitle`, kept for later cards); a card that finds the ticket already saying it sets `cardWrite.same = uuid` (starting a `cardWrite` when there is none) | 200 `TicketView`; a write sets title, body and `cardWrite = {uuid, at, text, title, important, before: {title, body, important}, original, keptTitle?}`, where `original` is the text from before the first card, kept across cards, Undo and Restore (nothing to change: 200, unchanged); an Undo puts `before` back exactly (a title changed after the card stays) and sets `cardWrite = {at, text, title, important, undone, original}`; a Restore puts `original` back the same way and adds `restored: true` | 403 not the user or a live run, 400 bad id or action, 404 unknown ticket, 409 undo or restore: not Backlog or Planning, another card or an Undo changed it since (restore: not the newest written card, or no original kept), or the description changed after this card wrote it |
| GET | `/family` | | 200 rows `{id, title, status, depth, how, parent, subFeature?/task?/showOnBoard?, sessionId, resumeCommand, prUrl, updatedAt, runPlan, runTools?, result}`; `runPlan` is the ticket's live checklist (`POST /run-plan`), null when none | |
| GET | `/family-view` | | 200 rows `{id, depth, parent, subFeature?, tasks?, model, effort, costUsd, needsYou, summary, finishedAt, report}` | |
| GET | `/status` | | 200 `{topId, title, feature, saved, facts, sections, path}` | |
| POST | `/status` | any `STATUS_FIELDS` (text or null), `prNotes: {url: note}`, `prs: string[]` (GitHub PR URLs) | 200 same plus `markdown` | 403 huddle or not in the family, 400 nothing to update or bad values |
| POST | `/status/notes` | `{text}` | 200 status shape | 403 not the user or a live run, 400 |
| POST | `/own-work` | | 200 `TicketView` | 403 not the user or a live run, 400 |
| POST | `/gather` | `{tickets: {id, group?}[], newGroup?, hide?}` | 200 `{gathered, movedUp, skipped, group, kept}` | 403, 400 |
| POST | `/plan` | `{action: "start"\|"pause"\|"resume"\|"done"}` | 200 `TicketView` | 403 not the user or a live run, 400 (start/resume on a ticket that is neither a main ticket nor a tool group) |
| POST | `/ask` | `{target, question}`; only the run of this ticket | 202 `{message}` | 403, 404 target, 400 |
| POST | `/merge-into-main` | the tool ticket's own run, another live run or the user | 200 `{message}` | 403, 409 |
| POST | `/land` | `{summary}`; the main ticket's own run or the user | 200 `{message}` | 403, 409 |
| POST | `/note` | `{text}`: one line, at most 120 characters (spaces squeezed; empty clears it); only the ticket's own run or chat | 200 `{note, planReminder}`; sets `runNote` and `runNoteAt`. `planReminder` is a line for the run (or null): `Your plan still shows "<step>" as the step on now|the next step (updated <age>); call set_plan if a step changed.`, given only for a non-empty note when the ticket's `runPlan` belongs to this run (same `runStartedAt`), has a step todo or doing, and its `at` is not after this run's previous note (`runNoteAt`, at or after `runStartedAt`) | 403, 400 too long or not text |
| POST | `/run-plan` | `{items: [{text, state}]}`: the whole list each call (replaces the saved one); at most 20 steps, each text one line (spaces squeezed) of 1 to 120 characters, `state` one of `todo`, `doing`, `done`, `dropped` (`todo` when left out); only the ticket's own run or chat, not a huddle helper | 200 `{runPlan}`; sets `runPlan` `{items: [{text, state, added?: true}], at, runStartedAt}` (`added` on steps whose text wasn't in this run's first list; `runStartedAt` is the ticket's when written, null when none). Step times, by the server's clock: `startedAt` when a step first turns `doing` (a step ticked `done` without being `doing` starts at the plan's `mark.at`, where the last ended step ended, else at `runStartedAt`), `endedAt` when it turns `done` or `dropped` (a step dropped before it started gets none; back to `todo` clears them; back to `doing` keeps its start). When the ticket's `runTools` belongs to this run, `toolsAt` copies `runTools.ms` at the step's start and `tools` holds what its tools took by kind once it ends. When the saved list's `runStartedAt` differs from the ticket's now (a new run), the saved list first moves to the front of `runPlanHistory` (at most 10, newest first). A list is never cleared when its run ends | 403, 400 not a list, empty, too many, empty or too long text, unknown state (each with a short example) |
| POST | `/branch` | `{requestId?}` (a card's own id, from the user's page: the same one again makes no second copy and gives 200 with the first) | 201 `{ticket: TicketView, warning}`; the copy keeps the source's AI (`provider`, `conversationProvider`); for Gemini and Grok its `earlierSessions` holds `{sessionId, endedAt, copied: true, carried, upTo}` so the chat shows the source's messages above its own | 403 not the user or a live run, 400 (also: the AI has no `branch` capability, or no conversation yet), 409 |
| POST | `/move` | `{board}` | 201 `TicketView` on the target board | 403 not the user or a live run, 404 board, 400 |
| POST | `/follow-up-work` | `{title, body, start?, teammate?}` | 201 `TicketView` of the new work, done by `teammate` (see "Who does tasks") | 403 not the user or a live run, 404 unknown teammate, 400 (also on a main ticket: its own plan adds steps) |
| POST | `/send-file` | `{path}`: an absolute path inside the ticket's outputs folder or its working folder (`workdir`, else `worktree`, else the board's folder) after links are resolved, not hidden (no part starting with `.`), an attachment kind, at most 25 MB, an mp4 of any size (copied piece by piece); only the ticket's own run or chat (not the user, a huddle helper, a remote agent or another ticket's run) | 201 `{name, url, bytes, image}`: the file copied into the attachments (`url` is `/api/attachments/<file>`) | 403 not the ticket's own run, or outside its folders or hidden; 404 no such file; 400 empty or relative path, a folder; 415 a kind the chat can't show; 413 over 25 MB (not an mp4); 400 an mp4 without a picture track or not finished; 409 the file changed meanwhile; 507 no room on the disk. Nothing is kept of a copy that failed. Each refusal names where the file is and what to do instead |
| POST | `/follow-up` | `{after?, at?, note?, cancelOnReply?, waitsFor?}` (see "What a follow-up waits for") | 201 `TicketView` (with `waitNote`, how things stand, for the AI), or 200 `{already}` when what it waits for has happened: nothing is set and a follow-up set earlier stays | 403 run of another ticket, 400 (also a wait for itself, for a ticket that isn't there, or for one that waits back) |
| POST | `/follow-up/now` | body ignored; the ticket's own run, another live run or the user | 202 `TicketView` | 403 a remote agent or a caller that is none of these, 400 |
| DELETE | `/follow-up` | `{reason?}` (optional body) | 200 `TicketView` | 403, 400 |
| POST | `/snooze` | `{hours?}` (default `SNOOZE_MS`, 0..720) or `{forever: true}` | 200 `TicketView`. Saved as `snooze: {until, urgent}`. It lasts until `until`: a new reply, run, result or question doesn't end it, and nothing of it is told before. Two things end it early: a question marked `urgent` that wasn't open when it began (`urgent` holds the ones that were), or an urgent `notify_user` or a sign-in the ticket waits for, which are then told as always; and the user's own act on it: Unsnooze, an answer or message, a comment, starting or moving it (not reading or editing it). A task's urgent alert and an act on a task count for the main ticket. One saved before 28 Dec 2026 has a `key` instead of `urgent`; the board renews it at its start | 403 not the user or a live run, 400 hours, 409 nothing to snooze |
| DELETE | `/snooze` | | 200 `TicketView` | 403 not the user or a live run |
| POST | `/seen` | body ignored | 200 `TicketView` | 403 run header |
| GET | `/web-pages` | user only (read: no Origin needed; a run, helper, agent or other program gets 403) | 200 `{state, browser, pages}`. `state`: `"ready"`; `"setup"`: Chrome is there but no board browser yet; `"none"`: no Chrome, or the board's list has no board browser. `browser`: `{id, name}` of the ticket's first board browser its board allows, null unless ready. `pages`: `[{url, name, browser, live}]`, http(s) only, cleaned as last pages are, no doubles, at most 8: those the ticket's run has open now (`live: true`, newest first), then those saved from its last run; `name` is the title or the address, `browser` an id | 403 not the user; 404 |
| GET | `/web` | WebSocket, see "The user's own browser on a ticket" | 101 | 400, 403, 404 |
| GET | `/live-tab` | user only (read: no Origin needed; a run, helper, agent or other program gets 403) | 200 `image/jpeg` of the tab this ticket's own run reported last (`/api/board-browsers/:id/tab`): all of what is on its screen now, also after scrolling, in the pixels it has. Without a query the light picture for the ticket's card (quality 15, at most 500 KB); `?size=big` the sharp one for the enlarged view (quality 90, lower when it would be over 2 MB, never more). Taken on this request and never kept; `cache-control: no-store`; headers `x-browser-id`, `x-browser-name`, `x-page-url`, `x-page-title`, each percent-encoded. 204 when the run has no such tab now (no run, no browser call yet, its hold on the browser ended, a huddle helper's tab only, the browser stopped or the tab closed) | 403, 404 unknown board or ticket, 504 the browser didn't send a picture within 5 s, or it is over the limit |
| POST | `/devices` | `{action: "take"\|"release", names, waitMs?}`; only this ticket's own run | 200 take result (with `usedBy` titles when not ok) or `{released}` | 403, 400, `DeviceError` |
| POST | `/notify` | `{message, urgent?, why?}`; only this ticket's own run | 200 `Notifier.message()` result; not urgent and the ticket snoozed: `{delivered: false, reason: "snoozed", heldUntil}`, told when the snooze ends | 403, 400, `MessageError` |
| POST | `/stall` | `{action: "stop"\|"wait"\|"restart"}` | 200 `TicketView` | 403 not the user or a live run, 400, 409 |
| POST | `/limit` | `{action: "continue"}` or `{auto: boolean}` | 202 `TicketView` for continue, 200 `TicketView` for auto | 403 not the user or a live run, 400, 409 |
| GET | `/desk/options` | | 200 `{who, running, options: [{who, kind: "teammate"\|"ai", ai, aiName, modelLabel, canWork, why, restsTill, knows: "started"\|"worked"\|"visited"\|null, lastHere, visiting, desks, free, sameAi, loses: ["chrome"\|"connections"]}], resting: [{credit, name, restsTill, who: []}], likely, uses: {chrome, connections}}`: who can carry on here and why (knows this desk, at `desks` other open desks, `free`), what each would do without, who rests till when grouped by shared credit (one AI), and the likely one (one who knows the desk, else the board's default teammate, else the first who can; another AI first). Options that can work and know the desk come first | 404 |
| POST | `/desk/settings` | user or live run, `{who, model, effort, expected?}`. Use a handle without @ or an AI id. The picker sends the opening `expected: {updatedAt, who, ai, sessionRevision, model, effort, ultracode}` (desk handle, effective AI, lowercase SHA-256 hex of the UTF-8 session id or null and raw overrides or null). A mismatch returns 409 without writing; while the ticket works `updatedAt` and `sessionRevision` are not compared, since its run changes them. Omit only for legacy callers. Null selects the teammate default. Unsupported inherited effort uses the model’s supported default or first offered effort. Claude edits and Claude teammate switches preserve legacy Ultracode. | 200 `TicketView` directly. No start. Changing teammates with a chat saves a summary and keeps the earlier chat, even on the same AI. Changing just model or effort keeps the current chat. | 400 missing field or incompatible choice, 403 not the user or a live run, 404 unknown teammate or ticket, 409 another teammate or AI while running or stopping, stale, linked chat switch or unavailable teammate |
| POST | `/desk/pause` | user or live run, `{}` | 202 `TicketView`. Only this run stops. For an In Progress reply waiting for the folder, clears `slotWait` and holds its queued input until Resume. Wait for `running: false` and `outcome: "stopped"` before editing or resuming. | 403 not the user or a live run, 404, 409 no run or queued folder reply |
| POST | `/desk/resume` | user or live run, `{}` | 202 `TicketView`. Continues the stopped ticket with its saved settings and any held messages. A paused or stuck plan stays put. New chat or plan Resume can restart it. | 403 not the user or a live run, 404, 409 running, changed or not stopped |
| POST | `/desk/carry` | `{who}` (a teammate's name or an AI); user or live run | 202 `{ticket, handoff}`; the new one starts at once when the ticket rested or has a chat, a ticket that never ran just gets it | 403 not the user or a live run, 400 no `who`, 404 unknown name, 409 working (`@x is working at this desk right now: stop it first, then @y can carry on.`), already there (`@x already sits at this desk.`), can't work now (`@x can't carry on now: Codex is at its limit until 16:00.`), another took over meanwhile (two at once: one wins) |
| POST | `/desk/undo` | user or live run | 200 `{ticket, undone: {who, from, stopped, files: [{path, how}], moreFiles, message}}` | 403 not the user or a live run, 409 nothing to undo (`There is nothing to undo at this desk any more.`), or the one before was deleted (`@x was deleted, so it can't come back to this desk.`; `desk.undo` is left out then) |
| POST | `/desk/wait` | `{at?}` (ISO, still to come); user or live run | 200 `TicketView`: it starts again by itself at `at` (none: at its known reset), also after the day's automatic continues are used up or were turned off (`limit.userSet` / `waitsForAi.userSet`; due exactly at `at`) | 403 not the user or a live run, 400 bad or past `at`, or no `at` with an unknown reset, 409 nobody rests here |
| POST | `/desk/try-now` | user or live run | 202 `TicketView`: the rest ends now with the first held message (today's Continue now) | 403 not the user or a live run, 409 |
| GET | `/handoff` | | 200 `{provider, chat, running, paused, uses: {chrome, connections}, ais: [{id, name, ready, why, atLimit, resetAt, current}]}`: `provider` the ticket's AI, `chat` its chat's AI (null: no chat yet), `paused` waiting at its usage limit, `uses.chrome` why it needs Claude in Chrome (`used`, `browser`) or null, `uses.connections` it called a claude.ai connector; `ais` Codex first, then Claude, Gemini, Grok: `ready` installed and signed in (the kept `/api/providers` probe; true before the first probe), `why` plain words when not, `atLimit` and `resetAt` (ISO or null) from Codex's, Gemini's and Grok's plan meters, for Claude when its saved usage has a full window (latest reset among full windows), and for the AI whose limit pauses this ticket (`limit.resetAt`) | 404 |
| POST | `/handoff` | `{provider}`; user or live run | 202 `{ticket: TicketView, handoff: {from, to, at, reason, summaryFile, summary, earlier}}`: the hand-off (see "Hand-off to another AI"), then the new AI starts at once with the chat message `Continue the work on this ticket. You take over from Claude: the hand-off summary below says where it stands.` (the usual chat path; the summary goes at the end of its prompt) | 403 not the user or a live run; 400 no provider, an unknown AI, the same AI as the chat's, no chat yet (`This ticket has no chat yet: pick Codex in its settings instead.`); 409 running (`Claude is working on this ticket right now: stop it first, then hand it to Codex.`), the AI isn't set up (`Codex isn't installed on this Mac. Set it up in Settings, then hand the ticket over.` / `... isn't signed in. ...`), at its limit (`Codex is at its usage limit until 18:30: pick another AI.`) |
| POST | `/check-pr` | | 200 `{state, ticket}`: looks at every linked pull request now, like the 5-minute check. A newly merged one is recorded with one comment (`PR merged.`, with its link when the ticket has several). Once all are merged or closed, a card in Review follows `closeOnMerge` (data-files.md): `true` moves it to Done, `false` leaves it, none wakes its AI once per merge. Nothing happens while something holds the card (see "After a merge" there) | |
| POST | `/pr/refresh` | `{force?}` | 200 `{pr, ticket}` | `PrError`, 502 |
| POST | `/pr/send-failures` | | 202 `TicketView`; records `prAutoFix.sentHead`/`sentAt` (not a try; see data-files.md, PR status and auto-fix) | 403 not the user or a live run, `PrError`, 409, 502 |
| POST | `/pr/resolve-conflicts` | | 202 `TicketView` | same |
| POST | `/pr/merge` | | 200 `TicketView` | same |

## Ticket files and outputs

Prefix `/api/profiles/:slug/tickets/:id`.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| GET | `/outputs` | | 200 `OutputFile[]` | |
| GET | `/outputs/:path*` | query `download=1` | 200 file bytes: raster images with their type, everything else `text/plain`; `nosniff`, `content-security-policy: sandbox` | 404 |
| POST | `/outputs/:path*` | query `action=reveal\|copy\|publish`, body ignored | 200 `{ok: true}`; publish 202 share job `{file, state, error?, at}` | 403 not the user or a live run, or `reveal` not asked for on the Mac itself; 404, 400 action, 409 already publishing, `ShareError` |
| POST | `/find-files` | `{paths: string[]}` (max 200) | 200 `{found: {path: {root, rel}}}` | |
| GET | `/file` | query `path`, `raw=1`, `download=1` | 200 `{...readFileForView(), root, dir}`, or raw bytes as for outputs | 404, `FileError` |
| GET | `/diff` | query `w=1` (ignore whitespace) | 200 `TicketDiff` (diff.ts) | 404 no version history, `DiffError` |

## Files on the Mac

Any file on the Mac, for the board's owner alone: from a page on the Mac itself, or on their own phone. The page uses these for
the paths and links in a chat; a daemon without them answers 404 `not found`, and the page then uses `T/find-files` and
`T/file`. The share port has none of them: people a ticket was shared with keep `T/find-files` and `T/file` as they are ("What a
person may read"). A run, a huddle, another site's page (`Sec-Fetch-Site`) and a remote agent get 403.

`board` and `ticket` (both optional) say where a relative path is looked up: the ticket's copy, the project folder and its
Outputs, else the board's folder. A full path and `~/…` need neither. No folder is searched.

| Method | Path | Request | Success | Errors |
|---|---|---|---|---|
| POST | `/api/mac-files/find` | `{paths: string[], board?, ticket?}` (the first 200, each at most 4096 bytes) | 200 `{found: {written: {root, rel, path, kind: "file"\|"folder", runs}}}`; what isn't there is left out. `root`: as in `T/find-files`, or `mac` (outside those folders); `path`: the full one; `runs`: opening it would start something (an app is a `folder` that runs) | 403 |
| GET | `/api/mac-files/file` | query `path`, `board?`, `ticket?` | 200 `{...readFileForView(), root, dir, runs, editable, locked}`: keys hidden as in `T/file`; `editable`: a text small enough to show whole that may be written, `locked`: one that may not | 400 a folder, 403 not the owner, 404 `this file isn't there any more`, 423 the computer doesn't let the board read it; any of these routes: 504 its disk doesn't answer within 20 s |
| GET | same, `edit=1` | | 200 `{text, version}`: the text as it is, for the editor | 413 too big, 415 not a text, 403, 404 |
| GET | same, `raw=1`, `download=1` | | the bytes, as for outputs (`nosniff`, `sandbox`), sent piece by piece | 403, 404 |
| PUT | `/api/mac-files/file` | `{path, text, version, board?, ticket?}` (1 MB) | 200 `{version}`. Written beside the file and then put in its place; permissions, line endings and encoding stay, and a link stays a link (the file it leads to is saved) | 409 `{error, changed: true, version}` it was changed since `version`, nothing written; 403 not the owner, read-only, or a file with a second name (a hard link); 413; 415; 422 a letter its encoding doesn't have; 507 no room |
| POST | `/api/mac-files/open` | `{path, action: "open"\|"reveal", board?, ticket?}` | 200 `{ok: true}`: opened with its usual app, or shown in Finder | 403 not from the Mac itself, or `open` on something that would run (an app, a script, also behind a link or a Finder alias, or with an app of its own chosen in Finder); 404 |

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
- `PATCH /api/profiles/:slug` doesn't check `name` (an empty name is saved); only `POST` does. A changed `path` is
  checked as `POST` does (`~` expands, spaces around it go, 400 not a directory); the saved one sent back passes also
  when that folder has gone since.
- `DELETE .../follow-up` answers 200 also when there is no follow-up to stop.
- Status codes for similar actions differ: `POST .../chat`, `queued` POST, `key-cards`, `connect-cards`, `follow-up/now`,
  `limit` continue, `pr/send-failures` and `pr/resolve-conflicts` answer 202; `pr/merge`, `stall`,
  `limit` auto, `plan` answer 200; `ask` answers 202; `move`, `branch`, `follow-up-work` and `follow-up` (set) answer
  201. `POST /api/mcp/refresh` and `/api/mcp/:name/login` answer 202.
- Deletes are inconsistent: profiles, snippets, passes, loops, schedules, quick chats and tickets answer 204; MCP
  servers, devices, browsers, avatars, presets, templates, helper feedback lines, snooze and follow-up answer 200 with
  a body.
- POST, PATCH and PUT routes that read no body still need `content-type: application/json`, or they get 415.
- The JSON content-type rule runs after the attachments routes but before everything else, so a non-JSON POST to an
  unknown path gets 415, not 404.
- Many routes don't check the number of path segments: `/api/claude/projects/x`, `/api/claude/defaults/x`,
  `/api/pick-folder/x`, `/api/events/x`, `/api/version/x`, `/api/usage/x`, `/api/spend/x`, `/api/team-usage/x`,
  `/api/health/x`, `/api/inbox/x`, `/api/notify/test/x`, `/api/push/<anything>/...`, `/api/debug/profile/x`, and ticket
  actions such as `.../tickets/:id/activity/x`, `/family/x`, `/seen/x`, `/chat/x`, `/move/x`, `/stop/x`, `/plan/x`,
  `/comments/x` answer as if the extra segments weren't there.
- `POST /api/bug-report/x` answers 404 only after the draft is built (and a run log may be decompressed).
- In `/api/board-browsers`, the user-only check runs before the method and shape are matched, so any non-GET or
  non-`ensure` request from a run gets 403 even when the route doesn't exist. The same holds for `/api/passes/:id/...`
  (user-only before the 404), `/loops/...` (except list, test, PATCH and DELETE), non-GET `/api/helper/...`, `/api/mcp/...` and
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

### Personal bot homes

Owner browser or phone only except for routines (see Personal bot routines). POST JSON under `/api/profiles/:slug/bot-homes`. Send {} for reads.
* `create` takes an optional `face:{animal,tile}` to override the automatic pick. If the face file is full, damaged or unwritable, creation still succeeds without a saved face. A failed manual pick adds `faceError` to the success response.
* `:id/appearance` reads the global profile, revision, people (id and label) and faces. To change the label or face, send `{expected:{profile,face},label?,face?}` with the saved face or null. A stale target returns 409. Independent write failures return `nameError` or `faceError` beside the updated state so a retry can save the rest.
The URL supplies the board. Use the permanent id, never the handle or Agent.
Responses are 200, errors are {error} (403 for caller, 409 for changed revisions or access, 400 for invalid input).

* POST the base path for {revision,bots,default}. POST /create {revision,profile} returns {id,revision}.
  Profile is {name,label,does,agent}. Agent is {provider,model,effort}, the last two nullable.
* /:id returns {id,revision,profile,homeBoard,access,snapshot,chat,activity}. Edit the global profile. Access shows this
  board's effective {agent,connections,unavailable,localRoutineReason,outsideRoutineReason}, with connection ids
  and null for no known restriction. Runtime sign-in, limits and isolation checks still apply.
* /:id/home {homeBoard} sets the teammate's home board: a slug, a board's name when only one has it, or null for none
  (400 for an unknown board). Returns {homeBoard:{slug,name}|null}. Its chat on the Chat page then runs on that board
  ("Chat page" below); nothing else depends on it. No teammate has one at first. Deleting the board clears it. The board
  in the path only names where the page is open.
* /:id/preview {revision,profile} returns {revision,profile,from,to} with both access objects.
  /:id/save {revision,profile,confirm} takes that entire preview as confirm for Agent changes. Returns
  {id,revision}. Refresh after success or a conflict. Existing runs and explicit assignments keep their settings.
* Snapshot is {botId,board,soul,boardSoul,cutoff}. Each page is {revision,text}: the instructions only this teammate gets.
  What it remembers is the shared memory ("Memory" above).
  /:id/edit and /:id/forget take {page,revision,text} (page soul or boardSoul) with the resulting whole page (64,000 bytes max).
  /:id/history {page,before?} returns {changes:[{revision,text,at,kind,by?}],next} (by: which AI made it, missing for the user), ten newest first, opaque next
  or null. /:id/undo {page,revision,target} reverses a change by its resulting revision within the last 20
  changes, preserving later independent appended lines. Overlapping edits fail. Writes return the new page.
  A change moves the cutoff forward. Forget keeps history available for deliberate Undo.
* /:id/message {text} returns a quick chat view or {accountBlock}. Chat in profile is null before first send.
  A preflight block leaves the draft unsent. After acceptance the exact question stays in history even if
  the Agent stops, fails or reaches a limit. Its assistant slot has incomplete:true until success. When idle,
  retry the latest unfinished question with /:id/message {retry:chat.homeRetry} using the matching entry.retry.
  This starts a fresh session with the currently selected Agent. A stale token returns 409. Sending a new
  question instead keeps the previous incomplete pair in history and retires its retry token.
  Wait for activity.idle before sending again. Activity.cursor counts successful home exchanges on this board.
  Each completed file keeps the original sourceMs across attempts. Incomplete pairs never enter the handover.
  Use the owner's GET /api/profiles/:slug/chats/:chatId/conversation?before=N&limit=N for {entries,start,total}
  (up to 40 messages, use start as next before). Ordinary Stop and connection cards work. Changing the home
  Agent goes through the profile. Homes stay out of the Ask list and cannot be converted, forked or rewound.
  A switch uses a fresh provider conversation on the next turn, carrying up to three recent exchanges
  on this board since cutoff, 800 characters per side. Each turn receives up to 8000 characters per page.

## Personal bot assignment

These rules take precedence over the older teammate rules while the personal registry is enabled. Paths below are relative to `/api/profiles/:slug`. The same bot ID works across boards on this Mac. Only chats and settings authorized by the existing routes may change Team.

* `GET teammates` returns `{teammates,default,defaultProblem,coreAgent,coreRevision,boardOverride,needsFirst,legacyOwners,jobs}`. Only `teammates` may be picked. The default comes first. Search `label`, `handle` and `does` locally. `name` and `botId` both hold the permanent 32-character lowercase hex ID. Use `handle` for @mentions. The nullable `origin` links an imported face to the original bot, even after changing providers. Use the ID for face edits. Agent name and face writes return 409. `runsOn.{ai,model,effort}` describes the board's effective choice. `canWork`, `restsTill` and `why` show availability. Keep resting bots visible. Filter default choices by `eligibleDefault` and small jobs by `outsideJobs.can`. Alerts also allow `outsideJobs.alerts`. A `legacyOwners` row's `now` is the ID in `teammates` that this name means when an older version saved it in a board setting (`taskModels`), null when nobody has it any more. Display `defaultProblem` when set. Never select the first result in place of a stale default.
* A fresh installation starts empty with `needsFirst:true`. Use `POST teammates/first` with `{ai,name?}` to choose one, then add others explicitly. An upgrade imports saved global aiOf teammates only. Connecting software never adds a teammate. An intentionally emptied list stays empty. Show Add bot in either case. Use the bot home create and preview/save flow above for the full profile. The flat equivalent for approved creation is `POST teammates/create` with `{scope:"global",name,provider,label?,does?,model?,effort?,revision?,instructions?}`. `instructions` (at most 64,000 bytes) becomes its page `soul` at revision 1, in the history as an edit; text that isn't a string is 400. The response is 201 with `{created:true,teammate:{name,botId,handle,...}}`. A gallery role is a separate object.
* `POST teammates/manage` accepts `{action:"edit",scope:"global",name:botId,revision:coreRevision,settings:{handle?,label?,does?,provider?,model?,effort?,homeBoard?}}`. `homeBoard` is as in `bot-homes/:id/home`, also in `POST teammates/create`; every row of `GET teammates` has it as `{slug,name}` or null. Agent fields may only repeat the saved global values. A provider, model or effort change (including clearing a setting) rejects the entire edit with 409, including through `manage_teammate`. The owner must use `POST bot-homes/:id/preview` and send the current result as `confirm` to `POST bot-homes/:id/save`. A connection change can invalidate confirmation even at the same revision. Use the same envelope with action `rename` and `newName`, or `hide` or `restore`. These return Team. Hiding keeps all assignments. `{action:"handover",name}`, `{action:"delete",scope:"global",name,takers?,default?}` and `{action:"undo_delete",id}` answer as the routes of "Deleting a teammate". For ID display on historical rows use `legacyOwners[]` with `name,handle,label,hidden,deleted`. A historical name has hidden=false. deleted=true: it was deleted, so old work shows its name with a "Deleted" mark. Only hidden=true entries support restore. A saved owner absent from both lists needs a new choice. Never match a label to an owner.
* `POST teammates/manage` also reads and changes a teammate's own instructions, for an AI the user asked. `name` is the ID or the current handle. `place` is `everywhere` (all its chats and tickets), `board` (the same on the board in the path) or `chat_page` (only its chat on the Chat page, the page `.../rules` shows). `{action:"instructions",name,place?}` returns `{teammate:{id,handle,label},onBoard,everywhere,board,chat_page}`, each place `{revision,text}`; with `place` only that one, plus `history` (its last ten changes). `{action:"write_instructions",name,place,revision,text}` saves the whole new text, `{action:"undo_instructions",name,place,revision,target?}` takes back the change that made `target` (default: the latest). `revision` is the one just read: any other is a 409 and nothing is saved, as is a text with `***` when the saved one holds a key that reads as `***`. Both return the place's new `{revision,text}`, the one `before`, and `warning` when it is longer than what reaches the teammate. The history row of such a change has `by` (which run or chat made it, or "by an AI outside the board"), and the caller's ticket or board logs a run's or chat's. An AI outside the board and a remote agent may call it too, as the other actions. The words "write only what the user asked for" are advice in the tool, not a check.
* `POST teammates/default` takes `{scope:"core"|"board"|"inherit",name:botId,expected:{coreRevision,boardOverride,default}}`. Omit name for inherit. Core accepts `boardOverride` as a second optional ID or null. Use `PUT jobs` with `{scope,jobs:{alerts:botId,small:botId}}`. Existing jobs keep their saved owners. With nobody picked, `small` is done by the board's default, or by the default for all boards when the board's own is on an AI that takes such jobs only when picked (Codex, Grok). The outside-text restriction still applies. An unavailable or missing explicit owner stops the affected job.
* Pass `teammate:botId` to ticket creation, task creation, schedule creation and taskModels rows. Desk carry takes `who:botId`. Ordinary chats take `ai:"teammate:<botId>"`. Linking a Claude conversation requires a teammate using Claude. A provider alone cannot assign or hand off work. Historical provider references resolve only through an immutable origin link. An unpinned named schedule resolves its Agent on every fire. A pinned schedule stops on a conflict. A schedule may keep its existing archived name during an edit. A missing owner or pin blocks a fire before a ticket is saved.
* Read the response's `error` for refusals. 400 covers malformed fields, an invalid schedule or taskModels pick, or an incompatible linked session provider. 403 keeps the existing access checks. 404 covers an unknown ticket or task owner. 409 covers a changed revision, duplicate profile, stale default, ambiguous Agent, unavailable job or missing task setting. Reload before retrying a stale pick. Schedules also expose `teammateGone`, `lastError` and the fire history. No action should retry without the user's chosen owner.

### Personal bot routines

Use the same permanent id in Team and Schedules. POST JSON to
`/api/profiles/:slug/bot-homes/:id/routines`. Caller permissions are below.
On POST `bot-homes/create`, optional `routines:{look:{...}}` (the settings of `set` below) beside profile sets it
before publication. A new teammate starts Off. Settings saved before January 2027 read as Off once (`v` in
`routines.json`); `morning` reads as `day`. `memory` (Memory upkeep, until Dec 2026) is accepted from an older page and ignored.

Look around is one setting per teammate for all boards:

* `mode`: `suggest` (default; at most five ideas, changes nothing) or `act` (Decide and do: the user's standing yes to
  act without asking first, also before it sends, pays, deletes or publishes, subject to the user’s instructions).
* `cadence`: `30m`, `1h` (default), `2h`, `4h` or `day` (8:00). `when`: `work` (default; weekdays 8:00 to 20:00, with
  `day` weekdays) or `all` (day and night, every day). Sleep coalesces missed rounds into one; changing enabled, mode, cadence or when resets the suggestion slot.
* `where`: `home` (refused without a home board) or `all`. Never set: the home board when there is one.
* `instructions`: at most 4,000 characters. When set, a round always runs. Empty: a round of `act` is skipped before any
  AI starts while no ticket and no file of the project changed. Work a round starts or continues and its tasks read
  these instructions too. Their limits take priority over the general permission.

`act` runs each round as a quiet schedule run of the teammate, on its home board or its own hidden one. That schedule
isn't listed, and editing, deleting or running it as a schedule is 409. The round and the tickets it starts or
continues (with their tasks) have the permission while `act` stays on and only on the chosen boards; switching it off
ends it at once and tells work that runs. A round can't start work twice: one that is open, was put back to Backlog or
was turned down is 409. The permission also ends for good when the round is over, when a
ticket without it writes there, and for work outside a narrowed `where`; a task put under such a ticket later never has it.
The page, phone and proven board runs, chats and huddle seats can use every action for any teammate, including themselves.
An outside program can view, run and pause. Its only settings edit is `{enabled:false}`. Forged or expired passes get 403.
AI starts of Decide and do count toward the existing run chain using the teammate's schedule id across rounds.

* `{action:"changes",before?}` returns `{rows,before}` for settings changes, newest first, 20 per page. Each row has `at,by,revision,fields`.
  Each changed field has `before` and `after`. Restore earlier values with set and the current revision.

* `{action:"activity",before?,top?}` returns `{rows,before,top}`, newest first, 20 per page. Each board and ticket pair
  appears once at its latest update with that update’s time and text, total cost rounded to four decimals (omitted
  when zero), and distinct actions in first-seen order. Rows missing either identifier stand alone.
  `before` is null exactly when no older visible row remains. Pass it with the first page’s `top` (the byte offset
  after the last complete line) to keep the list and totals stable. Omitting `top` uses the current end. A row is `{at,mode,kind,title,text?,acted?,costUsd?,board?,ticket?}` with `kind`
  `did`, `finished`, `nothing`, `skipped`, `stuck`, `error` or `suggested`; `acted` lists what it sent, paid, deleted or
  published; `board` and `ticket` name what it opens. Rows stay as long as the teammate.
* `POST /api/profiles/:slug/tickets/:id/look-decide` with `{answer}`, from a round or its work only (`decide_ticket`): answers
  the ticket's open question for the user, 202 `{ticketId,title}`. A key or a sign-in stays the user's.
* Send {} to view. Response `{revision,access,sources,look,suggestions,recent,more,home,ideaBoards}`. Settings and running
  state are shared. `recent` is the newest three grouped activity rows and `more` whether there are older visible rows; `home` is
  `{slug,name}` or null; `ideaBoards` other boards with suggestions waiting (ask each for its own). Access (as in the profile), history and suggestions belong to this board.
  Each job returns `{enabled,mode,cadence,when,where,instructions,problem,next,slot?,running,round?,last,history}`. `problem`
  says why it can't run although it is on; `round` is `{board,ticket}` while one of `act` runs. Next is ISO with offset or null when
  off or stuck. Slot is the last reserved local date and time. Last and history
  are null until recorded. History holds the latest 20 rows, newest first, with `at,finished?,manual?,slot?,
  agent?:{provider,model,effort},sources?:string[],usage?:{model,cost_usd,tokens},count?,target?,error?`.
  Times are ISO. Count is saved suggestions. A null cost or token count was unavailable.
  Interrupted Look around checks report zero saved suggestions and an error. History includes measured
  usage once when recoverable. If the call may have run but usage is unknown, the error says so and
  usage is absent. Interrupted slots do not automatically repeat.
* Send `{action:"check"}` for the view plus `modes:{look,outside}`. Each value is null on
  success or a reason. This probes the selected program without sending content. Actual runs recheck isolation.
* Send `{action:"set",revision,job:"look",settings:{enabled?,mode?,cadence?,when?,where?,instructions?}}`. Use this endpoint's revision. A stale revision saves nothing (409). View again. Only supplied fields change. A masked key cannot be saved back as stars by an AI. A history write failure adds a warning to the saved view.
  Send `{action:"run",job}` to start a round now, also when nothing changed (of `suggest`: the current board first).
  Poll view while running. Set, run and dismiss return the view. Errors use {error}, 400 invalid, paused or busy, 403 access, 409 changed. Check last.error after execution. No automatic Agent substitution.
* `sources:{look:string[],connections:string[],details}`. Look lists usable local IDs
  (`board`, `project`). Connections lists usable connection IDs. Details and `look.history[].details`
  are arrays of `{kind:"local"|"connection",id,available:boolean,error:string|null}`. Match connection
  names by ID. View checks local access and includes the last read error. Only Run or the timer reads
  outside services. Check `access.localRoutineReason`, `outsideRoutineReason`, `unavailable` and modes too.
  Claude accepts outside material. Codex requires confirmed isolation with local input only.
* Look uses up to 12 visible open cards from recent saves and the ends of board order, and the latest
  local commit when HEAD matches a commit entry in the local log. Plain folders still get board updates.
  For a GitHub origin, up to four permitted GitHub MCP connections with automation access can supply
  open reviews requested from the signed-in user. One page of five per connection, read-only
  `search_pull_requests` only. No sign-in or new scopes. Items expire after five days of inactivity.
* At most five pending suggestions per bot. Each is `{key,action,reason,board,source,revision,reference}`.
  Reference is `{label,expiresAt,ticket?,commit?,connection?,url?}` with Unix milliseconds for expiry.
  Open ticket IDs on this board only. For a project commit show its full hash and optional GitHub URL.
  Review links use the checked GitHub pull request URL. Render the label as text. A later run drops
  removed or changed evidence. A full list still checks for stale items and skips generation while
  full. Returned suggestions without room remain eligible on the next check. Saved results, empty
  answers and dismissals suppress repeats across restarts. Every suggestion requires current access
  to all connections that supplied its generation input, even when it cites a local card. This applies
  to both the list and draft creation. Independent local results remain available.
  `{action:"dismiss",key}` removes that suggestion. `{action:"draft",key}` returns
  `{profile,teammate,title,body,source,reference}` for editable New ticket. Only the user submits.
  Neither action creates or starts work.

Standalone `ckanban ticket routines ID '[JSON object]'` (omit the final argument to view) and MCP
`bot_routines` (same body plus id and optional profile) use this endpoint.

### Team defaults

GET `/api/profiles/:slug?teamDefaults=1` returns the raw `board`, `shared` choices from
`team-defaults.json` and the global `small` job assignment. PATCH the profile with
`{teamDefaults: {model, effort, codexModel, codexEffort, …, taskModels}}` (`mainModel` is accepted, unused)
to change shared model fields or replace the shared task map. These changes require a user request.
Board fields take precedence when nonempty. Task rows override by kind, with
`{copy:true,model:"",effort:""}` for an explicit ordinary desk selection. Remove the
row to inherit again. PATCH `{smallJob: id}` for this board or include `teamDefaults: {}`
for all boards. An empty ID clears that scope. Default teammates use the existing teammate routes.
