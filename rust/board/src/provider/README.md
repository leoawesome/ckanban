# provider

The layer between the board and the AI that works its tickets. Claude Code (`claude/`) is the only provider today;
the board holds one as `RunLoop::provider` (`Arc<dyn Provider>`). Users see no difference: the Claude provider gives
exactly the command line, environment and events the board used before (pinned by `test/contract/launch-golden.test.ts`
and `rust/board/tests/launch_args.rs`).

## The six pieces (`mod.rs`)

1. **Setup**: `setup()` finds the tool and says what it knows (signed in, plan, default model, models);
   `setup_hint(error)` turns "not installed / signed out" failures into plain words.
2. **Runs**: `start(RunSetup, RunWatch) -> RunHandle` starts a run in a conversation (`Conversation::New` or
   `Resume`, ids opaque to the board); `fork(from, cwd)` copies a conversation; `open_elsewhere` says it is open in a
   terminal. The `RunHandle` (`run.rs`) is the same for every provider: `send` (a message mid-run), `stop`,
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
5. **Chat history**: `history()` (`ChatHistory`): only `transcript(id)` so far. Reading transcripts into the chat
   view (`sessions/`) moves here in milestone 3.
6. **Side calls**: `side_call(SideCallInput)`: one short answer outside any conversation.

## What goes through it (milestone 1)

Ticket runs: work runs, chats and Planning chats, main tickets, tool ticket steps, done-check and stall resumes,
retries, Stop, messages sent mid-run, stopping one background task, Keep waiting, and the take-over check. Not yet
(milestone 2): quick chat, huddle helpers, ask_ticket, side calls' callers, the Context panel's `/context`, the
front desk, gate's health check; they still call `claude/runner.rs` and `claude/install.rs` directly (also reachable
as `runs::runner` and `runs::claude`).

## Adding a provider

Make a folder next to `claude/` with a type that implements `Provider`, and choose it where `RunLoop::new` builds the
Claude one. Keep the shared types free of the new provider's own terms; a feature it lacks is ignored (`Features`).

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
