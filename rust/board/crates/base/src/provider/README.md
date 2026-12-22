# provider

The layer between the board and the AI that works its tickets: Claude Code (`claude/`), Codex (`codex/`, runs and
setup; its plan usage meter is `codex/usage.rs`), Gemini (`gemini/`) and Grok (`grok/`), the last two dialects of the
shared ACP provider `acp/`. Codex, Gemini, Grok and ACP live in the crate `ckanban-board-ais`
(`rust/board/crates/ais/src/provider/`), above this one, so a change to them rebuilds only that crate and the top one;
the code here that picks by id reaches them through the AI table `registry.rs` (per id: make its provider, its history
reader, its text rules, find its program), which `ckanban_board::provider::install_ais` fills once at the start of the
program's `main`. Until then (and in the unit tests of the board crates below the top one) the board has Claude only.
The board knows four ids, `claude`, `codex`, `gemini` and `grok` (`PROVIDER_IDS`). Ticket runs pick theirs from `Providers`
(`RunLoop::providers`, the registry) by the ticket's resolved id (`RunLoop::run_provider`); everything that stays
Claude uses `RunLoop::provider` (`Arc<dyn Provider>`). Users see no difference: the Claude provider gives
exactly the command line, environment and events the board used before (pinned by `test/contract/launch-golden.test.ts`
and `rust/board/crates/helper/tests/all/launch_args.rs`).

## The pieces (`mod.rs`)

1. **Setup**: `setup()` finds the tool and says what it knows (signed in, plan, default model, models);
   `setup_hint(error)` turns "not installed / signed out" failures into plain words.
2. **Runs**: `start(RunSetup, RunWatch) -> RunHandle` starts a run in a conversation (`Conversation::New` or
   `Resume`, ids opaque to the board); `fork(from, cwd)` copies a conversation; `open_elsewhere` says it is open in a
   terminal; `discard` deletes a fork. The `RunHandle` (`run.rs`) is the same for every provider: `send` (a message mid-run), `stop`,
   `stop_task` (one background task), `keep_waiting`, `end_when_idle`, `wait`. Permission asks are the provider's own
   business (Claude answers its control requests in `claude/runner.rs`).
3. **Run events**: a run reports events in the board's run-log format (`activity.jsonl`, the `activity` bus event,
   the card's live line): Claude's stream-json shapes (`system`/`init`, `assistant` with content blocks, `user` with
   tool results, `stream_event` deltas, `result`). Claude passes them through; another provider translates its own
   into them. The board's decisions read them through the provider: `final_text`, `turn_texts`,
   `conversation_started`, `conversation_id`, `message_spend` (`Spend::Usd` or `Spend::Plan` %), `cap_reached`,
   `limit` (`LimitHit` with an optional reset time), `transient_error`, `conversation_missing`.
4. **Board tools and identity**: `RunSetup::tools` (`BoardTools`: the board's own `ckanban mcp` plus its other
   servers) and `RunSetup::identity` (`Identity`: `CKANBAN_TICKET`, `CKANBAN_OUTPUT_DIR`, ...). The board's MCP
   server trusts the identity variables, so every provider must hand them to the server it starts.
5. **Chat history** (`history.rs`): `history()` (`ChatHistory`): `transcript(id)` finds a conversation's file and
   `files(folder)` gives a `HistoryFiles` for the conversations folder, which the shared code in `sessions/` (parse
   cache, card summaries, watcher and change feed, chat routes, chat search) and the huddle viewer use for everything
   they read: finding conversations (`scan`, `changed` for the change feed), a `HistoryReader` that turns one file into
   the common chat format (`Parsed`) as it grows (the cache feeds it only the bytes the file gained, off the request
   path), what sits next to a conversation (`side_version`, `merge_key`, `merge`: Claude's sub-agents and workflows),
   one tool call (`tool_detail`, `tool_outputs`), a workflow's script and helper agents, the sessions started in a
   folder (`recent`) and a huddle helper's steps (`helper_steps`). `history.rs` documents the common format and how
   Codex's items (userMessage, agentMessage, reasoning, commandExecution, fileChange, mcpToolCall) fit it; no
   Claude-only key is required. Claude's side is `claude/history/` (`parser.rs`, `subagents.rs`, `workflows.rs`,
   `tooldetail.rs`, `huddle.rs`, `files.rs`); `claude/prices.rs` has Claude's list prices. Codex's is
   `codex/history/` (`parser.rs`, `files.rs`); its sub-agents, workflows and huddle steps answer empty.
6. **Side calls**: `side_call(SideCallInput)`: one short answer outside any conversation. Claude's is `claude -p`
   (`claude/side_call.rs`); Codex, Gemini and Grok make one short read-only run with no tools in a new conversation
   (`side_run.rs`: a `json_schema` call is asked for the JSON in words and the answer cut down to it; nothing priced).
   Alerts and Small jobs don't use that run: Codex and Grok have locked calls of their own (`routines/`), Gemini has none.
   A new one names its `job` ("alerts" or "small"): the teammate that has it makes the call (`team/jobs.rs`).
7. **Text cleaning** (`clean.rs`): `text_rules()` (`TextRules`: a list of `Rule`s) takes the AI's own commands out of
   its words, such as Codex's `::browser-complete{title="X"}` (its browser plugin's command for the Codex desktop app),
   which becomes the note "Browser step ended: X"; another `::name{...}` line of Codex's is hidden. Every AI declares
   its rules on purpose (Claude, Gemini and Grok: none; an ACP agent through `Dialect::text_rules`), and
   `clean::rules_for(id)` gives them to code that knows only the id. Cleaning happens where text is read, per message
   and only when it holds `::`, so old chat files and run logs look right without being rewritten: the translators
   (`codex/translate.rs`, `acp/translate.rs`: the message's `assistant` event without the command, a `system`/`ai_note`
   event per note, which the card's live line shows; Codex also holds back a streamed line that may be a command, so
   the draft never shows it), every chat reader (`claude/history/parser.rs` with its empty rules or the run log's AI,
   `codex/history/parser.rs`, `gemini/history.rs`, `grok/history.rs`: a note is a `board` row, the chat's small
   centred note), the run-log chat (`sessions/log_chat.rs` picks the rules from the run's `init`) and the answers
   (`final_text`, `turn_texts`, the `result`): a message of nothing but commands is never a run's answer. The shared
   test `leak_tests.rs` checks every id in `PROVIDER_IDS`.
8. **Plan usage** (optional, default none): `usage()` is the kept plan usage `GET /api/providers` serves (never starts
   a process on a request); `watch_usage()` starts keeping it fresh (board start, `Providers::watch_usage`). Codex
   (`codex/usage.rs`): kept from its runs' `account/rateLimits/updated` reports, else polled with
   `account/rateLimits/read` every 5 minutes while signed in (every 30 while missing, signed out or on an API key);
   its `limit()` takes the reset time from the full window. Gemini and Grok (`acp/usage.rs`): a background poll of
   the dialect's usage command (`agy usage --json`, `grok usage --json`, `Dialect::usage_args`/`read_usage`) every 5
   minutes while it answers with a plan (every 30 when it fails, is signed out or missing), plus one poll at once when
   a run hits the limit. Claude's meter stays `/api/usage`.

## What goes through it

Every run the board starts: ticket runs (work runs, chats and Planning chats, main tickets, tool ticket steps,
done-check and stall resumes, retries, Stop, messages sent mid-run, stopping one background task, Keep waiting, the
take-over check), quick chats (`quickchat/`), huddle helpers (`huddles/agents.rs`),
ask_ticket (`runloop/ask.rs`: a Claude target with `fork`, `start`, then `discard` of the copy; a Codex, Gemini or
Grok target with a fresh Claude run that reads its chat through the board's tools, see `Identity::ask`), and every side call (naming, linker,
learner, helper, Say it simpler, Help me understand, Ask Claude first: `extras::side_caller()`). The health check uses
`setup()`. Board code finds a conversation's transcript with `history().transcript(id)`, and the chat view, cards,
search and huddle viewer read conversations through `chat_files()`. `for_bin`/`from_env` and `chat_files` in `mod.rs`
are the places that pick the provider.

**The board's helpers** (Settings, AI, "The board's helpers"): the board settings `huddleProvider`
and `helperProvider` (`HELPER_AI_KEYS`, read with `board_pick`; missing or null: Claude) pick the AI of its huddle
helpers (`huddles/agents.rs`: the participant saves it as `provider` and keeps it once its conversation started; an
AI that picks its own ids has its id saved as the participant's `sessionId` at `init`) and its side calls (`extras::side_caller`: by `SideCallInput::board`; a call without a board or a teammate stays Claude). Codex alerts and Small jobs use `routines::codex_job` with a confirmed isolated temporary thread and no command environment. Only explanations with a project folder may request bounded text reads through `read_project_file`. Grok's go
through `routines::grok_job` (`routines/grok.rs`), which has two locks. Grok starts in a private empty home with every
tool, hook, plugin, memory and account connection off, and the macOS wall `routines/wall.sb` stops commands, writes and
reads outside that home even if a tool came back. Before any outside text it asks one made-up question and reads the
tool sets Grok logged: all must be empty, or the job stops with a plain reason. The log is checked again for the real
answer. A project explanation asks for files with `FILE:` lines that the board reads through `routines/project.rs`.
Gemini has no locked call (its `manage_task` tool can't be removed), so `outside_refusal` and `pick_refusal` keep it
off. A refused or failed job never moves to another AI. A huddle helper on another AI has no steps in its session view yet (`stepsNote`). Another AI uses the board's model and effort for it (`board_model`).

`RunSetup` covers what those runs differ in: `planning`, `no_edit`, `no_commands` (ask_ticket: read only),
`tools: None` (ask_ticket's fork: no tool servers), `narrow` (ask_ticket's chat reader: only some
built-in tools, only the board's servers, more denied tools, provider settings), `keep_open_ms` (a huddle helper in
monitor mode), `Identity::quick_chat`, and `Identity::ask` (`CKANBAN_ASK=<board>/<target>/<secret>`: ask_ticket's
reader of a non-Claude chat; its board tools list only search_chat, read_chat, get_ticket and get_family, and the
daemon's gate, `runloop::ask::ask_gate`, lets a request with the pass only read that one ticket, while its run lives).

`guest` (every chat guest, `guest.rs`; Leo, 2026-12-16): a guest is a full teammate and runs as its AI would run as
the ticket's own AI. Its `RunSetup` is the ticket's own (`runloop::guest::guest_setup` over `run_setup`): the same
limits by column (`planning` in Planning and Backlog, `no_edit` on a main ticket), the board's tool servers (the user's
own load as in any run), the board's saved keys and settings, and each provider gives it the same rights, sandbox
setting and network as that run (Claude: bypass permissions; Codex: its full-access or outputs sandbox; Gemini and
Grok: the same `Rights`). Only board browsers and Claude in Chrome stay out (they wait in the board's line for a
browser, which a guest's pass can't use). On top, two rules:

- Never saves to version history and never pushes, on every AI: `guest::run_env` adds git settings from the
  environment (`GIT_CONFIG_COUNT`: `core.hooksPath` = `<data folder>/guest-hooks`, whose `reference-transaction` hook
  refuses a change to a branch, the stash or HEAD, and a tag unless a remote branch already has its commit, in any
  repository that has a branch (so `git clone`, `git init` and `git fetch` work), and whose `pre-push`
  hook refuses every push; `url.a-chat-guest-cant-push::.pushInsteadOf` sends every push address, `--no-verify`
  included, to a transport git doesn't have). Claude also gets `guest::claude_denied` in `--disallowedTools`; Gemini's
  permission asks are answered by `acp::rpc::answer_as` (`guest::refused_command`: git saves and pushes, git setting
  switches, `git send-pack`, `gh pr create`, `gh pr merge`, `gh release create`), so a Gemini or Grok guest starts without the
  skip-permissions switch and gets "allow once" answers; Grok asks only before edits, so for its commands the hooks
  hold. Codex has the hooks only. `git -c core.hooksPath=...`, `GIT_CONFIG_COUNT=0` or a remote with its own `pushurl`
  plus `--no-verify`, `git send-pack` on Codex and Grok, and a commit kept under `refs/remotes` slip past; the guest run's check of HEAD after its turn reports a save.
- Its board tools touch only its own ticket: `Identity::ask` (the Ask pass, as ask_ticket's reader), the daemon
  refusing a request without the pass from a program a guest started (`rust/src/guard.rs` `from_guest`), and the
  `ckanban` command refusing a guest.

A Grok guest keeps its conversation in a Grok home of its own in its ticket's folder (`guest-grok`, about 15 MB, with
the shared sign-in; `Dialect::guest_env`), so the user's Grok settings don't apply to it.

## Which AI works a ticket

Data: the ticket's `provider` ("claude" | "codex", missing = inherit) and `conversationProvider` (written by the run
that starts its first conversation, a Planning chat included); the board's `provider`, `codexModel`, `codexEffort`;
`taskModels` rows' optional `provider` (who does a new task: `tickets/task_who.rs`). `Tickets::provider_of` (`tickets/writer.rs`) resolves: the conversation's AI
(`conversation_provider`: the field, else Claude when a conversation started before it existed), else the ticket's
own, else `inherited_provider`: the kind's `taskModels` row (tool tickets), the main ticket's, the board's, Claude
(`resolve_provider`). A tool ticket gets its resolved id written at creation (`tickets/routes.rs`, with its model and
effort from its teammate, `tickets/task_who.rs`). A change once a conversation exists hands the ticket off (`runloop/handoff.rs`: a new chat whose first prompt
carries a summary built from the ticket, the old chat kept in `earlierSessions`; `POST .../handoff` and PATCH).
Models and efforts are checked per AI (`norm::valid_model_for`, `valid_effort_for`). A run of an id `Providers` lacks
ends `failed` with `not_available`'s words. A new conversation's id as the provider reports it (`conversation_id`) is
saved as the ticket's `sessionId` at the first event that names it, when it differs from the board's.

`history(id)`, `transcript(id, conversation)` and `chat_files(id, folder)` pick chat history per AI. The board's
session cache and change feed read every AI's folder at once (`all_chat_files`: `history::Combined` of Claude's
projects folder, Codex's `~/.codex/sessions`, Gemini's brain folder and Grok's projects folder), so a ticket's chat, card and search come from whichever folder holds
its conversation id. Codex's reader is `codex/history/` (rollout files, found by thread id from the day folder the
UUIDv7 id names; never a walk of the whole sessions tree).

`GET /api/providers` (`catalog.rs`): per AI `{id, name, installed, signedIn, account, plan, models[{id, label,
efforts, default}], capabilities, usage}`, probed with `setup()` at start and kept (refreshed in the background after
5 minutes).

## Claude-only features (`Capabilities`)

Some board features read or drive Claude Code's own files and commands and stay outside the interface; each is marked
`// Claude-only:` in the code and has a flag in `Provider::capabilities()`, so a provider without it can have it
hidden: the Context panel (`chat/context.rs`), Rewind and Fork from here of quick chats (`chat/quick.rs`), open in a terminal (`browsers/terminals.rs`, the terminal command lines), the
Connections and Agents settings and Claude's sign-in (`src/outside/mcp`, `src/outside/agents_admin.rs`,
`src/outside/claude_signin.rs`), the plan meter (`extras/plan.rs`, `extras/usage.rs`, core's usage check), the
artifact helper (`src/artifact.rs`) and the `/` menu (`chat/commands.rs`). These reach Claude's files through
`claude::history::files`. The workflow spend of a run (`runloop/once.rs`: Claude Code's Workflow tool writes its
helpers' transcripts next to the session) reads `claude::history::workflows` and is Claude-only too.

Two flags describe what a provider reports or brings rather than Claude-only code: `context_total` (it reports the
tokens a conversation uses and its window size, so the board can show "X of N tokens" without the Context panel's
breakdown) and `browser` (it has its own browser or computer use that runs can use, such as Claude in Chrome; the
board's own browser tool servers reach every AI either way). Claude has both. Codex and the ACP providers have
`context_total`: their translators write a `system`/`context_usage` event (`used`, `window`, `session_id`) into the run
log (Codex `thread/tokenUsage/updated`, agy `usage_update`, Grok the prompt answer's `_meta.totalTokens` against the
model's `_meta.totalContextTokens` from `session/new`), and `chat/context.rs` (`reported_from_log`) serves the latest as
a Context result with no categories.
`browser` stays off for the other AIs after a live check on 11 Dec 2026 (codex-cli 0.174, agy 1.5.28, grok 2.0.15),
each asked in a board-style run to open example.com: Codex's browser plugin (`cua_repl`) answered "The browser access
host is unavailable" for both backends (`chrome` needs the ChatGPT extension in the user's Chrome, `iab` the Codex
desktop app); `agy acp` and `agy -p` offer no browser tools at all (agy's browser lives in the Antigravity app);
Grok has only `web_fetch`/`web_search` (it read the page). If Codex's `chrome` backend is turned on later, it drives
the user's own Chrome, the one Claude in Chrome uses: its runs take the device named `chrome` first (the prompt's
own-browser line says so).
Board runs of Codex switch its own `browser`, `computer-use` and `unified-computer-use` plugins (`@openai-bundled`) off
with `-c plugins.<id>.enabled=false` (`codex/runner.rs`, `plugins_off`), so they no longer fail or write
`::browser-complete{...}` into the chat; the user's `~/.codex/config.toml` and the board's tool servers stay as they are.

Rewind, Fork from here and Branch of tickets go by the ticket's AI. `rewind` (Rewind and Fork from here) and `branch`
(Branch) say what it can. Claude's session file is cut and copied by the board (`chat/rewind.rs`, `runloop/branch.rs`),
as before. Another AI copies its own conversation (`Provider::copy_conversation`): Codex with `thread/fork` (with
`beforeTurnId` to stop before a turn: Rewind switches the ticket to that copy and Undo switches back, since its
original stays as it was; the history reader marks the message that started each turn with `rewind` and `turnId`, and
reads a copy's `history_base` from its original's rollout), Gemini with `session/fork` and Grok with
`_x.ai/session/fork` (whole conversations only, so `branch` but no `rewind`). Where a copy doesn't show the earlier
messages in its own chat (`Provider::copy_chat`: Gemini never, Grok only after its first answer), the new ticket keeps
the original as a `copied` earlier session that the chat shows above its own. The folder's files come back from the
board's own snapshots for every AI.

The old paths `runs::runner`, `runs::claude` and `runs::side_call::SideCaller` still lead to the Claude code, for the
launch tests that name them; board code doesn't use them.

## Versions, updates and new models

- `tools.rs` (`AiTools`, one per daemon) checks the installed and newest versions in the background and updates a tool
  on the user's click (`/api/ai-tools`). Every runner first waits in `tools::ready(id)`, so no run starts while an npm
  or Homebrew copy's files are replaced. A new provider needs its source of versions in `latest_version`.
- `claude/models.rs` reads Claude's models from Claude Code and keeps the last good list; `catalog.rs` gives it to every
  picker. `new_models.rs` remembers when each model was first seen, for the "New" badge.

## Adding a provider

Make a folder in the AI crate (`rust/board/crates/ais/src/provider/`, next to `codex/`) with a type that implements
`Provider`, and add its row to `AIS` in that crate's `lib.rs` (the AI table, `registry.rs`): runs of tickets whose resolved `provider` is its id then use it, and `/api/providers`
lists its `setup()`. Keep the shared types free of the new provider's own terms; a feature it lacks is ignored (`Features`).

What every new AI must implement:
1. Its id in `PROVIDER_IDS` and `provider_name`, and its row in `AIS` (`crates/ais/src/lib.rs`: provider, history
   reader, text rules, finding its program), which `Providers::new`, `history`, `all_chat_files`, `clean::rules_for`
   and `terminal.rs` read.
2. `Provider` in full: setup, runs (`start` with the board's tools and identity), its run events in the board's
   run-log shapes (a translator, like `codex/translate.rs` or an ACP `Dialect`), the answer readers (`final_text`,
   `turn_texts`, `limit`, `transient_error`, ...), chat history (`history()`, a `HistoryFiles` and its reader, its
   `AIS` row) and `side_call`.
3. Its text cleaning entry: `text_rules()` (or `Dialect::text_rules`) and its `AIS` row's `text_rules`, even when it
   writes no commands of its own (`TextRules::none`); its translator and history reader run each message through it.
4. Its samples in the shared test `leak_tests.rs` (`samples`): its live events through its translator and one stored
   conversation, holding each command its rules name. Without the entry or the samples the test fails.
5. Its `Capabilities` flags and its own fake for tests (`test/fixtures/`), never the Mac's real program.

Codex (`codex/`, see its `mod.rs` for the files): one `codex app-server` per run (own process group), started with
`run::spawn_run` so the board gets the usual `RunHandle`. `start` sends `initialize`, `account/read` (signed out: the
run ends at once with `runner::NOT_SIGNED_IN`, which `setup_hint` turns into "Run `codex login`..."), `thread/start`
(or `thread/resume` for `Conversation::Resume`; Codex picks a new thread's id and the synthetic `init` event reports
it), then `turn/start` with the first message. A thread a terminal's `codex resume` just had open stays locked by
Codex's shared background server for about a minute ("already has an active writer"): the run asks again every 3 s
for up to 2 minutes with a live line saying why, then ends with `runner::HELD_ELSEWHERE`, and `held_elsewhere` makes
the board keep the messages queued for the next run. `send` becomes `turn/steer` while a turn runs, else a new `turn/start`;
`stop` is `turn/interrupt`, then input closed, then the group killed, and the shell commands Codex left (they live in
groups of their own) are swept from its process tree listed at the stop, plus every process tagged with the run's
`CKANBAN_CODEX_RUN` (a background job whose shell is gone; macOS hides system programs' environment, so those are
found only through the tree). Notifications become run events
(`translate.rs` has the table); every request Codex sends is answered at once (`rpc::answer`). Rights: work runs
`approvalPolicy: never` + `sandbox: danger-full-access` (as Claude bypasses permissions); Planning chats and main
tickets `workspace-write` with the outputs folder as Codex's folder (always writable in Codex) and nothing else writable
(the project folder named in their instructions); read-only answers `read-only`; sent again on every resume and turn. Board tools: `thread/start.config.mcp_servers`,
the board's own as `ckanban` (replacing a same-name server of the user's `~/.codex/config.toml`) with the identity in
its `env`; the board's other servers get their own `env` and the daemon's `CKANBAN_*` settings, never the identity.
The run's own environment keeps the identity, so its shell commands (the `ckanban` CLI) know the run, as in Claude.
`setup()` asks a short app-server for `account/read` and `model/list` (`Setup::model_choices`, `ultra` left out).
`POST /api/providers/refresh` is "Check again". Tests: `crates/ais/tests/all/codex_fake.rs` with `test/fixtures/fake-codex.ts`;
contract daemons get the fake as `CKANBAN_CODEX_BIN`, never the Mac's real Codex.

ACP agents (`acp/`, see its `mod.rs` for the files): one shared provider, `AcpProvider`, for any agent that speaks the
Agent Client Protocol over stdio, with what each does its own way in a `Dialect` (program and command line, setup,
model ids, tool names as Claude's, limit and passing-error words, a lost session's words, history). One agent process
per run (own process group, `run::spawn_run`): `initialize` → `authenticate` when the dialect names a method
(`Dialect::auth_method`: Grok's cached sign-in) → `session/new` (the agent picks the session id; the `init`
event reports it and the board saves it) or `session/resume` (falling back to `session/load` once, its replay left
out) → `session/set_model` every run (agy forgets the model on resume) → `session/prompt`, the board's instructions
after the first message inside a `<ckanban-context>` block (an ACP agent takes no system prompt). A prompt is a turn;
ACP can't add to a running one, so a message sent mid-run waits and is the next prompt. Stop: `session/cancel` (the
prompt answers `cancelled`), then input closed and the group killed after 5 s, with Codex's sweep of leftover commands
(`RUN_TAG_ENV`). Rights: a work run or chat passes the agent's skip-permissions switch and any ask is allowed; a
Planning chat or main ticket runs without it and each `session/request_permission` is answered by `rpc::permitted`
(reads, commands and tool calls yes, a file change only inside the outputs folder, no huddle from Planning; the ask is
first put in that shape by `Dialect::permission_call`, and such a run picks "allow once" over "allow always"); a
read-only run gets reads only. Board tools: `mcpServers` with the board's own `ckanban` (the run's identity in its
`env` list) and its other servers (the daemon's `CKANBAN_*` only). Spend: none reported; the plan meter is `acp/usage.rs` (a background poll of the agent's usage command).

Gemini (`gemini/`): `agy acp [--dangerously-skip-permissions]`, `agy` found on PATH, else `~/.gemini/bin/agy` (launchd's
PATH misses it), `CKANBAN_GEMINI_BIN` overrides. `setup()` runs `agy models` (signed out: "Please sign in"); agy's ids
carry the effort (`gemini-4-hydrogen-low`), so the board shows one model per base id with efforts low..xhigh and
`model_id` joins them back. Quota words ("You've reached your quota limit. Resets in 2h30m0s.", "You have exhausted
your quota on this model.") are a `LimitHit` with the reset; "high traffic" is a passing error. History
(`gemini/history.rs`): `~/.gemini/antigravity-cli/brain/<session id>/.system_generated/logs/transcript_full.jsonl`,
found by id (never a walk of the brain folder; `scan` is empty), fed incrementally like Codex's rollouts. Tests:
`gemini/tests.rs` (the probe's real capture in `gemini/fixtures/`), `crates/ais/tests/all/acp_fake.rs` with `test/fixtures/fake-agy.ts`;
contract daemons get the fake as `agy` on PATH, never the Mac's real agy.

Grok (`grok/`): `grok --no-auto-update agent [--always-approve] stdio` (the update flag is top-level and goes before
`agent`), `grok` found on PATH, else `~/.grok/bin` or `~/.local/bin`, `CKANBAN_GROK_BIN` overrides; HOME stays the
user's (the sign-in is `~/.grok/auth.json`). Runs get `GROK_CURSOR_MCPS_ENABLED=false` and
`GROK_CLAUDE_MCPS_ENABLED=false` (`Dialect::run_env`), so Grok loads only the board's tool servers and none of the
user's Cursor or Claude ones, each of which would start its own sign-in (a browser tab) on every run; Grok's inner
agent host still reads `~/.cursor/mcp.json` on its own, which no switch turns off. Every server the board passes is named
`board-<name>` (`Dialect::server_name`): with the Claude import off Grok skips a passed server whose name is also in
`~/.claude.json`, and the board's own `ckanban` usually is. Calls, asks and transcripts are read back to the plain name,
and the run is told so (`Dialect::tools_note`). After `initialize` the run calls `authenticate` with `cached_token`
(`xai.api_key` when `XAI_API_KEY` is set). Without `--always-approve` Grok asks only before edits (it offers "allow
edits for this session" first, which a limited run never picks). `setup()` runs `grok whoami` and `grok models` (only
Grok's own `grok-*` models; the account also lists other companies'). The effort rides on the id (`grok-4.7-low`, low
to xhigh). Tool names live in `_meta."x.ai/tool".name` (`Dialect::call_name`); tool servers go through `search_tool`
then `use_tool {tool_name: "<server>__<tool>"}`; usage is in the prompt answer's `_meta.usage`; Grok's own
`_x.ai/*` notifications (`turn_completed`, `retry_state`, hooks) are left out. A lost session is "Path not found.".
History (`grok/history.rs`): `~/.grok/agent-host/projects/<folder slug>/agent-transcripts/<id>/<id>.jsonl`, found by id
from `sessions/<id>/meta.json` (never a walk; `scan` is empty); it keeps no tool outputs. Tests: `grok/tests.rs` (real
capture in `grok/fixtures/`), `crates/ais/tests/all/acp_fake.rs` with the same fake started as `grok`; contract daemons get it as
`grok` on PATH.

### Bot routines

Use `provider::routines::Worker { providers, agent }` with the daemon's Providers
and an Agent with the bot's exact provider id, resolved model and optional effort.
Call `available(kind, memory)` asynchronously for each source class. This probes the local transport,
not sign-in or plan limits. Handle `Failure::Unavailable(reason)` separately from invalid batches,
invalid replies, provider failures and the 90 second deadline. Both calls return `Reply { result, usage }`.
Keep usage on failures too. Codex reports total tokens when available and Claude reports dollars.

* Claude uses the existing side-call flags with no tools or MCP, disabled hooks and a fresh temporary
  folder. It inherits Claude Code's normal sign-in. Codex requires an affirmative isolatedDynamicTools response on an
  ephemeral thread with no environments before sending data. Outside content remains barred on
  Codex and Grok in these two calls (`routines::call`); alerts and Small jobs use `codex_job` and `grok_job` above. Agy's ACP read permissions and Grok's command permissions cannot guarantee isolation.
* Pass one board and at most 20 unique Source IDs and 40,000 characters per batch. Keep IDs stable
  and change revision on edits. Exclude role prompts. Mark external or mixed excerpts Outside.
  `look_around(board, sources)` returns zero to five actions with reasons and exact source references.
  Scope dismissal keys to the bot. Each key covers board, source ID and normalized action.
* `memory(notes, sources)` accepts only new eligible OwnerChat excerpts after the saved cursor and
  forget cutoff. Filter at collection time. Supply only this board's current notes (40,000 bytes),
  revision, outside flag and protected manual or forgotten phrases (500 maximum, 4,000 bytes each,
  80,000 bytes total). Protected phrases are local filters. Matching ignores punctuation and case,
  not paraphrases. The draft contains up to ten verbatim additions, never replacements or deletes.
  Recheck bot, board, source revisions, notes revision and forgotten facts atomically before saving.
  Keep additions board-specific. The worker never advances cursors, saves notes or starts work.
