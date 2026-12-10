# provider

The layer between the board and the AI that works its tickets. Claude Code (`claude/`) is the only provider with code
today; the board knows two ids, `claude` and `codex` (`PROVIDER_IDS`). Ticket runs pick theirs from `Providers`
(`RunLoop::providers`, the registry) by the ticket's resolved id (`RunLoop::run_provider`); everything that stays
Claude uses `RunLoop::provider` (`Arc<dyn Provider>`). Users see no difference: the Claude provider gives
exactly the command line, environment and events the board used before (pinned by `test/contract/launch-golden.test.ts`
and `rust/board/tests/launch_args.rs`).

## The six pieces (`mod.rs`)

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
6. **Side calls**: `side_call(SideCallInput)`: one short answer outside any conversation.

## What goes through it

Every run the board starts: ticket runs (work runs, chats and Planning chats, main tickets, tool ticket steps,
done-check and stall resumes, retries, Stop, messages sent mid-run, stopping one background task, Keep waiting, the
take-over check), quick chats and the Telegram front desk (`quickchat/`), huddle helpers (`huddles/agents.rs`),
ask_ticket (`runloop/ask.rs`: `fork`, `start`, then `discard` of the copy), and every side call (naming, linker,
learner, helper, Say it simpler, Help me understand, Ask Claude first: `extras::side_caller()`). The health check uses
`setup()`. Board code finds a conversation's transcript with `history().transcript(id)`, and the chat view, cards,
search and huddle viewer read conversations through `chat_files()`. `for_bin`/`from_env` and `chat_files` in `mod.rs`
are the places that pick the provider.

`RunSetup` covers what those runs differ in: `planning`, `no_edit`, `no_commands` (ask_ticket: read only),
`tools: None` (ask_ticket: no tool servers), `narrow` (the front desk: only some built-in tools, only the board's
servers, more denied tools, provider settings), `keep_open_ms` (a huddle helper in monitor mode), and
`Identity::quick_chat`.

## Which AI works a ticket

Data: the ticket's `provider` ("claude" | "codex", missing = inherit) and `conversationProvider` (written by the run
that starts its first conversation, a Planning chat included); the board's `provider`, `codexModel`, `codexEffort`;
Task models rows' optional `provider`. `Tickets::provider_of` (`tickets/writer.rs`) resolves: the conversation's AI
(`conversation_provider`: the field, else Claude when a conversation started before it existed), else the ticket's
own, else `inherited_provider`: the kind's Task models row (tool tickets), the main ticket's, the board's, Claude
(`resolve_provider`). A tool ticket gets its resolved id written at creation (`tickets/routes.rs`, with its model and
effort from `norm::kind_pick`). PATCH refuses a change once a conversation exists (409, `routes::provider_fixed`).
Models and efforts are checked per AI (`norm::valid_model_for`, `valid_effort_for`). A run of an id `Providers` lacks
ends `failed` with `not_available`'s words. A new conversation's id as the provider reports it (`conversation_id`) is
saved as the ticket's `sessionId` at the first event that names it, when it differs from the board's.

`history(id)`, `transcript(id, conversation)` and `chat_files(id, folder)` pick chat history per AI. The board's
session cache and change feed read every AI's folder at once (`all_chat_files`: `history::Combined` of Claude's
projects folder and Codex's `~/.codex/sessions`), so a ticket's chat, card and search come from whichever folder holds
its conversation id. Codex's reader is `codex/history/` (rollout files, found by thread id from the day folder the
UUIDv7 id names; never a walk of the whole sessions tree).

`GET /api/providers` (`catalog.rs`): per AI `{id, name, installed, signedIn, account, plan, models[{id, label,
efforts, default}], capabilities, usage}`, probed with `setup()` at start and kept (refreshed in the background after
5 minutes).

## Claude-only features (`Capabilities`)

Some board features read or drive Claude Code's own files and commands and stay outside the interface; each is marked
`// Claude-only:` in the code and has a flag in `Provider::capabilities()`, so a provider without it can have it
hidden: the Context panel (`chat/context.rs`), Rewind, Fork from here and Branch (`chat/rewind.rs`, `chat/board.rs`,
`chat/quick.rs`, `runloop/branch.rs`), open in a terminal (`browsers/terminals.rs`, the terminal command lines), the
Connections and Agents settings and Claude's sign-in (`src/outside/mcp`, `src/outside/agents_admin.rs`,
`src/outside/claude_signin.rs`), the plan meter (`extras/plan.rs`, `extras/usage.rs`, core's usage check), the
artifact helper (`src/artifact.rs`) and the `/` menu (`chat/commands.rs`). These reach Claude's files through
`claude::history::files`. The workflow spend of a run (`runloop/once.rs`: Claude Code's Workflow tool writes its
helpers' transcripts next to the session) reads `claude::history::workflows` and is Claude-only too.

The old paths `runs::runner`, `runs::claude` and `runs::side_call::SideCaller` still lead to the Claude code, for the
launch tests that name them; board code doesn't use them.

## Adding a provider

Make a folder next to `claude/` with a type that implements `Provider`, and push it onto the list in
`Providers::new` (`mod.rs`): runs of tickets whose resolved `provider` is its id then use it, and `/api/providers`
lists its `setup()`. Keep the shared types free of the new provider's own terms; a feature it lacks is ignored (`Features`).

Worked example, Codex (`codex app-server`, no code yet): Codex keeps one long-lived process speaking JSON-RPC over
stdio, with threads and turns instead of a process per message. Its provider would start that process once (or per
board) and give each run its own task built with `run::spawn_run`, so the board still gets a `RunHandle`. `start`
sends `thread/start` (or `thread/resume` for `Conversation::Resume`, with the thread id as the opaque id; for a new
conversation Codex picks the id, reported through `conversation_id`) then `turn/start` with the first message; a
`Cmd::Write` from `send` becomes `turn/steer` while a turn runs (or a new `turn/start` between turns); `Cmd::Stop`
becomes `turn/interrupt`; `fork` is `thread/fork`. Permission asks (`item/permissions/requestApproval`) are answered
by the provider as Claude's control requests are. Its notifications (`item/agentMessage/delta`, `item/completed`,
`turn/completed`, `account/rateLimits/updated`) are translated into run-log events, and `message_spend` returns
`Spend::Plan` with the window's used percent and reset time (no dollars, so `cap_usd` can't apply). Board tools go in
`thread/start`'s `config.mcp_servers`, with every `Identity::vars()` name listed in `env_vars`: Codex passes a tool
server only the variables it lists. Chat history reads `~/.codex/sessions/.../rollout-*.jsonl`. Facts and the tested
message flow are in ticket t_20261207_ijl8's notes.
