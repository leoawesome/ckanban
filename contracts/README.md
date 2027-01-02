# contracts/

What the ckanban daemon promises to the outside world: its web API, the files it keeps in the data folder and its
command line. They were written so the Rust port could answer the same API and read and write the same files as Bun's
server; they still keep the web UI, the CLI, the MCP server and existing boards working with each other.

These documents describe the server **as it behaves today**. Where it does something odd, the document says
so (see the "Quirks" sections) instead of describing what it should do. When the behaviour changes on purpose, change
the document and the contract tests in the same commit.

## Files

| File | What it covers |
| --- | --- |
| `api.md` | Every route under `/api/`: method, path, query, body, answer, errors; grouped by feature. Also the Host/Origin rule, special headers, the event stream and the shell WebSocket. |
| `data-files.md` | Every file and folder under the data folder (`~/.claude-kanban`, or `$CKANBAN_HOME`): path, format, who writes it, an example. Says which files a port must keep byte-compatible and which are caches it may rebuild. |
| `cli.md` | Every `ckanban` command: arguments, output, exit codes, the routes it calls and the environment variables it reads. Also the `ckanban mcp` tools and the routes behind them. |
| `schemas/*.schema.json` | JSON Schema (draft 2020-12) for every saved JSON file and JSONL line in the data folder (`data-files.md`, "Schemas and checks", lists which file uses which). Unknown fields are allowed: a port must keep fields it doesn't know, except where `data-files.md` says the daemon drops them. |

The source of truth is the code: the Rust server, CLI and MCP server in `rust/` since the Rust port's P4 removed Bun's
server (`src/` before that). If a document and the code disagree, the code wins and the document is the bug. Where the
documents name a Bun file (`src/...`), it is the code as it was before P4 (`git show 4f3447eb:src/<path>`).

## Contract tests

`test/contract/` checks the contract from the outside only: it starts the daemon as its own process and then uses only
HTTP, the CLI and reading the data folder. The tests import nothing from `src/` or `web/`
(`test/contract/no-src-imports.test.ts` fails if one does). The server they start is the Rust binary
(reused or built by `bun run test`). The tests that used to run Bun's server and the
Rust one side by side (`board-parity`, `board-reads`, `board-writes`, `board-family-writes`, `mcp-parity`) now check
the server against Bun's answers and files recorded before P4 (`test/contract/golden/`, `golden.ts`).

Which of these a `bun run test --related` runs after a server change: `RUST_AREAS` in `scripts/test-plan.ts` maps a
Rust folder to the tests named for it (`rust/board/crates/runloop/src/quickchat/` runs `quickchat*.test.ts`), always with the smoke
set `board-start`, `system` and `board-reads` (the daemon starts, takes its lock, serves health, version and the board
reads). Shared or unmapped Rust changes keep the smoke set and any mapped matches. Contract helpers
select their importers, with smoke checks for shared startup. Shared AI fakes select startup, run lifecycle and
explicit users. Run `bun run test:contract` for all contracts or `bun run test --full` for all Bun tests.
After bringing in new main commits, repeat related checks even when conflicts needed resolving.

- `daemon.ts` starts a daemon: a free port, a temp data folder (`CKANBAN_HOME`), a temp `HOME`, a temp Claude config
  folder, a temp plain project folder (no git), the fake Claude from `test/fixtures/fake-claude.ts`, and stub
  `osascript`, `caffeinate`, `open` and `tailscale` commands on `PATH` (no Mac banners, no keep-awake); a test can add
  its own (`stubs`, e.g. a `gh` that records its arguments). It never touches
  the real `~/.claude-kanban` or the real repo. `DAEMON_CMD` and `CLI_CMD` at its top say what program is the server
  and the CLI; env vars `CKANBAN_CONTRACT_DAEMON` and `CKANBAN_CONTRACT_CLI` (each a JSON array of strings) override
  them, and bad JSON stops the run. The daemon gets the test's time zone (`TZ`), `CKANBAN_NO_KEYCHAIN=1` and a
  `CKANBAN_USAGE_URL` on a closed local port, so it never reaches the keychain or Anthropic.
- `speech.test.ts` checks interrupted downloads, the recording queue, cleanup and colleague access. It serves
  `speech-fixture.sh` and a tiny model on the loopback port in `CKANBAN_SPEECH_TEST_PORT`. Both have fixed checksums.
- `files.ts` reads the data files (ticket front matter, JSONL) the way `data-files.md` describes them.
- `schema.ts` checks a value against a schema in `contracts/schemas/` (the keywords those schemas use, no package);
  `schema.test.ts` checks the checker and that every schema uses only keywords it knows.
- `tickets.test.ts`: boards (create, list, read, errors, the Origin check, `ckanban profiles`); tickets over HTTP and
  the CLI (create, read, update, move between columns and to another board, list, delete, validation errors); the
  ticket chat (a message starts a run on the fake Claude; the conversation, the run log and `activity.jsonl` read back);
  comments and `comments.jsonl`.
- `board-families.test.ts`: a main ticket's run (the fake Claude in `call` mode, only for prompts with
  `FAKE_CALL_MATCH`) adds tool tickets; the second starts only after its dependency is done; the tool and main
  `ticket.md` fields (plan, results), `/family`, `/family-view`, the family card, `POST .../plan`; the feature status
  (`status.json` against its schema, `status.md`, who may update it, notes, errors); partOf, sub-features, groups,
  gather and deleting a feature's top ticket.
- `board-items.test.ts`: tags (normalized, limits), attachments (upload, serve, info, refusals, size limit, removed
  with the ticket), ticket links from `ai` comments, card order, pin and Done, the list scopes,
  `/api/tickets`, `/api/inbox` with snooze, and the event stream's `ticket.updated` / `ticket.deleted`.
- `board-cards.test.ts`: card routes (user-only refusals, squad and teammate answers saved), `seen`, follow-up set
  and stop, `own-work` refusals, Done paging (offset, cursor, `doneHead`, `scope=list` with `next`) on a board with 45
  Done tickets, board PATCH (`profile.json`) and DELETE.
- `waits-for.test.ts`: follow-ups that name what they wait for: a restart, another ticket (Done, blocked, deleted, two that
  wait for each other), a pull request (a stand-in `gh`), their set time, and what the wake prompt says.
- `schedules.test.ts`: create, list, pause, resume, history and delete a schedule, its `<id>.json` and
  `<id>.history.jsonl`, validation errors.
- `usage.test.ts`: `GET /api/usage` against a local fake of Anthropic's endpoint (first call, cache hits counted on
  the fake, `fresh=1`, the one-call-a-minute gap, Anthropic failing with and without saved numbers, a 429, no
  credentials) and `GET /api/spend` (an empty board; runs, side calls, huddle agents, quick chats and the helper).
- `claude-accounts.test.ts`: several Claude accounts with stand-in config folders: the list, sign-in and Remove (the
  shared folder stays untouched), the move at a limit and back after the reset, both full, "Switch by itself" off, a
  signed-out second account, a visitor, a meeting, a quick chat, a small job and a run with the user's own Chrome.
- `callers.test.ts`: a board run (the fake Claude in `call` mode, calling the API without the run header) gets 403 on
  user-only routes while a program outside the board may delete a schedule; behind a front server its internal port
  refuses requests without the secret; the event stream delivers events while it stays open; the terminal's WebSocket.
- `practice-board.test.ts`: `bun run practice-board` (`scripts/practice-board.ts`) starts its scenes in a folder of its own
  and leaves nothing behind after a stop or a kill -9.
- `connections.test.ts`: MCP servers in the Connections window: add, read settings, edit, recheck, sign-in errors and
  remove a user-wide server (against `fake-claude-mcp.ts`, a fake of `claude mcp`), a board-only tool and its
  `board-tools.json` (owner-only), moving it to all projects and back, validation, the missing user check (a quirk);
  registering `ckanban mcp` with Codex and Claude Code.
- `remote.test.ts`: phone access: `GET /api/remote` off and saved-but-off, the refusals of `POST /api/remote`, and the
  phone access listener's checks (off, Host, Tailscale login, Origin, its header, the user check, the known hole as a
  quirk). It writes `remote.json` itself and never lets the daemon run Tailscale (the daemon prefers the Tailscale
  app's own binary over the PATH stub). `phone.ts` makes requests as the owner's phone.
- `passes.test.ts`: passes (user only, so made from the phone listener): keys for automations and for one board,
  `automation-passes.json` (owner-only), replace, remove, an online service that can't be signed in to, the sign-in
  callback; the ask_keys box (`key-cards`) and the next run getting the key as an environment variable; saved values
  masked in every answer and in comments; check scripts (`loops/test`, `automation-call`); `backup_file` through
  `ckanban mcp` and `.key-backups`; bug reports through a stub `gh`.
- `connect-box.test.ts`: the ask_connection box in a ticket chat (`connect-cards`): user only, answered once, and the
  next run's message saying the service is connected or skipped.
- `quickchat-boxes.test.ts`: the key box and Connect box in a quick chat (`chats/:cid/key-cards`, `connect-cards`): user
  only, never a chat saved by the removed Telegram front desk, answered once, the answer kept on the chat, and the
  chat's next run with the key in its environment; `ask_keys` through `ckanban mcp` in a quick chat.
- `mcp.test.ts`: `ckanban mcp` started as its own program (`mcp.ts`; `MCP_CMD` is the contract CLI plus `mcp`, and
  `CKANBAN_CONTRACT_MCP`, a JSON array, overrides it): the handshake and JSON-RPC errors, `tools/list` against the
  "Tool arguments" table in `cli.md` (names, order, argument names, types, required, enums, read-only hints), and calls
  into every tool group, checking the answer and its effect over HTTP. Calls "in a run" set `CKANBAN_TICKET` like the
  board does, to reach the run-only tools and the refusals a run gets. The daemon's `gh` is a stub that is never logged
  in, so `report_bug` never reaches GitHub.
- `runs.ts` helps the run tests: per-ticket fake Claude scripts (`FAKE_SCRIPT_DIR` in `test/fixtures/fake-claude.ts`:
  a ticket whose text holds `[fake:<name>]` follows `<name>.json`, one step per run: files, shell commands, outputs,
  board calls with the run header, a wait for a gate file, a mode, a status, a summary, a PR link), the event stream
  and waits. `daemon.ts` can also `kill` the server and `respawn` it on the same data folder (what launchd does).
- `runs-life.test.ts`: a plain folder board: which column moves start a run (Ready, In Progress, Planning) and which
  don't; the CKANBAN_RESULT line (done, blocked, questions as `needs_input`, no line, a failed run, a PR link);
  `activity.jsonl` and the event stream; resume after a message; Stop and a move back to Backlog; a message while the
  run works; a usage-limit wait and continue; a follow-up run now; `outputs/`; land on a plain folder.
- `runs-git.test.ts`: a temp git repo with a temp bare remote, and one without a remote: a ticket's own copy and
  branch, `diff`; a main ticket's run creates a tool ticket that starts from the main copy, commits and calls
  `merge-into-main` (and its refusals); `land` pushes and opens one pull request through a stub `gh`, or merges into
  the project folder without a remote; PR routes (`pr/refresh`, `pr/merge`, `check-pr`); `find-files`, `file`;
  `version-history`; `branch`.
- `board-files.test.ts`: boards and tickets seeded as files before the daemon starts (no run, so it also runs on the
  Rust board): a ticket's `outputs` (list, serve, download, Show in Finder, Copy file, the board-run refusal),
  `find-files` and `file` (and paths that leave their folder), `diff` for a copy, a main ticket, a ticket in the folder
  itself and a plain folder; the board's `files`, `file`, `open-file`; `detect-setup`; `version-history`.
- `runs-control.test.ts`: queued messages (send, edit, delete); fresh chat, fresh session, take-over, link-session;
  an old saved spending cap ignored (the run is never stopped at it); a stalled run and `stall` restart (about a minute: the stall time is whole
  minutes); a device let go at a run's end; `activity` paging; the ticket's `/usage`.
- `runs-restart.test.ts`: `POST /api/restart` waits for a quiet moment without holding a new ticket (it starts and
  runs), merges requests, and exits once the last run ends; with the quiet wait shortened
  (`CKANBAN_RESTART_QUIET_MAX_MS`) the backstop holds new runs until the active one ends, then the daemon exits and the
  held ticket runs after the next start; `POST /api/restart/now` refuses a non-user caller; a daemon stopped mid-run resumes a work run in its session, a follow-up
  wake as a follow-up, and wakes a main ticket from its saved events; a sign-in window goes on after the daemon is killed,
  and an ordinary restart waits until it is over.
- `mcp-parity.test.ts`: two `ckanban mcp` servers against one daemon; the first must give Bun's recorded answers
  (`golden/mcp-parity.json`) and the second the same as the first: `initialize`, `tools/list`, and about 100 calls
  across every group, in and outside a run, refusals and argument errors included (ids and times masked).
- `data-files.test.ts`: after a mix of actions (tickets, chats, side calls, schedules, jobs, automations, quick
  chats, huddles, settings, plan usage), every file in the data folder matches a path listed in `data-files.md`, and
  every saved file with a schema matches it and is written in its documented style. User-only actions go through the
  phone access listener (`remote.json` seeded as on); `FAKE_SIDE_JSON` lets the fake Claude answer side calls.
- `cli-support.ts`: the CLI sandbox (temp `HOME`, `CKANBAN_HOME`, Claude and Codex config folders; stub `launchctl`,
  `open`, `claude`, `osascript`, `tailscale` first on a `PATH` of only `/usr/bin:/bin` besides; each stub logs its
  calls) and a fake board server that records every request (method, path, headers, body) and answers as a test says.
  `contractBlock()` reads a fenced block from `cli.md`, so tests compare output with the contract's own text.
- `cli-daemon.test.ts`: usage text, version, `install` (the plist byte for byte, the `launchctl` calls, bootstrap
  failing), `restart` (each answer, `--now`, not installed, kickstart failing), `uninstall`, `open`, `update` from
  source, `remote status`, `mcp install|uninstall|status` (the `claude` calls, the Codex `config.toml` block), usage
  errors of `artifact` and `browser-mcp`, and `start`. Tests that reach `launchctl` first check that `PATH` finds the stub.
- `cli-board.test.ts`: against the fake board: picking the board, the read-only rule in runs, `ticket chat|comment|stop|
  delete|setup|take-device|release-device|report-bug`, the routes, query strings and bodies of `list|show|create|update`,
  argument errors, HTTP errors and identity headers, `call`, and the stdio `ckanban mcp` protocol (the tool list
  against `cli.md` section 6).
- `open-form.test.ts`: an open questions form when another ticket, the own main ticket or the user writes into the chat.
- `chat.test.ts`: the ticket chat beyond one message: questions forms (the `ask_questions` tool and the older
  `<ckanban-questions>` block, a broken block), answers (one run for the same answer twice), Close question, proposals
  (`propose_ticket`) and Apply, follow-up work, mockup blocks saved to `outputs/mockups`, a message that steers a working
  run, `draft` events, the `/` commands (list, `/model`, `/effort`, refused ones, a project command) and the Planning
  chat's tool limits. The fake Claude's `FAKE_PLAN_FILE` makes a turn call tools or add text when its message holds a
  marker.
- `chat-session.test.ts`: conversation paging, tool, agent and workflow details, simplify
  (`FAKE_SIDE_JSON`), context, the usage summary, rewind with its preview and undo, and fork (`FAKE_UUIDS` gives the
  fake Claude's transcript lines uuids, as the real CLI's).
- `quickchat.test.ts`: every quick chat route (start, list pages, read, reply, rename, context, stop, make ticket,
  conversation, simplify, rewind, undo, fork, delete), its user-only checks, `chat.draft`, `chat.updated` and
  `chat.activity` events and its files; chat search and read and who may reach which chat.
- `huddle.test.ts`: teammates and squads (files byte for byte, scopes, refusals), a huddle from a roster and from a
  squad, posts by the user, a helper and @main, findings, hand-ins (reject, accept into the plain folder), close and
  its summary, the budget stop, resume, and `huddle.*` events (tokens never leave `huddles/<id>.json`).
- `helper.test.ts`: what waits on the user (inbox, cards, the webhook send), notify settings and `notify.json`, the
  helper's status, settings and feedback, messages pages and buttons, a ticket's own notify, phone push against a
  local https fake push service, and an old Telegram part in `notify.json` (loaded, never shown or used, kept in the
  file; the Telegram routes are gone). Nothing reaches a real service.
- `huddle-team.test.ts`: brief, status, adding participants, mode, stop and restart one, invite, seen, close request,
  learnings, user-requested huddles (fake Claude in `call` mode), `learned` and `/api/team-usage`.
- `memory.test.ts`: the move of older notes into the shared memory at start, the `/memory` routes with Undo, which rules
  and titles reach a ticket's run, a visitor, a meeting seat and a floating chat, opening a fact or a file of Claude's own
  memory (never changed), and who may change the memory.

Run them with `bun test test/contract` (each file starts its own daemon, about half a second); `bun run test --full` runs them
with everything else.

To test another server: build it and run
`CKANBAN_CONTRACT_DAEMON='["/path/to/server","dev"]' bun test test/contract` (add `CKANBAN_CONTRACT_CLI` if the CLI
moves too, and `CKANBAN_CONTRACT_MCP` for the MCP server). The server must take its port from `CKANBAN_PORT`, its data folder from `CKANBAN_HOME`, the Claude
program from `CKANBAN_CLAUDE_BIN`, the Claude config folder from `CLAUDE_CONFIG_DIR`, and honour `CKANBAN_USAGE_URL`,
`CKANBAN_NO_KEYCHAIN` (see "Plan usage" in `api.md`) and
`CKANBAN_TICK_MS` (the period of the timers that fire schedules, jobs, automations and follow-ups; see "Work the board
starts by itself" in `api.md`).

`bun run test:contract` runs only the contract tests (after building the Rust server).
