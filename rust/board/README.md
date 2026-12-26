# rust/board

`ckanban-board`: the board, runs and chat of ckanban in Rust, built behind **board mode** so each task can land on
`main` without changing the running board. The plan, the order of tasks and the rules every task follows are in
`docs/rust-port-board-plan.md` (sections 2, 3, 7, 8). The server (`rust/src/board_mode.rs`) calls into this crate.

## Crates (where the code is)

The board is split into crates by folder, so a change rebuilds only its own crate and the crates above it, and
crates side by side build at the same time. Each crate keeps its modules under the same names (`crates/<crate>/src/
<module>/`), and re-exports the modules of the crates below it from its `lib.rs`, so a `crate::tickets::...` or
`crate::provider::...` path means the same thing in every crate. This top crate (`ckanban-board`, `src/`) re-exports
every module at its old path for the server (`rust/src`) and the tests in `tests/`. Paths in the sections below such
as `src/runloop/` are module folders: the table says which crate holds each.

| crate (`crates/<name>`) | modules | lines | uses |
|---|---|---|---|
| `ckanban-board-base` (`base`) | api, bus, events, activity, lock, mode, dryrun, provider (the layer, Claude, the AI table `provider/registry.rs`), runs, gate; the parsing half of sessions (markers, text, cards, cache, chat_cache, settle, feed, js), `prompts::js` (`cat!`), `team::jsv`, `index::text`, `chat::sha256` | 16.7k | rust/core |
| `ckanban-board-ais` (`ais`) | `provider::{codex, gemini, grok, acp}`: the AIs other than Claude, given to base's AI table at start (`AIS`, `install`) | 8.4k | base |
| `ckanban-board-prompts` (`prompts`) | prompts, team | 6.1k | base |
| `ckanban-board-git` (`git`) | git (minus routes, overlap, publish), `huddles::{copies, workspace}` | 12.5k | base |
| `ckanban-board-data` (`data`) | core, index, tickets (minus wiring), families; `git::{routes, overlap, publish}` and the git start jobs, `chat::commands`, `runloop::{ideas, ask_pass, handoff_summary}` | 16.7k | base, prompts, git |
| `ckanban-board-sessions` (`sessions`) | sessions (service, routes, search, watcher...), extras | 9.3k | data |
| `ckanban-board-browsers` (`browsers`) | browsers | 6.5k | data |
| `ckanban-board-runloop` (`runloop`) | runloop, chat, quickchat | 17.6k | sessions, browsers |
| `ckanban-board-huddles` (`huddles`) | huddles | 6.2k | runloop |
| `ckanban-board-schedules` (`schedules`) | schedules | 4.3k | runloop |
| `ckanban-board-helper` (`helper`) | helper | 9k | runloop, schedules |
| `ckanban-board` (`src/`, top) | re-exports; `chatpage/` (the Chat page's chats, news and hand-outs, [README](src/chatpage/README.md)); `dreaming/` (the nightly run that improves what the teammates know, [README](src/dreaming/README.md)); `teammates/` (jobs, right now, deleting with a hand-over, [README](src/teammates/README.md)); `provider::install_ais` (called first in `rust/src/main.rs`); `tickets/wiring.rs`; `provider/{leak_tests,replay_tests}.rs`; `tests/shared_photos.rs` (needs Codex's chats) | 4.8k | all |

A module split across crates (sessions, prompts, team, index, chat, git, huddles, runloop) has its lower part in a
lower crate and the rest re-exports it (`pub use ...::sessions::{markers, ...}`), so its paths don't change.

Where new code goes:
- In the crate of the module it belongs to. Code that changes often should sit in a crate few others use (runloop,
  huddles, schedules, helper are near the top; base, prompts, git and data are rebuilt with everything above them).
- A crate never uses a crate above it (cargo refuses the cycle). When lower code needs something from above, pass it
  in: a trait or table in the lower crate filled in at start (`tickets/upper_routes.rs` `RunRoutes`, `index/view.rs`
  `PlanShares`, `api.rs` `HuddleInfo::list`, `provider/registry.rs` for the AIs), or move a small pure helper or constant down and re-export it from its
  old place (`runs::js::random_uuid`, `provider::history::clip`, `api::FROM_PROJECT`).
- `pub(crate)` stops at the crate: an item another crate uses is `pub`.
- `#[cfg(test)]` stops at the crate too: a test helper the crates above use is always compiled and `#[doc(hidden)]`
  (`git::ops::mem`, `Git::hold_setups`). Not a cargo feature: `cargo test` and the quick `cargo build`
  (scripts/test-server.ts) would then build every crate above it twice.
- No crate but the top one uses `ckanban-board-ais`, not even as a dev-dependency (a change to an AI would then
  rebuild that crate's tests). A test that needs Codex, Gemini or Grok through the provider layer goes in the top crate
  and calls `ckanban_board::provider::install_ais()` first; below the top, those AIs are unknown ids.
- A new crate goes in `rust/Cargo.toml` (`members`, `default-members`, `[workspace.dependencies]`), gets the
  re-exports in its `lib.rs`, and its folders get a `RUST_AREAS` entry in `scripts/test-plan.ts` when their contract
  tests are clearly named.

## The board (board mode until P4)

Since the Rust port's P4 this crate is the only board: `ckanban-rs dev` takes `<data>/board.lock` (another daemon
holding it stops the start), starts the `Core` and everything below, and runs no Bun. It was built task by task
behind "board mode" (`CKANBAN_RUST_BOARD=1` or `<data>/rust-board`), with Bun's daemon as its satellite for what wasn't
ported yet and fallbacks to Bun's full mode; the switch, the satellite (`src/satellite.rs`, `gate/edge.rs`'s client)
and the fallbacks went with P4. `src/mode.rs` still writes `<data>/rust-board-status.json` (each start, a clean stop,
unclean ends of the last 10 minutes). The sections below were written as each task landed: where they speak of the
satellite, Bun answering a route or board mode being off, that is how it was before P4.

## What is here (R0)

- `src/api.rs`: the interfaces between modules (plan 2.6) with stand-ins ("nothing running", "no session", "no
  huddle", "no devices"...). A task replaces its stand-in in `Services` (`core.rs`) when it lands:
  - `RunControl` (R7a): is a ticket running, its run key and slot, start, stop, chat, active work, busy boards, running tickets.
  - `SessionInfo` (R5): a session's summary, version and entries.
  - `HuddleInfo` (R11a): each board's huddles by host ticket, what a restart waits for.
  - `DeviceInfo` (R9): a ticket's devices, letting go at a run's end, browser picks.
  - `Landing` (R6): merge into main, land, clean up a copy, the folder's repo state.
  - `Satellite` (R13; since P4 the server's `outside::edge::OutsideSatellite`, nothing goes to Bun): pass
    calls, publishing.
  - `BoardActions` (R2a, R7a): comments.
  - `TicketViews` (R1): a ticket's `TicketView` for events and answers.
  - `ActivityCut` (R3): `liveJson`, run events without their long strings.
- `src/core.rs`: `Core` (root, bus, services); start steps in Bun's order (load tickets, load lists, recover,
  huddles, quick chats, timers), each empty until its task fills it; `on_stop` hooks run newest first.
- `src/bus.rs`: the bus (broadcast channel, capacity 4096, plus in-process subscribers).
- `src/events.rs`: `GET /api/events` (connected, ping every 15 s, one `data:` per event, views, `liveJson`, masking,
  a slow connection closed).
- `src/mode.rs`: the switch, the fallbacks and the status file. `src/lock.rs`: `board.lock`.
- `src/index/` (R1): every board's ticket files parsed once and kept by mtime and size, each board's listing shared as
  one `Arc<BoardList>`; the start-up load on a few threads in the background (a board's first listing waits for it);
  the 30 s re-check; families, scopes and Done paging, a main ticket's card, attention, links, the command bar,
  the desk block (`desk.rs`: who works, in what state; no file read);
  `TicketView` with live state through `Live` (the services' stand-ins until their tasks land); the read routes
  `GET /api/profiles`, `/api/profiles/:p`, `/api/profiles/:p/tickets` (every scope), `/api/profiles/:p/tickets/:id`,
  `/api/tickets`, `/api/inbox`. `api::TicketViews` is filled from it (`core.rs` `IndexViews`).
- One empty folder per later task (filled as each lands): `index` (R1, done), `tickets` (R2a, done), `families` (R2b, done), `runs` (R3), `prompts` (R4, done),
  `sessions` (R5), `git` (R6, done), `runloop` (R7a, done), `chat` (R7b, done), `quickchat` (R8), `browsers` (R9), `schedules` (R10, done),
  `huddles` (R11a and R11c, done), `team` (R11b, done), `extras` (R12, done), `gate` (R13).

## The run engine (R3, `src/runs/`)

Since the provider layer (milestones 1 and 2 of Codex), `runner`, `claude` and the side caller live in
`src/provider/claude/` (`runner.rs`, `install.rs`, `side_call.rs`) and `RunHandle` in `src/provider/run.rs`;
`runs::runner`, `runs::claude` and `runs::side_call::SideCaller` still name them for the launch tests. Every run the
board starts goes through the provider; Claude-only features are listed in `src/provider/README.md`. `claude/accounts.rs`
starts a run on the Claude account in use and carries the same conversation on with another one at a usage limit
(`ckanban_core::claude_accounts`); the run loop, quick chats and meetings write the one line about it from its
`ckanban_account` event (`runloop/account_note.rs`).

A library for the run loop (R7a); nothing calls it at run time yet except `LiveCut` (the event stream's
`ActivityCut`). One file per Bun file, listed in `src/runs/mod.rs`. What R7a calls:

- A ticket's Claude process (its `CKANBAN_TICKET` set) gets `TMPDIR` = its own folder under
  `<system temp>/ckanban-runs/srv-<key>/` (`<key>` from the data folder, so two servers on one Mac never sweep
  each other's folders), removed when the process ends (`run_temp.rs`).
- `runner::build_args(&BuildArgs { session_id, resume, model, disallowed, mcp, system_prompt, effort,
  ultracode, settings, tools, strict_mcp, no_chrome })`, then `runner::start_run(RunOptions { bin, cwd, args, env,
  input, input_local, planning, on_event, on_waiting, grace_ms, idle_ms, stall_ms, on_stall })` → `RunHandle`:
  `send(text, local) -> bool`, `stop_task(id).await`, `end_when_idle()`, `keep_waiting()`, `stop()`, `stopped()`,
  `pid()`, `wait().await -> Arc<RunOutput { code, stderr, events }>`. One task per run owns the child and its timers;
  callbacks run on it in order and must not block. Exit codes are Bun's (`128 + signal` when killed). Unlike Bun, a
  `stop()` before Claude has started counts (it is stopped as soon as it starts).
- After a run: `activity::extract_final_text`, `result::parse_result`, `retry::transient_error` (resume once after
  `RETRY_DELAY_MS` with `RETRY_TEXT`), `retry::limit_message` / `is_limit_text` (the plan-limit wait),
  `activity::summarize_event` for the card line, `model_versions::ModelVersions::learn` on each event.
- Run logs: `run_log::append_line` (holds the log's lock, restores a compressed log first; masking saved keys stays
  the caller's job, as in `store.appendActivity`), `restore_log` before a run starts, `log_stat`, `open_log`,
  `read_log`; `activity_digest::ActivityDigests::get` for edited files, run entries and session totals.
- `run_log_compress::RunLogCompressor::new(root, board, options).start()` with a `CompressBoard` (ticket lists, running,
  `activity_compressed`). Report-only with `CKANBAN_RUST_DELETE=0`: it then writes what it would do to
  `<data>/rust-board-dryrun.log` and keeps its handled list in memory.
- `side_call::SideCaller::call(SideCallInput)` and `add_side_spend` / `read_side_spend`; `connectors::board_connector_options`
  (and `set_known_connectors` from the Connections list); `awake::StayAwake::new(..).start()`; `claude::find_claude`,
  `list_sessions`, `list_claude_projects`, `claude_default_model`, `pick_folder`, `is_session_live`.
- `js`: the JavaScript rules the ports need to give Bun's exact bytes (UTF-16 lengths and cuts, `trim`, `Number`,
  `String`, `JSON.parse` with lone surrogates, `JSON.stringify` key order and numbers).

Checked against Bun: `tests/fixtures/runs.json` holds 252 inputs with their answers, first written by Bun, and
`tests/all/runs.rs` checks Rust gives the same JSON text (new answers: "Fixture tables" below). `tests/all/runner_fake.rs` runs `start_run` against the fake Claude
(`test/fixtures/fake-claude.ts`, needs Bun; skipped without it), never the real `claude`.

Every dependency the tasks are expected to need is already in `Cargo.toml` (referenced in `lib.rs` until used), so
parallel tasks don't clash on `Cargo.toml` and `Cargo.lock`.

## Sessions and transcripts (R5, `src/sessions/`)

Conversations as the chat shows them, ported from `src/runs/session-*.ts`, `subagents.ts`, `workflows.ts`,
`src/chat/chat-cache.ts`, `tooldetail.ts`, `chat-search.ts` and `src/core/changefeed.ts`. Shapes Bun keeps as objects
are `serde_json` maps with Bun's key order. `sessions/` works only on the common chat format (`provider::Parsed`, see
`src/provider/history.rs`); reading a provider's own files is the provider's chat history piece
(`HistoryFiles`, Claude's in `src/provider/claude/history/`: `parser.rs`, `subagents.rs`, `workflows.rs`,
`tooldetail.rs`, `huddle.rs`, `files.rs`).
- Shared meaning of text: `markers.rs`, `cards.rs`, `text.rs` (the board's prompts, forms and cards in any provider's
  text and tool calls), `chat_cache.rs`; `settle.rs` (sub-agent and workflow rows shown as stopped once their run is
  gone).
- `cache.rs`: `SessionCache`. Reads only what a transcript gained and feeds it to the provider's `HistoryReader` (by size, mtime and inode; a shrunk or replaced file
  is parsed again), keeps 30 parses plus running ones, and keeps summaries in `session-summaries.json` (tag
  `2:rust:<hash of this code and the provider's parsing code>`; Bun's summaries are shown as stale until made again). Blocking: callers use
  `spawn_blocking`; no shared lock is held across a read or a parse.
- `feed.rs`: the conversations folder change feed on FSEvents (`notify`; the provider names the changed
  conversation); `watcher.rs`: `session.updated` for the tickets
  written and the sessions the feed reported, a full pass every minute (Done tickets every 10), the first pass only
  takes stock.
- `routes.rs`: in board mode Rust answers `GET` conversation, tool, agent, workflow script and helper agent,
  `chat/search`, `chat/read`, `sessions` and `/api/chat-search` (the page only). Bun still answers a workflow stop and a chat search or read from another
  ticket's run (family and "asked by the user" reach: R2b's rules are in, the run state they read comes with R7a).
- `chat_index.rs`: chat search for ⌘K (`GET /api/chat-search`): a background pass every 30 s keeps the user's and
  Claude's messages of every board's tickets (a transcript is parsed again only when it changed; Done tickets every
  10 minutes; a running chat at most once a minute) and saves each session's messages in `chat-index/` so a restart
  doesn't parse every transcript again. A search scans the index in memory, outside the lock.
- `ticket_files.rs`: `TicketSource`, read from the ticket files until the ticket store (R1/R2a) replaces it.
- `service.rs`: `Sessions`, the `SessionInfo` the other modules use (summaries from the watcher, no file read).

Parity with Bun: `tests/all/sessions_markers.rs`, `sessions_agents.rs`, `sessions_parse.rs` read the fixtures in
`tests/fixtures/sessions/` (inputs with their answers, first written by Bun; new answers: "Fixture tables" below). Parse
speed: `R5_BENCH=<transcript> cargo test --release -p ckanban-board-sessions --test all sessions_parse:: -- --ignored --nocapture`.

## Gate, system routes and the satellite edge (R13, `src/gate/`)

In board mode every request goes through `BoardMode::handle` (`rust/src/board_mode.rs`) in Bun's order: the
satellite's own calls, then the gate (`gate::request::refusal`, Bun's `requestRefusal`: Host, the Origin of a change;
on the phone access listener phone access on in `remote.json`, the tailnet host, the owner's login), then the system
routes (`/api/events`, `health`, `version`, `claude/projects`, `claude/defaults`, `pick-folder`, `cron/preview`,
`debug/profile`), each after the JSON-only rule; then the other
tasks' routes (R1, R5, R8, R6, R9, R11b); then the front's native routes and Bun, which checks the gate again. Before
any of it the request target is read as Bun's `new URL` reads it (`proxy::normalize_target`: `..`, `.` and their
`%2e` forms resolved), so a path like `/api/x/../profiles/...` can't reach Bun's stale copy of a Rust-owned route.
On the phone listener the other tasks' routes see the phone request with this Mac's Host and Origin (their own
checks); their user-only checks look at the caller (`tailscale serve`) and refuse the phone.

- The phone access listener is Rust's (`rust/src/phone.rs`, on CKANBAN_REMOTE_PORT, which Rust passes to the
  satellite so `ckanban remote on` points `tailscale serve` at it). A phone request Rust passes on carries
  `x-ckanban-front-via: remote`; Bun then treats it as a phone request (`listener: "remote"`, user-only routes pass
  for the owner's phone). Every answer there carries `x-ckanban-listener: remote`. Rust tells the satellite of
  phone visits for `lastVisit` (the server's `outside::phone` since P2).
- Tailscale itself moved to the server in P2 (`rust/src/outside/phone.rs`): `/api/remote` (on, off, status) and the
  link check that puts Tailscale's HTTPS 443 link back at this listener when it goes missing (every 3 minutes while
  phone access is on). The satellite runs no link check in board mode.
- The satellite's edge (`POST /api/internal/<name>`, `gate/edge.rs`'s client) went with P4; `gate/edge.rs` keeps only
  the constant-time secret check the ask_ticket pass uses.
- Housekeeping (`gate/housekeeping.rs`): the temp file sweep and the daemon.log trim run at start, and delete
  (report-only to `rust-board-dryrun.log` with `CKANBAN_RUST_DELETE=0`).
- `cron/preview` uses `schedules::cron` (brought in here; R10 builds the scheduler on it).
- `tests/fixtures/gate.json`: Bun's answers for `requestRefusal`, `isAllowedSocket`, `cronError`, `describeCron`,
  `nextRuns` (in America/Los_Angeles, DST days included) and `isNewer`;
  `tests/all/gate.rs` checks Rust gives the same (new answers: "Fixture tables" below).

## Quick chats (R8, `src/quickchat/`)

Chats with Claude in a board's folder that aren't tickets (the Ask tab, the Claude panel), ported from
`src/chat/quickchat.ts`, `quickchat-index.ts` and `src/api/chats.ts`. Files under `profiles/<slug>/chats/` are written
in Bun's exact format (key order kept), so Bun and Rust read each other's chats.
- `text.rs`: titles, the run note, attachment paths, live drafts, "session missing", the error line.
- `index.rs`: the chat list newest first, kept between lists (a chat file is read again only when it changed; the
  folder isn't walked while its mtime stays the same); pages for "Load older". The lock is taken per file during a walk.
- `service.rs`: `QuickChats`: send (new chat, to a reply in progress, or a new reply), runs on the R3 engine (drafts
  every 120 ms, the activity line every second, result lines in `<id>.activity.jsonl`), stop, rename, delete, a lost
  conversation carried on in a new one, `shutdown` (replies in progress marked `interrupted`) and `recover`.
- `routes.rs`: in board mode Rust answers every `/api/profiles/:p/chats...` route. User actions use the same caller check
  as the passes routes (`guard::user_only`).
- `ai.rs`: who a chat is with (`Talk`: `claude`, `codex`, `gemini`, `grok` or `teammate:<handle>`; every Claude chat is
  Claude's). `?ai=` filters the kept list by that face. A usage limit holds the unsent message. Codex, Gemini and Grok chats
  get a Claude chat's access (`fit_to_ai`). PATCH `{ai}` moves a chat to another teammate or AI, in a fresh
  conversation with the old one kept in `earlierSessions`.

Stand-ins, each marked `STAND-IN` in the code: the restart gate (`RestartGate`, R7a: never "pending" until then; R7a
also counts `restart_busy()` among what a restart waits for), board browsers for the runs (R9). The Context panel, Say it simpler, Rewind,
Undo rewind, Fork and Make ticket are R7b's (`src/chat/`). User actions from the phone come through the phone access port, which Bun still holds
until R13.

Checked: `tests/all/quickchat_text.rs` against Bun's answers in `tests/fixtures/quickchat.json`
(new answers: "Fixture tables" below); `tests/all/quickchat_fake.rs` runs whole chats against the fake Claude;
`test/contract/quickchat-read.test.ts` in board mode. A title cut through an emoji keeps half of it in Bun and drops it
in Rust (the same known gap as R3 and R5).

## Prompts (R4)

`src/prompts/`: the run prompts of `src/runs/prompts-*.ts` (`rules`, `chat`, `planning`, `huddle`, `main_role`) and
`web/src/features/ticket/questionForms.ts` (`question_forms`), the same bytes as Bun's. `deps` holds the helpers
they need from other areas (helper command, digest lines, huddle topic, check-in setup chat,
"Who does tasks" line, automation label), `js` the JavaScript string behaviours (`trim`, UTF-16 lengths, `toFixed`,
`path.join`), `types` the fields of Bun's types they read (same JSON names). The helper command a prompt names is this
program unless `deps::set_helper_command` sets it.

`tests/fixtures/prompts.json` is the parity table: about 800 cases over tickets, boards, roles, huddles and forms,
each with its recorded answer (texts as SHA-1 and length), first written by Bun. `tests/all/prompts.rs` checks Rust
still gives them; it writes each differing text to `rust/target/prompt-fixtures/<case number>.txt`. Bun's fixture
test went with its server (P4), so after a deliberate prompt change record the new answers from Rust:
`UPDATE_PROMPT_FIXTURES=1 cargo test -p ckanban-board-prompts --test all prompts::` rewrites the SHA-1 and length of
each changed text case on its own line and lists the cases. Check the list (and the texts) holds only the cases your
change should touch before committing; a differing JSON answer is never recorded.

## Team (R11b)

`src/team/`: teammates (huddle role presets), squads (huddle templates), role notes, teammate and squad proposals,
the squad save plan, the "Save as squad…" prompt and the plan review file (`src/huddle/huddle-presets*.ts`,
`huddle-templates*.ts`, `huddle-notes.ts`, `huddle-roster.ts` checks, `squad.ts`, `teammate-proposal.ts`,
`plan-review-file.ts`, `src/core/layers.ts`). `store.rs` (`Team`) reads and writes the files with Bun's checks and
statuses; `routes.rs` answers `/api/profiles/:p/huddle-presets`, `/huddle-templates`, `POST /squads` and
`/memory` in board mode (`rust/src/board_mode.rs` runs Bun's Host, Origin and JSON type checks first).
`/learned` and `/api/team-usage` are R12's.

Every AI is an ordinary teammate: a row with `aiOf` (`presets.rs` `ai_of`, `own_prompt`) for each AI in use, one
`defaultTeammate` per board, and `teammates.json` for all boards (contracts/data-files.md "The one-time move").
- `who.rs` (`Who::at_desk`, cached by file stamps): the one answer to "who sits at a ticket's desk"; runs, chats,
  guests and schedules ask it through `TicketWriter::at_desk` or `RunLoop::at_desk`, never on their own. A board that
  isn't moved yet, or whose teammates can't be read, is `Who::waiting`: its older settings are the only truth.
- `jobs.rs`: who does the alerts and small jobs, and on what AI and model (`job_run`); `removal.rs`: the team files'
  half of deleting a teammate, as a plan that is done or taken back.
- `ai_rows.rs`: an AI's row and the board's older keys (`provider`, `model`, `effort`...) kept equal both ways;
  every `profile.json` writer goes through `save_profile_keeping_team` or `save_profile_changes` (`PROFILE_WRITES`).
- `moving.rs`: the one-time move of an older data folder (backups, steps safe to cut off, marker `teammates-moved.json`
  last); `board_mode.rs` `move_to_teammates` runs it off the request path once the tickets are read.
- `kept.rs`: `teammates-kept.json`, what an older version drops from a teammate's row, put back at start; every writer of
  a `huddle-presets.json` calls `keep_rows`.
- `people.rs` and `routes.rs`: `GET /api/profiles/:p/teammates` and `POST .../teammates/default`. `ai.rs` `Work`:
  who can work now (`runloop/teammate.rs` `work_now`, refreshed with the 30 s limit pass).
- Tests: `tests/all/teammates.rs`, `test/contract/teammates.test.ts`.

- `memory.rs`: the one memory of a board and the one for all boards, each with rules (every prompt has them in full:
  `learned-rules.md`, root `huddle-notes/_all.md`) and facts (`facts.rs`, `memory-facts.json`: titles in the prompt, the
  text through `open`). `change(dir, slug, about, |memory| ...)` is the only writer: it holds the lock, logs the change in
  `learned/changes.json` first and then writes the files, so every change has Undo, also one cut off halfway; over
  `RULES_CAP` rules the oldest becomes a fact. `for_run(dir, slug, ai, teammate, with_user)` is the only place that gives
  the memory to a run. Its callers: `Extras::recall` (a ticket's, task's, planning chat's or schedule's first prompt),
  `runloop/once.rs` (a chat message that starts a new conversation elsewhere), `runloop/guest.rs`, `quickchat/service.rs`
  and the huddles' `agents.rs`. Also here: the `/memory` routes' work, and the moves at start (a board's `_all.md`; lines
  only one teammate had, `move_own`, with a copy in `memory-backup/`).
- `facts.rs` also reads Claude's own memory of a project (its settings folder's `projects/<project>/memory`), read only
  and never outside that folder; `learned/opened.json` counts how often a teammate opened a fact.
- The built-in teammates and squads and the long texts are `src/team/builtins.json`, written by Bun.
- A squad card on a ticket (R2a) and a huddle's proposed squad (R11a) are marked saved through
  `Team::set_ticket_cards` and `set_learning_cards`; without them such a save answers 503 before writing anything.
- `tests/fixtures/team.json` is the parity table (about 400 cases with their answer or error text, first written by
  Bun); `tests/all/team.rs` checks it (new answers: "Fixture tables" below), `tests/all/team_store.rs` the files and
  routes.

## Huddle rooms (R11a)

`src/huddles/`: `src/huddle/huddle.ts` and its `huddle-*.ts` parts (types, roster, routing, messages, changing,
hand-ins, stop, resume, close) and the routes of `src/api/huddles.ts`, answered by Rust in board mode
(`/api/profiles/:p/huddles...`, after the same Host, Origin and JSON type checks as the team routes). `Huddles`
(`service.rs`) is `api::HuddleInfo` (`hostStates`, a ticket's teammates and their spend) and the team's
`LearningCards` (a huddle's proposed squad saved from `POST /squads`). Files as Bun writes them (`files.rs`: the
huddle JSON pretty with a newline, the message log one masked line each, read only as far as it grew).

- One change at a time, under one lock, like Bun's event loop; what Bun queued for after a change (the host-moved
  note, the note about a file edited outside the board) runs once the change is over. Reads (lists, one huddle) take
  no lock. Calls block: the server runs them on the blocking pool.
- What runs goes through `HuddleRunner`. Its stand-in (tests) runs nothing: a wake leaves the messages unread, so the
  first board that can run them delivers them (`wake_if_owed` at the next start).
- Hand-ins (`copies.rs`): saving what changed in a helper's copy and bringing it into the host's folder, all or
  nothing, a file both changed being a conflict.
- A finished huddle closes itself (`closing.rs`): @main's or a lead's `close-request` on a user huddle stores
  `closeRequest.closeAt` (10 min, `CKANBAN_HUDDLE_CLOSE_GRACE_MS`) in the huddle's file, so a restart keeps it; the idle
  watchdog's 30 s sweep closes it once due and nothing waits for the user (a hand-in, an open finding, a learning to
  review, an unread message for @you, a helper working). `keep-open` drops the timer. A close by the user, the timer
  or a start adds a line with the summary to the host ticket's `boardNotes`; the user's and the timer's close wake the
  ticket's Claude only when it is idle in Planning or Review.
- Answered 503: "Save as squad…" (`generic-squad`, a side call, not ported yet). Lessons a helper proposes with done
  go to R12's learner (`Huddles::set_learn`).
- `tests/all/huddles.rs` drives the routes on a temp data folder; `huddle.test.ts` and `huddle-team.test.ts` check the
  same answers against Bun (the room tests that need no helper run are in `contract-files.txt`).

## Huddle agents (R11c)

In `src/huddles/` too (they need the room's internals). `Agents` (`agents.rs`) is the board's `HuddleRunner`, set in
`rust/src/board_mode.rs` before the huddles' `recover()` (which now runs after the run loop's, Bun's order):
- Helpers' runs (`huddle-agents.ts`, the delivering half of `huddle-routing.ts`): `claude -p` on R3's runner with
  Bun's system prompt, tools, browsers (a lease per helper), saved keys and `CKANBAN_HUDDLE_AGENT`; in their own copy
  of the host's folder (`workspace.rs`: a worktree at a snapshot commit of the folder as it is, or a plain copy), a
  read-only snapshot worktree reset at each wake, or the host's folder. Woken by steering, at a monitor's turn
  boundary, or with a new run; held back while a restart is pending. A run's events write the huddle in order on
  one task per run, off the runtime.
- Ticket sessions (@main, invited tickets) get their unread messages as a peer chat message of their ticket (R7a's
  `chat`). Their reply runs' cost counts toward the huddle
  (`mainResult`), their conversation size shows on the roster.
- Costs: the roster's live turn cost, the session total on each result line, the board's day ledger
  (`ckanban_core::spend::add_huddle_spend`, `spend-days.json`), then the budget brake.
- `POST /huddles/auto` keeps its historical path for direct user requests in ticket chat (`start_huddle`).
- The session viewer (`session.rs`): `GET .../participants/:handle/session`, `.../tool/:id`, `POST .../reveal`, and
  `huddle.session` events every 2 s (`rust/src/board_mode.rs`).
- After a close: helpers' copies, snapshots (`removeWorktrees`) and project copies left in their outputs
  (`output_copies.rs`) are removed (only reported to `<data>/rust-board-dryrun.log`, jobs `huddle-copies`,
  `huddle-output-copies`, with `CKANBAN_RUST_DELETE=0`, plan 5.3). A snapshot is removed only from the folder the board
  made for that helper (`agent_dir`). A fresh copy after a conflict is made at once
  (unsent changes saved first), as in Bun.
- Shutdown marks helpers mid-turn `interrupted`; `recover()` carries them on.
- `test/contract/huddle-agents.test.ts` checks the session viewer against Bun and the Rust board; huddle.test.ts and
  huddle-team.test.ts (helpers' copies, hand-ins, the budget stop) pass whole in board mode.

## Browsers, devices and the terminal (R9)

`src/browsers/`: `src/browser/` in Rust, answered by Rust in board mode (`routes.rs`): `/api/board-browsers`,
`/api/browsers`, `/api/devices` (every method and sub-path, Bun's quirks kept), a ticket's `POST .../devices`
(take_devices / release_devices) and the board's `GET .../shell` WebSocket (the Terminal panel). `Browsers` (`mod.rs`)
holds them and is the board's `DeviceInfo`; `board_mode.rs` builds it and calls `answer_request` before the other
routes.

- `devices.rs`: shared devices, takes all-or-nothing and first come first served, `devices.json` like Bun.
- `chromes.rs`: named Chromes (`browsers.json`), `ChromeWatch` for a run's stream (R7a feeds it), browser picks.
- `own_chrome.rs`: the board's own copy of Chrome ("Board Chrome", `<data>/browser-chrome/<version>/`), a renamed
  clone board browsers run from, so the Dock's Chrome icon never wakes a hidden board browser instead of the user's
  Chrome. Logins use `--use-mock-keychain`, since the copy is signed for this Mac only.
- `web_pages.rs` and `web_tab/`: the web pages of a ticket and the user's own browser on it, or on no ticket (a
  WebSocket): a hidden tab of its own, live pictures, taps and typing, comments on parts of the page. `web_tab/page.js` holds a copy of the
  mockup's picking code (`test/web-tab-parts.test.ts` compares them).
- `plain_window.rs` (a child module of `board_browsers.rs`): every Sign in opens the browser's profile as a plain
  window (no debugging port: sites refuse a sign-in in a Chrome with one); tasks wait, and once the window is closed,
  quit or I'm signed in is pressed, the logins are kept, the browser starts again as usual and the tasks that waited for
  a sign-in carry on. Look around (`open_window`) is the normal window, which tasks keep using. An ordinary restart
  waits for an open window (`restart_busy`). A marker in the folder (`ckanban-sign-in-window.json`) lets the next board go
  on with the window, or keep its logins, before anything else starts the browser (`hold_marked`, `recover_plain`).
- `in_app.rs` (a child module too): Sign in inside the app, in a hidden tab (`web_tab/`) instead of that window, unless the browser's
  `in_app` is off. The same entry holds the browser (`PlainWindow.app`), without a restart of its Chrome; the kept logins are
  settled at its next start (`ckanban-keep-logins.json`). Google and the Chrome window button still use `plain_window.rs`.
- `keep_logins.rs`: between those two Chromes, cookies without an end date get 30 days (Chrome drops them when it quits);
  called at the window's end, or before the next Chrome start when the marker is still there, once no process uses the
  profile. Never reads values.
- `sign_in_pause.rs` (a child module of `board_browsers.rs`): a run's tab hit a sign-in page and it waits for the user
  (`ask_sign_in`, the ticket's banner, the 2-minute notice, the 30-minute end; `sign_in_pause_started` is the hook for
  "a pause started").
- `login_health.rs`: which of a board browser's sites are signed out, for its page (`GET .../copied-logins`): end
  dates from the browser's own cookie file (names and dates, never values) and marks a sign-in pause leaves
  (`ckanban-signed-out.json`), cleared by a copy or a hand sign-in.
- `board_browsers.rs`, `cdp.rs`, `sign_in.rs`: board browsers on their own Chrome, the debugging port client, the
  sign-in check and screen. Chromes are detached (own session), so they outlive any daemon. At start (`init`) Rust
  adopts every Chrome still running on a board browser's folder, Bun's included: it reads Bun's
  `board-browsers.json` and each folder's `DevToolsActivePort`, and uses a Chrome only when its port answers as that
  very Chrome and is bound to this Mac. It writes `running` back in Bun's format, so Bun adopts Rust's after a switch
  back. Logged-out alerts go to the helper once R13 connects it (logged in `daemon.log` until then). Each browser
  has a note, a sharing mode (`shared`/`single`) and the list exactly one default; the own-Chrome opt-in lives in the
  same file. `browser_setup.rs`: the one-time setup's look for picks of the user's own Chrome (every board's files,
  once, on the blocking pool). A `single` browser's turn is the device queue's (`devices.rs`, device named as the
  browser's id): `claim` asks the `TurnCheck` that `Browsers` plugs in, `release_devices`/Free it end the hold
  (`drop_hold`), and a run's end frees both (`release_all`). Which browsers a run gets is `runloop/prompt.rs`
  `browser_plan`; tab rules (own tabs only on a shared browser) are in `rust/src/cli/browser_mcp/`.
- `shell.rs`: one shell per folder on a pty (`portable-pty`), scrollback for a new tab; `terminals.rs`: which tickets
  have their conversation open in a terminal, any AI (one `ps` per poll, looked up in a per-board id map built from
  the R1 index only when a board's listing changes, `linked_from_index`; headless `claude -p` lines don't count).
- What the routes read from the board goes through `BoardLookup` (`FileLookup`: one ticket or board file at a time).

## R2a: ticket and board writes (`src/tickets/`)

The only code that writes `ticket.md` in board mode (plan 2.2). Ported from `src/core/store.ts` (the writing half),
`src/board/board-tickets.ts`, `board.ts` (`patch`, `addComment`), the routes of `src/api/tickets*.ts`,
`ticket-cards.ts`, `ticket-info.ts` (snooze, seen), `ticket-actions.ts` (move), `profiles.ts`, `attachments.ts`,
`avatars.ts`, `snippets.ts`, and `runRights` from `context.ts`.
- `writer::Tickets` (`Core::tickets`): `create`, `update`, `patch`, `delete`, `move_to`, `add_comment`, `note`,
  `mark_started_by`. Each write takes the board's write lock, writes the file through `ckanban_core::ticket`, puts the
  ticket in the index's listing (`Index::saved`, Bun's `placeTicket`) and sends `ticket.updated`/`ticket.deleted`.
  The cached ticket keeps Bun's in-memory key order. Comments are masked with the pass store's secrets as they are
  written (`set_mask`). Blocking: call from the blocking pool; async hooks run through `writer::block`.
- `task_who.rs`: who does a new task (contracts/api.md "Who does tasks"): the call's teammate, the board's row for the
  kind, for a review somebody else than the builder, else a copy of whoever is at the main ticket's desk. The choice is
  copied onto the task when it is made (`Tickets::task_seat`, then `put_seat`), so later changes leave it alone.
- `hooks::BoardHooks`: what later steps plug in (R2b families and plans, R7a runs and run rights, R10 schedules,
  R11a huddles, R12 the linker, R13 the helper). Stand-ins refuse family links (`partOf`, gather, rounds) rather
  than write them unchecked; in board mode `Wired` answers them with R2b's `Families`. `wiring::Wired` plugs in what is already in Rust: R6's Done cleanup and the copy of a
  deleted ticket (both report-only with `CKANBAN_RUST_DELETE=0`), R9's browser picks and terminal shells.
  `wiring::TicketOps` is R6's `BoardOps` over these writes. A step that lands adds its piece to `Wired`.
- `rights`: `runRights`, `runStart`, `inFamily`. `routes::Writes`: the routes (`wanted` lists them); `profiles`:
  boards; `files`: attachments, avatars, snippets; `norm`: tags, needs, slugs (accents as NFKD for Latin
  letters only), models and kinds.
- Checked against Bun by `test/contract/board-writes.test.ts`: one script of writes on both, the same answers (by
  value) and the same bytes in the data folder.

## R2b: families, plans, main tickets and the feature status (`src/families/`)

Ported from `src/board/board-families.ts`, `board-plans.ts`, `board-main.ts` (without git and runs),
`board-features.ts`, `feature.ts`, `main-ticket.ts`, `plan.ts`, the family rules of
`web/src/features/family/family.ts` and the routes of `src/api/ticket-info.ts` / `ticket-actions.ts` named below.
- `rules`: `wouldLoop`, `levelOf`, `fitParent`, `isFeature`, `groupsOf`, `nextRoundTitle` and `linkProblem` (one
  sub-feature level, at most `MAX_LEVEL` deep), worked out on a copy of the listing with the moved ticket in place.
- `plan`: `planStep`, `planProblem`, `resultWakesMain`, `finishedLine`, `progressStep`, `familySig`, `wakeTable`.
- `status`: status.json and status.md byte for byte (`clipText`, `applyPatch`, `statusFacts`, `statusSections`,
  `statusMarkdown`, `writeStatus`).
- `board::Families` (made in `rust/src/board_mode.rs`): `set_part_of`, `make_own_work`, `set_show_on_board`,
  `place_in_feature`, `gather`, `ensure_plan`, `start_plan`, `pause_plan`, `mark_plan_done`, `resume_stopped_plan`,
  `unpark_main`, `wake_from_done` / `after_run_end` / `settle_woken` (a main ticket parked in Done stays there while
  its schedules' and automations' tasks end well, still starts them, goes to Review with `wokeFromDone` when one needs
  the user, one of them waits in Backlog to be started, or its plan is stuck (not after its own run was stopped), and
  back to Done once nothing waits on the user; a Done main ticket whose tasks are all complete, any main ticket, now
  closes its plan quietly instead of leaving it running), `holds_review`, `open_steps`, `push_event`, `report_to_main`, `note_user_message`, `result_card`,
  `advance_plans` (one pass per board at a time; a wake waits 3 s so results arriving together make one wake),
  `advance_after_run` (a run's end: a task that ran again after its plan was done opens that plan first, so its main
  ticket hears the result; not for a main ticket in Done or Backlog),
  `start_plan` (from "Stuck": finished tasks stay in the plan's `seen`, so only new results and those of unfinished
  tasks come; with none, and nothing to start, `plan::resumed_line` puts one line in the inbox, so it still wakes),
  `feature_status`, `update_status`, `add_status_note`, `refresh_status_file`, `record_milestone` (R6's land), and the
  saved changes list (git log by the `Ckanban-Feature` trailer, or the files the family's tickets edited) built on a
  thread of its own. status.json is changed under one lock. What needs a run goes through `PlanRuns` (wake, dispatch,
  auto-fresh, the Planning interview, notifications); R7a sets it with `Families::set_runs`. Until then nothing runs:
  a plan moves its tool tickets to Ready and records its wakes, and Ready work waits.
- Running at once (Bun is single-threaded; here routes, hooks and the wake timer run in parallel): every plan write
  goes through `Tickets::update_with` (`Families::change`). Pause, Mark done, start, ensure and a pushed event change
  only their own fields of the plan in the file; a pass writes only while the file still holds the plan it read, and
  moves a task to Ready only while it is still in Backlog and the plan unchanged, otherwise it goes again. A panic in
  one plan's step is caught (the others go on, the board isn't left marked as advancing). Links (`set_part_of`,
  `make_own_work`, `gather`) hold the board's link lock across check and write, taken before the board's write lock.
  `tests/all/families_race.rs` makes a second thread act in the middle of a pass or a link.
- Plugged into the ticket writes through `tickets::wiring::Wired` (`place_in_feature`, `set_part_of`, `new_step`,
  `gather`, `after_create`, `after_update`, `board_changed`) and `TicketOps` (`push_event`, `holds_review`,
  `record_milestone`). The create route places a run's `partOf` in its feature (Bun's own-feature, open-feature and
  depth rules) and makes a ticket a run creates inside its main ticket's family a tool ticket of the nearest manager.
- `routes`: `GET family`, `GET family-view`, `GET/POST status`, `POST status/notes`, `POST own-work`, `POST gather`,
  `POST plan`, `POST merge-into-main`, `POST land` (through `tickets::routes::Writes`).
- `old_plans`: a board with an old-style plan (a planned ticket that is neither main nor tool) makes the start step
  "old plans" fail, so board mode falls back to Bun (fallback 2), whose one-time migration (`retire-plans.ts`)
  turns it into main tickets; the next start finds none. Only real boards (a readable profile.json) count, and the
  refusal names the ticket file. The step waits for the start-up load.
- Checked against Bun: `tests/fixtures/families.json` (`tests/all/families.rs`; new answers: "Fixture tables"
  below), and `test/contract/board-family-writes.test.ts` (one script of
  family writes on both servers: the same answers and the same bytes of ticket.md, comments, status.json, status.md).

## R6: git, copies of the folder, landing, files (`src/git/`)

- `cmd`, `repo`: git and gh as child processes; repo kind (plain, empty, local, remote) cached 10 s; ticket copies
  (worktrees), the shared fetch of the latest base, turning version history on.
- `setup`: setup detection (.env files, lockfiles), copying `copyFiles`, the setup command, `detect_missing`.
- `diff`: the Changes tab. `pr`: a ticket's PRs, `gh` status, Merge & done, send failures, resolve conflicts, the poller
  (`start_poller`, started by R7a). `share`: Show in Finder, Copy file, download headers. `files`: Files panel, files a
  chat mentions, outputs.
- `landing::Git`: where a ticket's runs work (`ensure_session`, the plain-folder path included), `run_setup`, merge
  into main, `land_milestone`, `branch_folder` (Branch/Fork), the Done cleanup and the worktree sweep; implements
  `api::Landing`. It reaches the board through `ops::BoardOps` (R2a's `tickets::wiring::TicketOps`; `fileops::FileOps`
  is a read-only stand-in the start-up sweep still uses). `pr.rs`: a merge alone never closes a card; `after_merge`
  follows the ticket's `closeOnMerge`, or wakes its AI once, and only when `holds_review` finds nothing open.
- `routes`: what board mode answers now (files alone, no ticket writes): a ticket's `outputs`, `find-files`, `file`,
  `diff`; the board's `files`, `file`, `open-file`, `detect-setup`; `/api/version-history`. Anything unusual goes to
  the satellite. `merge-into-main` and `land` are answered by R2b's family routes over `landing::Git`; the other
  write routes (`branch`, `setup`, `pr/*`, `check-pr`) come with R7a.
- At start (`start_jobs`): setup detection; after `recover()` the worktree sweep (only folders named like a ticket id
  count as left behind, plus helpers' copies in `<ticket>.huddle` folders, `huddle_sweep.rs`) and the clean-up of run
  temp folders (`runs/run_temp.rs`, only this server's `srv-<key>` folder; old flat-layout ones by age), then the package trim (`trim.rs`): once, then hourly, kept Done copies lose their
  dependency folders 3 days after Done (`setupPending` brings them back). Each hour also runs a small sweep
  (`sweep_leftovers`, at most `SWEEP_BATCH` copies) and removes run temp folders older than a day; `free_up`
  (`/api/disk/free-up`) runs the full sweep and the trim at once.
- At each run's end (`build_free.rs`, called after `after_run`): build output (`rust/target`, `target`, `.next`,
  `node_modules/.cache`, and `build`/`dist` when git ignores them) is freed in task clones and in copies of tickets
  outside a feature, never in an open feature's copy or the project folder, and only when nothing uses the copy.
- Hourly after the trim (`build_records.rs`): Rust's incremental sets that a newer build of the same crate and kind
  replaced, unused for 2 days, go from the project folder and open features' copies, never from `target/release` and
  never because of free space. The rule, and how to list a folder's sets, is at the top of the file.
- Feature copies: on git boards a feature's task starts on an instant clone of the feature copy (`feature_clone.rs`,
  built on `clone.rs`). On plain-folder boards (`folder_copy.rs`) a task gets an instant clone of the project folder
  with a snapshot of its files (`.ckanban-folder-copy.json`); `merge_into_main` copies the task's added, changed and
  deleted files back, copies nothing when a file also changed in the project folder (the project's version goes next
  to the task's as `<file>.from-project-folder` to merge by hand), and a copy is removed only when everything in it is
  in the project folder. Package and build folders (`SKIP_DIRS`) are never copied back.
- Background deletes delete (`src/dryrun.rs`); with `CKANBAN_RUST_DELETE=0` the sweep, the Done cleanup, the trim and
  the build free only append their decisions to `<data>/rust-board-dryrun.log` (plan 5.3).
- Pure logic is checked against Bun: `tests/fixtures/git.json` (`tests/all/git_fixtures.rs`; new answers:
  "Fixture tables" below).

## Shared tickets (`runloop/share.rs`, `index/family.rs`, `index/view.rs`)

The sharing itself is in the server (`rust/src/share/`). The board's part: `RunLoop::pass_on` puts what colleagues wrote
into the chat as the user's own message, once per Send (`sent-ids.json`), and asks a teammate they name;
`names_teammate` says which names a colleague can't take; `set_share_hint` adds who reads along to the system prompt.
`family::shared_rows` and `in_share` say which tickets a share covers. `view::COLLEAGUES` gives a card `shared` and the
`share` attention, first in Need me. `sessions/markers.rs` reads the messages' ids back from the chat (`SHARE_ATTR`).

## R7a: the run loop (`src/runloop/`)

The board's runs in Rust, ported from `src/board/board.ts` and its parts (`board-queue`, `board-devices`,
`board-limits`, `board-followups`, `board-recovery`, `board-types`), `src/usage/limit.ts`, `src/schedules/followup.ts`,
and what the loop calls from `board-main.ts`, `board-features.ts`, `board-repo.ts`, `board-tickets.ts` and
`board-plans.ts` (roles, chat flags and environment, feature notes, status notes and the status nudge, ask_ticket,
Branch, follow-up work, run rights). `RunLoop` (`board.rs`) is made in `rust/src/board_mode.rs`
once the ticket writes, families and R6's `landing::Git` exist.
- `board.rs`: `chat`, `start`, `begin`, `execute`, `drainQueue`, `endStatus`, `dropRun`, the end of a run (devices and
  board browsers let go, the move asked for in the chat, dispatch, plans, `onRunEnd`). `once.rs`: `executeOnce` (where
  it works, the prompt, the claude process on R3's runner, its events: drafts, workflows and their spend, the run log,
  the card line; then the result: questions, blocked, done, stall restart, usage limit, a passing API
  error retried once, a lost session started over once). `prompt.rs`: roles, `chatArgs`, `chatEnv`, `runBrowsers`,
  feature and status notes, fresh prompts and fresh chats.
- `queue.rs` (steer, delivered, held, send/edit/discard, a repeated form answer, the Planning interview), `finish_time.rs` (when a run is
  probably over, from the last 40 like it, and the one chat note when it runs late), `feature_time.rs` (the same for all
  tasks of a feature, from how long such features worked at a stretch), `slots.rs`
  (running, holds a slot, `dispatch`, the folder wait, stopping a workflow), `limits.rs` (stall actions, caps, usage
  limits and the automatic continue), `followups.rs` (due ones wake
  their ticket; a main ticket also while it is In Progress without a run of its own, but not while its plan is waking it
  or it is about to start from Ready), `recovery.rs` (Stop, a main ticket's family Stop, shutdown, the
  restart gate, `recover`, fresh session, fresh chat, take over, link a session, the status nudge), `ask.rs`,
  `guest.rs` (chat guests: a user's `@codex` or `@teammate` message answered by that AI in its own kept conversation
  on the ticket, told its one-line job and its instructions, the note to the ticket's AI, `GET .../guests` and `.../guest-options`), `branch.rs` (Branch and the PR box), `aside.rs` (Ask aside: how the run was launched, `SideSeed`, and a Claude conversation copied in the middle of a step; the side chat itself is `quickchat/service/side.rs`), `followwork.rs`, `handoff.rs` (hand a ticket to another AI: a new chat whose
  first prompt carries a capped summary built from the ticket and the user's unanswered last message (`last_message.rs`), the old chat kept in `earlierSessions`; which AIs are
  set up or at their limit; `reseat`, the one path for every change of who sits at a desk), `leaving.rs` (the desks of a
  teammate being deleted: handed over without starting, started a little later, or taken back), `teammate.rs` (the desk's teammate for a run: its one-line job, its model, effort and
  instructions, and the cached "who can work now"), `routes.rs`.
- The desk (contracts/api.md "The desk"): `seat.rs` (who a name means: a teammate or an AI, and whether it can work
  now), `desk.rs` (`desk/*` routes: carry on, undo, who can carry on, start again at a time, try now),
  `resting.rs` (a user's message to a resting teammate is held and read once when the rest ends, `go_on`; a resting
  teammate moved to another AI carries on there), `guest_held.rs` (a message to a visitor at its limit waits),
  `ai_wait.rs` (`start_wait`: a ticket about to start while its teammate rests or no AI is signed in waits). The
  block itself is built from memory in the data crate's `index/desk.rs`.
- `rules.rs`, `limit.rs`, `followup.rs`: the pure rules, checked against Bun by `tests/fixtures/runloop.json`
  (`tests/all/runloop_rules.rs`; new answers: "Fixture tables" below).
- `wiring.rs`: `LateRuns` (the `RunControl` the services made before the loop ask), `PlanRuns` for R2b, `RunHooks`
  (the run half of the ticket writes' hooks: run rights, a move asked in the chat, Stop on a move, key cards, Close
  question), `RunActions` (comments), the run log compressor's board.

Threads: the loop's calls are blocking (ticket writes); `decide` (a reentrant lock) is held while a choice is made and
acted on, never across a wait for a run or an await; run state locks are never held across a ticket write (its event's
view asks who runs). Each run is one tokio task; its events are handled on the runner's task in order.

In board mode: the routes `chat`, `queued/:msg`, `stop`, `stall`, `limit`, `follow-up` (set, stop,
now), `ask`, `link-session`, `fresh-session`, `take-over`, `fresh-chat`, `setup`, `branch`, `follow-up-work`, `pr/*`,
`check-pr`, `workflow/:tool/stop` (inside `tickets::routes::Writes`), and `GET/POST /api/restart`, `GET /api/awake`
(own routes). A restart the board asked for ends `ckanban-rs` once the work is done (at most 2 minutes), like a
SIGTERM: runs are stopped without an outcome, chat replies marked interrupted, and the next start (Rust or Bun)
resumes them (`test/contract/rust-board-switch.test.ts` checks both directions). Timers: usage-limit continues,
follow-ups (`CKANBAN_TICK_MS`), the PR poller, keep-awake, run log compression (report-only, plan 5.3). The
satellite's mirror gets `runtime` lines when the running tickets or a session summary change. A first prompt gets
R12's "What we did before" block (`RunLoop::set_recall`).

STAND-INs, each marked in the code: the Mac banner of a plan event (the satellite), closing a session
open in the board's own terminal on Take over (R9).

## R12: board extras (`src/extras/`)

What the board learns on its own, Find links, recall, mockups and usage, ported from `src/board/learner.ts`,
`learn.ts`, `lessons.ts`, `linker.ts`, `recall.ts`, `mockups.ts`, `src/usage/ticket-usage.ts` and
`src/huddle/huddle-usage.ts`. `Extras` (`mod.rs`) is built in `board_mode.rs` and started there.
- `learn.rs`, `lessons.rs`: the pile of lessons (matching, promotion, pruning), undo note by
  note, the side calls' answers and prompts, the user's corrections and the learning prompt (with `transcript` of
  `src/chat/explain.ts`), the "## Lessons" bullets of a project's AGENTS.md and CLAUDE.md. Values kept in Bun's key order: `learned/pile.json` and
  `changes.json` are written like Bun's.
- `noise.rs`: which of the user's messages can teach nothing (questions about the state, commands, the board's own
  button texts), so no call is made for them.
- `learner.rs`: `Learner`: tickets that settle in Review or Done are read after 2 minutes (`CKANBAN_LEARN_SETTLE_MS`)
  with one cheap side call, which also sees the board's rules (SAVED) and the titles of its facts. A correction becomes a
  rule on its second ticket, or at once when the user said always, never or from now on; one that matches a saved rule
  only dates it (`confirm_rule`: its words never grow). A true but narrow point is saved as a fact. A lesson about to be
  saved first gets a small repeat check against what every run reads anyway (`save_unless_repeat`, `already`). Meetings'
  lessons (`add_huddle_lessons`) go the same way. The hourly sort pass tags rules "for runs with you" (`sort_rules`); the
  hourly `trim_rules` cleans a memory over the cap at once. An answer over the limit is asked once more, then left out,
  never cut. One step at a time (one lock held across the side call).
- `clean.rs`: the clean-up, weekly (`clean_if_due`) or by hand (`clean_now`): one call per memory, one more for what it
  left (`Lines::left`). Each step of the answer is checked in code (no number lost, old words kept as a fact, nothing the
  user wrote removed, no rule about asking first loosened), then written and logged on its own.
- `linker.rs`: parent suggestions for tickets the user creates (R2a's `suggest_parent` hook calls
  `extras::suggest_parent`) and Find links.
- `recall.rs`: the "What we did before" index per board, scored exactly as Bun; `Extras::recall` gives the whole block
  a run's first prompt gets (recall, its teammate's memory from `team::memory::for_run`, project lessons), for R7a. An unattended tool ticket gets no
  "What we did before" (its brief already says what to do) and no rules tagged "for runs with you".
- `mockups.rs`: saving a planning reply's mockup blocks (R7a calls `save_mockups`; stripping is R5's).
- `usage.rs`: a ticket's runs and cost (`RunLogIndex` reads a run log from where it stopped), the Usage tab's answer,
  huddle teammates' spend and team usage (huddle files kept by mtime and size).
- `plan.rs`: plan % in place of dollars. A background job (`Extras::start_plan`, started from `main.rs`) asks for plan
  usage every 10 min while runs work (30 idle), reads new lines of `~/.claude/projects` transcripts every minute (5
  idle; `LogIndex`, per session and minute, last 8 days) and keeps `plan-windows.json` (5-hour and weekly windows with
  this Mac's cost per session; parts never overlap, so changing windows counts each moment once; windows open
  tickets use are kept). Every answer the usage cache gets is recorded; request paths read the cached answer only. Tickets, cards, features, huddles and schedules get their % from memory
  (`meter()`); request paths never read transcripts.
- `plan_use.rs`: "What used the 5 hours" (`GET /api/plan/sessions`). The plan's background job also keeps an index from
  Claude session to ticket or chat (`refresh_uses`), a board again only when its tickets, huddles or chats changed;
  requests answer from memory. The ids come from the ticket and chat files; only the Chat page's own logs are read, new
  lines only.
- `routes.rs`: in board mode Rust answers `/api/profiles/:p/learned...`, `POST .../find-links` (the user only; the
  owner's phone too), `GET .../tickets/:id/usage`, `GET /api/team-usage`, `GET /api/plan` and `GET /api/plan/sessions`.

Huddle agents' lessons come from R11a's `Huddles::set_learn` hook (wired in `board_mode.rs`). Checked: `tests/all/extras.rs` against Bun's
answers in `tests/fixtures/extras.json` (new answers: "Fixture tables" below), and
`test/contract/board-extras.test.ts` in board mode.

## R10: schedules, one-time jobs and automations (`src/schedules/`)

Ported from `src/schedules/scheduler.ts`, `schedule-history.ts`, `quiet.ts`, `jobs.ts`, `loops.ts`,
`src/integrations/script.ts`, `ask-claude.ts`, `ticket-text.ts`, the routes of `src/api/schedules.ts` and
`/api/automation-call`, and `taskPlaceFor`, `createFeatureTask`, `automationItem` of `board-main.ts`. `Schedules`
(`mod.rs`) is built in `rust/src/board_mode.rs`; its timers start after the runs are recovered and stop with the core.
Only the board's owner fires: the satellite starts none of its timers.
- `files.rs`: schedules, history lines, jobs, automations, their scripts and state, written like Bun's `Store` (pretty
  JSON in Bun's key order); lists kept by mtime and size (`JsonDir`). `history.rs`: the digest the list and quiet runs
  read (only what a history file gained), and its newest entries.
- `scheduler.rs`: create, change (history of edits), delete, history, run now, the tick (missed after 90 s, one
  catch-up), skip-if-running, a run as a task of its feature (a Done main ticket stays in Done: `create_feature_task`
  no longer moves it, except for a task that waits in Backlog to be started), the list's spend over 7 days, quiet checks per day and
  who paused it; `ScheduleHooks` for the run loop (a quiet schedule's prompt context, a quiet run's history line and
  its cost in `spend-days.json`).
- `jobs.rs`: create, change (the whole action), cancel, run now, the tick (late after 10 minutes, a pending restart
  holds commands), chains, `recover` before the first tick, a deleted ticket's jobs cancelled. A command runs on a
  thread of its own in its own process group (`script::run_command`); a restart waits for it.
- `reminders.rs`: the third kind of job, set in a chat of the Chat page: at its time a line in that chat and a phone alert, no
  AI. The chats and the alert (`helper/reminders.rs`) are above this crate, so `board_mode.rs` sets them as `Reminders`.
- `loops.rs`: automations: view, validate, create, change, delete, copy, test, check (first check notes what is there,
  Ask Claude first through the side call, threads into their ticket, at most 20 new tickets a check, backoff), the
  tick. `ckanban call` reaches `/api/automation-call`: Rust checks the check's token and which tools it may use, and
  the server's `outside::signin` makes the call (`Satellite::pass_call`, P2); the rate limit comes back on the grant.
  `passbook.rs` reads `automation-passes.json` (names, status, keys for scripts); masking uses the server's secrets.
- `routes.rs`: what board mode answers (`board_mode.rs` `answer_schedules`: Bun's gate, then the route on the blocking
  pool). A schedule's delete is the user's (their browser) or their own program outside the board
  (`guard::outside_board`); a schedule-delete card goes
  through `tickets::wiring::Wired::remove_schedule`.
- `pages.rs`: the paged lists of one board, and `GET /api/routines` over every board. Both use one cached index per
  board and kind; changed files are read with no lock held (`JsonDir::snapshot_unlocked`).
- `text.rs`: the pure parts, unit tested. The check-in guides are in `prompts::deps`, the automation card in
  `sessions::cards`.

Checked: `schedules.test.ts`, `jobs.test.ts`, `automations.test.ts`, `schedule-firing.test.ts`, `passes.test.ts`
(check scripts) and `mcp.test.ts` in board mode (`contract-files.txt`).

## Tests

```sh
cd rust && ~/.cargo/bin/cargo test -p ckanban-board-runloop   # one crate's unit and integration tests
cd rust && ~/.cargo/bin/cargo test                           # every crate
bun run test:contract:rust-board                       # the files in contract-files.txt, board mode on
bun run test:contract:rust-board tickets.test.ts       # any contract file in board mode, listed or not
```

The integration tests sit in the lowest crate that has what they use, as modules of one test program per crate
(`crates/<crate>/tests/all/main.rs` lists them, e.g. `crates/prompts/tests/all/prompts.rs`), so a change links one
test program per crate it touches, not one per file (45 test programs became 26, counted 2026-12-13). Run one file's
tests with `cargo test -p ckanban-board-prompts --test all prompts::`. A new test file goes in `tests/all/` with a
`mod` line in `main.rs`; only a test that sets a process-wide environment variable other tests of its crate read stays
a file of its own (`crates/base/tests/provider_fork.rs` and `crates/data/tests/shared_photos.rs` set
`CLAUDE_CONFIG_DIR`). Tests that set `TZ` share one program only with tests that set the same zone. Their fixture tables stay in `tests/fixtures/`, read
as `../../tests/fixtures/` from a crate's folder.

### Fixture tables

The answers in these tables were first written by Bun's fixture tests, which went with its server (P4). After a
deliberate change of an answer, record the new one from Rust, in `rust/`:

| Table in `tests/fixtures/` | Command |
| --- | --- |
| `runs.json` | `UPDATE_RUST_FIXTURES=1 cargo test -p ckanban-board-base --test all runs::` |
| `team.json` | `UPDATE_RUST_FIXTURES=1 cargo test -p ckanban-board-prompts --test all team::` |
| `prompts.json` | `UPDATE_PROMPT_FIXTURES=1 cargo test -p ckanban-board-prompts --test all prompts::` |
| `extras.json` | `UPDATE_RUST_FIXTURES=1 cargo test -p ckanban-board-sessions --test all extras::` |
| `sessions/*.json` | `UPDATE_RUST_FIXTURES=1 cargo test -p ckanban-board-sessions --test all sessions_` |
| `helper.json`, `helper_runner.json` | `UPDATE_RUST_FIXTURES=1 cargo test -p ckanban-board-helper --test all helper` |
| `gate.json` | `UPDATE_RUST_FIXTURES=1 cargo test -p ckanban-board-helper --test all gate::` |
| `launch_args.json` | `CKANBAN_GOLDEN_UPDATE=1 cargo test -p ckanban-board-helper --test all launch_args::` |
| `families.json` | `UPDATE_RUST_FIXTURES=1 cargo test -p ckanban-board-data --test all families::` |
| `git.json` | `UPDATE_RUST_FIXTURES=1 cargo test -p ckanban-board-git --test all git_fixtures::` |
| `runloop.json`, `quickchat.json` | `UPDATE_RUST_FIXTURES=1 cargo test -p ckanban-board-runloop --test all` |

Only the answers that differ are written, each in its place (`tests/fixtures/update.rs`), so a table nothing changed in
keeps its bytes. Read the diff before committing: every changed case should be one your change was meant to touch. A new
case is added by hand with its input and any answer (`"expect": ""`, or the table's own key), then recorded the same way.

`contract-files.txt` lists the contract test files (or `file | test name pattern`) that pass in board mode; a listed
one that fails, fails the run. Each task adds what it makes pass; the flip needs every file listed whole.
`test/contract/rust-board-mode.test.ts` covers the switch and the three fallbacks (only in this run).

## R7b: chat extras (`src/chat/`)

Ported from `src/chat/commands.ts`, `rewind.ts`, `fork.ts`, `simplify.ts`, `context-usage.ts`, the chat
parts of `src/board/board-queue.ts`, `board-rewind.ts`, `board-main.ts` and `quickchat.ts`, and the routes of
`src/api/ticket-files.ts`, `ticket-info.ts` (context), `ticket-actions.ts` (planning-command), `profiles.ts` (commands)
and `chats.ts`. Drafts, fresh chat and session, take-over and link-session came with R7a.
- `commands`: what `/` can run (built-ins, project, user and plugin skills and commands, Claude Code's bundled skills
  learned from a run's init event and kept in `<data>/claude-commands.json`, Bun's file), cached 30 s per folder;
  `parse_slash`, `slash_message`. `slash`: `RunLoop::commands` and the board's /model and /effort. The run loop's
  `chat` refuses /clear, /resume, /exit, /quit, runs /model and /effort itself and sends a known command alone
  (`slash: "local"` or `"prompt"`); the list is read before the board's choice lock is taken.
- `rewind`: hidden snapshots under `refs/ckanban/rewind/<ticket>/` taken before each message to an idle ticket
  (CKANBAN_SNAPSHOT_LIMIT_MS), the cut with a `.before-rewind` copy, Undo with `refs/ckanban/rewind-undo/`.
  `board`: `rewind_dir`, `rewind_blocked`, `begin_rewind` (one at a time, under the choice lock), `rewound`, Undo,
  Fork (`copy_ticket_before` in `runloop/branch.rs`, shared with Branch), `planning_command`; a ticket's rewind copies
  are dropped at Done and on delete, report-only with `CKANBAN_RUST_DELETE=0` (plan 5.3). `quick`: the same for a
  quick chat (the chat only) and Make ticket (board mode plugs in `make_ticket_hook`: create, link-session, back to
  Backlog, note, parent suggestion). `routes`: `commands`, `rewind`, `rewind-undo`, `fork`, `planning-command` and the
  board's `GET commands`.
- `simplify`, `context`, `extras` (`ChatExtras`): Say it simpler and the Context panel for tickets and quick chats
  (`simplified`, `simplify`, `context`), with the side calls' spend logged.
- Branch and Fork make their ticket without the start-of-work hooks (`Tickets::create_quiet`, Bun's
  `store.createTicket`), so no Planning interview starts before the copied chat is in place.
- Checked: `chat.test.ts`, `chat-session.test.ts` and `quickchat.test.ts` whole in board mode; unit tests in the
  modules. Not yet: `data-files.test.ts` waits for a huddle helper's spend (R11c).

## F1: the checks before the switch (tools removed in P4)

F1 ran every contract test in board mode (`test:contract:rust-board`), a board parity script on Bun's full mode and
the Rust board side by side, a dry run on a copy of the real data folder (`scripts/rust-board-dryrun.ts`) and the
10,000-ticket bench (`scripts/rust-trial-bench.ts`). Results: `docs/rust-port.md`, "The Rust board: ready to
switch?". Since P4 `bun run test:contract` runs every contract test against this board, the parity script checks it against
Bun's recorded answers (`test/contract/golden/board-parity.json`), and the big-board check is `bun run speedcheck`;
the dry run and the bench are in version history (fca356b2).

## The helper (P1a, P1b, `src/helper/`)

What waits on the user and how they hear of it, ported from `src/helper/` (`runner*.ts`, `core.ts`, `decide.ts`,
`waits.ts`, `messages.ts`, `settings.ts`, `summary.ts`, `notify.ts`, `channels.ts`, `push.ts`, `webpush.ts`). In board
mode Rust owns `waits.json`, `messages.json`, `helper-state.json`, `helper.json` and `push.json`, and is the only
writer of `notify.json`; every file is written in Bun's bytes, so a switch back to Bun reads them as its own.
- `watch.rs`: the stock-take at start (after the index is loaded, on a blocking thread; no session read for Done or
  Backlog tickets), then bus events mark tickets and a 1-second tick looks at them (`TransitionTracker`, a main
  ticket's steps' questions); notify_user (`POST .../tickets/:id/notify`); the logged-out alert of a board browser.
- `core.rs` (`HelperCore`): routing (helper on: to the runner; off or failing: sent directly), start-up reconcile,
  closes, opens, the 5-minute fallback, the 4-hour digest, usage limits merged, night holds, `switched`. The stores
  sit behind one lock taken per step and never across a send, Bun's interleaving.
- `runner.rs` (`HelperRunner`): wakes (a side call with the decision schema), `decide.rs`'s checks, urgent alerts and
  their reminder steps along a channel chain, summaries and the 3-hour gap, held items, failures with backoff and the
  pause message, the hello, the night question and the morning ask, the practice alert, taps, `wantsAwake` (in the
  board's keep-awake), status.
- `channels.rs` (P1b): sending. The Mac banner (`osascript`, found on PATH), or this Mac's browser when it gets
  notifications; phone push; the web address (ntfy or JSON), each as `channels.ts` builds it. It keeps Settings' last sent / last error, tells the user on this
  Mac when a device's push service drops it, and is the Mac-only notice of a plan done (`RunLoop::set_mac_only`).
- `push.rs`, `webpush.rs` (P1b): `push.json` (the VAPID keys and the devices, owner-only, read whole: a handful of
  devices) and Web Push on aws-lc-rs (already in the build for rustls): VAPID's ES256 JWT and the RFC 8291 aes128gcm
  body, checked against the RFC test vector. `NODE_TLS_REJECT_UNAUTHORIZED=0` is honoured as Bun's fetch does (the
  contract tests' self-signed fake push service).
- `notify.rs` (P1b): Settings' notifications: the view, a change (Bun's rules: a run can't, only the user), the test
  sends. ckanban no longer has Telegram: an old `telegram` part in `notify.json` is never read into the settings and
  `notify_settings::write_notify` copies it back unchanged on each save, and the old `telegram-*.json` files stay on
  disk, unused.
- `routes.rs`: `/api/messages...`, `/api/helper...`, `/api/notify...` and `/api/push...` (answered by Rust), a
  ticket's `POST .../notify`. The ticket's `seen` route stops its reminders (`Writes::set_opened`). Adding or removing
  a phone push device is the user's own (`userOnly`, in Bun too since P1b): a program that added its own address
  would get every message.

- Checked against Bun: `tests/fixtures/helper.json` (about 3,400 cases of the pure rules and two store scripts, in
  America/Los_Angeles) and `tests/fixtures/helper_runner.json` (six
  scenarios replayed step by step with a fixed clock, fake channels and fake answers; every step's files must be
  the recorded bytes). New answers: "Fixture tables" above. Known gap:
  a cut through an emoji keeps half of it in Bun and drops it in Rust (as R3 and R5). The helper's input to the model
  writes local times without the zone's long name ("GMT-0800" only); only the model reads them.

## P2: the Share menu's Publish (`src/git/publish.rs`)

`startPublish` of `src/api/context.ts`: an output file published as a claude.ai page in the background, its job in
the ticket's view (`shareJobs`, in memory) until the link is saved in `shareLinks`; publishing again updates the link.
The publishing step is a hook the server fills (the server's own `artifact publish-output`, since P3). Before P2 the
request went to the satellite, whose read-only store couldn't save the link.


## Undo a run in a plain folder (`git/run_undo.rs`, `runloop/undo.rs`)

Before a run that edits a folder without commits in place, every file the board looks at is cloned (APFS, at most 3 s,
never a byte copy) into `<parent>/.ckanban-snapshots/<board>/<ticket>-r<run>-<ms>/`; at the run's end its changes
are recorded there and in the ticket's `run-undo.json`. `GET/POST .../run-undo[/:id/undo|redo]` read and act on them
(refused while a run edits the folder, which is held meanwhile). The last 10 per folder, none older than 14 days, are
kept: pruned after each run and at daemon start.

A task's work copied into such a folder (`git/folder_copy.rs`, `copy_back`) gets the same through `BoardOps::hand_in`: one
blocking step takes the copy, copies the files in and records them on the main ticket under the task's title. Only the
files copied in are listed, so nothing others saved meanwhile is undone. No copy, no undo: the work goes in all the same.

## Review size (`git/review_size.rs`, `runloop/review_size.rs`)

After a run that may change files, a board with `reviewLimit` on (default 400 lines) measures the ticket's whole change
(lines added plus removed, lock and generated files left out) and keeps it as `changeSize`: with version history from
`diff::numstat` (the Changes tab's comparison, counts only), in a plain folder as the sum of the ticket's runs not
undone (each run's `lines` in `run-undo.json`, counted from its undo copy). Main tickets with tasks are skipped. The
view's `bigChange` compares it with the limit as it is now (`index/view.rs`); the card's chip offers to split the rest.

## A run that only waits (`runloop/waiting.rs`)

A run that ends with status `questions` but asks nothing, on a ticket (not a task, no live plan) with a follow-up set,
is only waiting for someone else: `finish` ends it as `done`, so the card doesn't say "Needs your answer" and nobody is
alerted. It stays in Review with its follow-up: no done check, and the run's own move to Done is dropped. Any sign of a
question keeps `questions`: "?", bold text, tap replies, an open form, key box or card, a tool call that asks the user,
an empty reply, or a question from an earlier run the user hasn't answered.

## Send cards (`runloop/send_cards.rs`)

Messages an AI has ready for someone else: `crates/data/src/tickets/send_cards.rs` keeps the cards, the Always OK list and the record of what went out; `crates/runloop/src/runloop/send_cards.rs` has their routes and hands the user's yes to the AI once, after the 10 seconds of Undo; `rust/src/mcp/send_cards.rs` has the tools and Claude's check right before a Slack message.
