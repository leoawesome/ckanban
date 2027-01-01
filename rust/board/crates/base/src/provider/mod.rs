//! The AI provider layer: what the board needs from the AI that works its tickets, in a few pieces (setup, runs, run
//! events, board tools and identity, chat history, side calls, text cleaning, and optionally plan usage). Claude Code (`claude/`) and Codex (`codex/`).
//! See `README.md` for the pieces and how a second provider (Codex) fits in.
//!
//! Shared types say nothing about how a provider runs: a run is a `RunHandle` (not a child process), a conversation id
//! is an opaque string the provider understands (Claude's session id, Codex's thread id), and spend is dollars or a
//! share of a plan's window.

pub mod catalog;
pub mod choice;
pub mod clean;
pub mod claude;
pub mod history;
pub mod in_use;
pub mod registry;
pub mod run;
pub mod terminal;
pub mod tools;
pub mod new_models;
pub mod side_run;
pub mod routines;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use futures_util::future::BoxFuture;
use serde_json::{Map, Value};

pub use history::{ChatHistory, HistoryFiles, HistoryReader, Parsed};
pub use run::{BackgroundTask, OnEvent, OnStall, OnTasks, OnWaiting, RunHandle, RunOutput};

use crate::runs::side_call::{SideCallInput, SideCallResult};

/// Claude Code's provider id (the ticket and board field `provider`).
pub const CLAUDE: &str = "claude";
/// Codex's provider id (`codex/`).
pub const CODEX: &str = "codex";
/// Gemini's provider id (`gemini/`: Google's Antigravity agent `agy` over ACP, `acp/`).
pub const GEMINI: &str = "gemini";
/// Grok's provider id (`grok/`: xAI's `grok` command line over ACP, `acp/`).
pub const GROK: &str = "grok";
/// Every provider id a ticket or board may name, in the order lists show them.
pub const PROVIDER_IDS: [&str; 4] = [CLAUDE, CODEX, GEMINI, GROK];

/// A provider id the board knows ("claude", "codex", "gemini", "grok").
pub fn known_provider(id: &str) -> bool {
    PROVIDER_IDS.contains(&id)
}

/// `"claude", "codex", "gemini" or "grok"` (those in use), for refusals.
pub fn provider_help() -> String {
    let all: Vec<String> = in_use::in_use().iter().map(|p| format!("\"{p}\"")).collect();
    match all.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} or {last}", rest.join(", ")),
        _ => all.join(""),
    }
}

/// A provider's name as people read it.
pub fn provider_name(id: &str) -> &'static str {
    match id {
        CODEX => "Codex",
        GEMINI => "Gemini",
        GROK => "Grok",
        _ => "Claude",
    }
}

/// The name of a ticket's AI as the API sends the ticket ("Claude", "Codex"), picked as the card does
/// (`ticketProvider`): its chat's AI, else its own, else Claude.
pub fn ticket_ai_name(t: &Value) -> &'static str {
    let known = |k: &str| t.get(k).and_then(Value::as_str).filter(|p| known_provider(p));
    provider_name(known("conversationProvider").or_else(|| known("provider")).unwrap_or(CLAUDE))
}

/// Words for a provider the board can't use yet (Codex until its runs land).
pub fn not_available(id: &str) -> String {
    format!("{} is not available on this board yet. Pick Claude for this ticket, or wait for the {} update.", provider_name(id), provider_name(id))
}

/// Which provider works a ticket, by its layers (each `None` or empty when unset): the ticket's own `provider`, else
/// (tool tickets) its kind's "Who does tasks" row, else the main ticket's, else the board's, else Claude. Pure: the callers
/// look the layers up (`RunLoop::provider_id_of`, the create route for a new tool ticket).
/// One the user removed counts as unset.
pub fn resolve_provider<'a>(own: Option<&'a str>, kind_row: Option<&'a str>, main: Option<&'a str>, board: Option<&'a str>) -> &'a str {
    [own, kind_row, main, board].into_iter().flatten().find(|p| known_provider(p) && !in_use::removed(p)).unwrap_or_else(|| in_use::base())
}

/// The provider of the conversation a ticket (its JSON) already has: `conversationProvider`, else Claude when a
/// conversation started before the field existed (every one did on Claude); None when no conversation started yet
/// (a Planning chat counts).
pub fn conversation_provider(t: &Map<String, Value>) -> Option<&str> {
    let saved = t.get("conversationProvider").and_then(Value::as_str).filter(|p| known_provider(p));
    let started = ["sessionStarted", "refineStarted"].iter().any(|k| t.get(*k) == Some(&Value::Bool(true)))
        || t.get("earlierSessions").and_then(Value::as_array).is_some_and(|a| !a.is_empty());
    saved.or_else(|| started.then_some(CLAUDE))
}

/// The board settings that pick the AI of the board's own helpers (Settings, AI): huddle helpers and short helper
/// answers (side calls: naming, linker, learner, Say it simpler...). Missing, null or unknown:
/// Claude, except `huddleProvider`, where it means the first AI that can run (`choice::huddle_ai`). A
/// `frontDeskProvider` an older ckanban saved (Telegram was removed) stays in profile.json, unused.
pub const HUDDLE_AI: &str = "huddleProvider";
pub const HELPER_AI: &str = "helperProvider";
pub const HELPER_AI_KEYS: [&str; 2] = [HUDDLE_AI, HELPER_AI];

/// AIs that get the jobs that read text from outside (emails, issues, chat replies) only when somebody picks one of their
/// teammates: the board never gives them these jobs by itself. Their ordinary runs can run commands, so a picked one works
/// through its own locked call (`routines::codex_job`, `routines::grok_job`).
pub const ONLY_WHEN_PICKED: [&str; 3] = [CODEX, GEMINI, GROK];

/// Why no teammate on `ai` can have a job that reads text from outside, picked or not; None when it can. Gemini: `agy` 1.6.2
/// keeps `manage_task` (it lists, stops and types into background commands) on in every mode it has (22 Dec 2026).
pub fn outside_refusal(ai: &str) -> Option<&'static str> {
    (ai == GEMINI).then_some("Gemini can't turn all its tools off")
}

/// Why `id` can't be picked for the board setting `key`, if it can't.
pub fn pick_refusal(key: &str, id: &str) -> Option<String> {
    if let Some(why) = in_use::refusal(id) {
        return Some(why);
    }
    let why = outside_refusal(id).filter(|_| key == HELPER_AI)?;
    Some(format!("{} can't do small jobs: they read text from outside, and {why}. Pick Claude, Codex or Grok.", provider_name(id)))
}

/// The AI a board's setting `key` (`HELPER_AI_KEYS`) picks: its id, else Claude. One that can't do it any more stays the
/// pick (`pick_refusal` says why it doesn't work); it is never swapped for another AI. One the user removed counts as unset.
pub fn board_pick(profile: Option<&Map<String, Value>>, key: &str) -> &'static str {
    let id = profile.and_then(|p| p.get(key)).and_then(Value::as_str).unwrap_or("");
    PROVIDER_IDS.iter().copied().find(|p| *p == id && !in_use::removed(p)).unwrap_or_else(in_use::base)
}

/// The board's model and effort for an AI other than Claude (`codexModel`/`codexEffort`...), each None for the AI's own
/// default. Claude: None, None (its callers keep their own names).
pub fn board_model(profile: Option<&Map<String, Value>>, ai: &str) -> (Option<String>, Option<String>) {
    if ai == CLAUDE {
        return (None, None);
    }
    let (mk, ek) = catalog::provider_setting_keys(ai);
    let get = |k: &str| profile.and_then(|p| p.get(k)).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    (get(mk), get(ek))
}

/// The provider runs use: Claude Code as `bin` (`CKANBAN_CLAUDE_BIN`, else `claude`). Board parts that stay Claude
/// (huddle helpers, ask_ticket, side calls) use it directly; ticket runs pick through `Providers`.
pub fn for_bin(bin: impl Into<String>) -> std::sync::Arc<dyn Provider> {
    in_use::guarded(std::sync::Arc::new(claude::ClaudeProvider::new(bin)))
}

/// The providers ticket runs can use, by id. The one place a provider is added (`Providers::new`): Claude and Codex;
/// Codex is picked for every ticket whose resolved `provider` is "codex".
#[derive(Clone)]
pub struct Providers {
    list: Vec<std::sync::Arc<dyn Provider>>,
}

impl Providers {
    /// Claude Code as `claude_bin`, then every AI in the table (`registry`): Codex (`CKANBAN_CODEX_BIN`, else
    /// `codex`), Gemini (`CKANBAN_GEMINI_BIN`, else `agy`, over ACP) and Grok (`CKANBAN_GROK_BIN`, else `grok`, over ACP).
    pub fn new(claude_bin: impl Into<String>) -> Self {
        let mut list: Vec<std::sync::Arc<dyn Provider>> = vec![for_bin(claude_bin)];
        list.extend(registry::ais().iter().map(|ai| in_use::guarded((ai.provider)())));
        Providers { list }
    }

    /// The registry with these providers (tests).
    pub fn with(list: Vec<std::sync::Arc<dyn Provider>>) -> Self {
        Providers { list }
    }

    /// The provider with this id, if the board has it.
    pub fn get(&self, id: &str) -> Option<std::sync::Arc<dyn Provider>> {
        self.list.iter().find(|p| p.id() == id).cloned()
    }

    /// Starts every provider's usage watch (`Provider::watch_usage`; board start, on a tokio runtime).
    pub fn watch_usage(&self) {
        for p in &self.list {
            p.watch_usage();
        }
    }

    /// Someone looks at the usage (`Provider::want_usage`).
    pub fn want_usage(&self) {
        for p in &self.list {
            p.want_usage();
        }
    }

    /// Claude Code (always there).
    pub fn claude(&self) -> std::sync::Arc<dyn Provider> {
        self.get(CLAUDE).unwrap_or_else(|| self.list[0].clone())
    }

    /// The provider for a run of a ticket whose provider is `id`; Err: plain words for the card.
    pub fn for_run(&self, id: &str) -> Result<std::sync::Arc<dyn Provider>, String> {
        if let Some(why) = in_use::refusal(id) {
            return Err(why);
        }
        self.get(id).ok_or_else(|| not_available(id))
    }
}

/// The chat history of a provider's conversations.
pub fn history(provider: &str) -> Result<&'static dyn ChatHistory, String> {
    match provider {
        CLAUDE => Ok(&claude::history::ClaudeHistory),
        _ => registry::ai(provider).map(|ai| (ai.history)()).ok_or_else(|| format!("{} chat history is not available yet", provider_name(provider))),
    }
}

/// The stored transcript of conversation `id` of `provider`, if any. Blocking.
pub fn transcript(provider: &str, id: &str) -> Option<PathBuf> {
    history(provider).ok()?.transcript(id)
}

/// The conversations folder the chat view, cards and search read (`folder`, else the provider's own). The one place
/// that picks the provider for chat history; the provider is picked per conversation (`conversation_provider`).
pub fn chat_files(provider: &str, folder: Option<&Path>) -> Result<std::sync::Arc<dyn HistoryFiles>, String> {
    Ok(history(provider)?.files(folder))
}

/// Every provider's own conversations folder as one (Claude's first: its folder is the main one the change feed needs;
/// Codex's `~/.codex/sessions`, found by thread id; Gemini's `~/.gemini/antigravity-cli/brain` and Grok's `~/.grok/agent-host/projects`, both found by session id). The board's session cache and change feed read through this, so
/// a ticket's chat, card and search come from whichever provider holds its conversation id.
pub fn all_chat_files() -> std::sync::Arc<dyn HistoryFiles> {
    let mut all = vec![claude_files(None)];
    all.extend(registry::ais().iter().map(|ai| (ai.history)().files(None)));
    std::sync::Arc::new(history::Combined::new(all))
}

/// Claude's conversations folder (`chat_files` of Claude, which is always there).
pub fn claude_files(folder: Option<&Path>) -> std::sync::Arc<dyn HistoryFiles> {
    claude::history::ClaudeHistory.files(folder)
}

/// The board's artifacts setting (More, the board's settings): on unless the board saved it off. A board that never
/// saved it (no value, or null) counts as on, so new boards get the artifact tools; only an explicit off turns them off.
pub fn artifacts_on(profile: Option<&Map<String, Value>>) -> bool {
    match profile.and_then(|p| p.get("artifacts")) {
        None | Some(Value::Null) => true,
        v => crate::runs::js::truthy(v),
    }
}

/// `for_bin` of `CKANBAN_CLAUDE_BIN`, else `claude` (for parts of the board that start without the run loop).
pub fn from_env() -> std::sync::Arc<dyn Provider> {
    for_bin(std::env::var("CKANBAN_CLAUDE_BIN").ok().filter(|b| !b.is_empty()).unwrap_or_else(|| "claude".into()))
}

/// Which conversation a run works in. The id is opaque: only its provider reads it.
#[derive(Debug, Clone, PartialEq)]
pub enum Conversation {
    /// A new conversation under the id the board saved for the ticket. A provider that picks its own ids (Codex's
    /// thread ids) reports the real one through `conversation_id`; a ticket run saves it as the ticket's `sessionId`
    /// at the first event that names it (`runloop/once.rs`, `Live::new_conversation`), so the next run resumes it.
    /// Claude takes the board's id, so nothing is written for it.
    New(String),
    /// Continue this one.
    Resume(String),
}

impl Conversation {
    pub fn id(&self) -> &str {
        match self {
            Conversation::New(id) | Conversation::Resume(id) => id,
        }
    }
}

/// Who a run is, for the board's own tools: the board's MCP server trusts these (`CKANBAN_TICKET`...), so each run
/// gets its own and never the daemon's. A provider must hand them to the board's tool server it starts (Codex passes
/// a tool server only the variables it lists).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Identity {
    /// `<board>/<ticket>`.
    pub ticket: Option<String>,
    /// The folder the run writes its outputs to.
    pub output_dir: Option<String>,
    pub huddle_agent: Option<String>,
    /// `<board>/<chat>` of a quick chat (`CKANBAN_QUICK_CHAT`): the board's tools know they run in one.
    pub quick_chat: Option<String>,
    /// The board a teammate's own chat works on when that isn't the one it is saved on (`CKANBAN_CHAT_BOARD`): its tools
    /// mean this one when no board is named.
    pub chat_board: Option<String>,
    /// The run's live pass (`CKANBAN_TEAM_TOKEN`, `runloop::live_pass`): proof of which run or chat it is.
    pub team_pass: Option<String>,
    /// An ask_ticket answer's pass (`CKANBAN_ASK=<board>/<target>/<secret>`, `runloop/ask.rs`): its board tools may
    /// only read that one ticket's chat and details.
    pub ask: Option<String>,
}

/// The `<board>/<ticket>` of an Ask pass (`<board>/<ticket>/<secret>`).
pub fn ask_ticket(pass: &str) -> Option<String> {
    let mut p = pass.splitn(3, '/');
    let (board, id) = (p.next()?, p.next()?);
    (!board.is_empty() && !id.is_empty()).then(|| format!("{board}/{id}"))
}

impl Identity {
    /// The ticket a run's own temp folder is named after (`runs::run_temp`): its ticket, or the one an Ask pass reads.
    pub fn temp_ticket(&self) -> Option<String> {
        self.ticket.clone().or_else(|| self.ask.as_deref().and_then(ask_ticket))
    }

    /// The identity as environment variables (`RUN_IDENTITY_ENV`), only those set.
    pub fn vars(&self) -> Vec<(&'static str, String)> {
        [("CKANBAN_OUTPUT_DIR", &self.output_dir), ("CKANBAN_TICKET", &self.ticket), ("CKANBAN_HUDDLE_AGENT", &self.huddle_agent), ("CKANBAN_QUICK_CHAT", &self.quick_chat), ("CKANBAN_CHAT_BOARD", &self.chat_board), ("CKANBAN_ASK", &self.ask), ("CKANBAN_TEAM_TOKEN", &self.team_pass)]
            .into_iter()
            .filter_map(|(k, v)| v.clone().map(|v| (k, v)))
            .collect()
    }
}

/// The tool servers a run gets: the board's own (`ckanban mcp`) and the others the board adds (its `board-tools.json`
/// servers, its board browsers), each a `{ command, args, env? }` object.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct BoardTools {
    /// Other servers by name, in order (a server named `ckanban` here is left out: the board's own wins).
    pub servers: Map<String, Value>,
    /// The command line that starts the board's own tools.
    pub ckanban: Vec<String>,
}

/// Board features a run may have; a provider without one leaves it out (Codex: no ultracode, no claude.ai artifacts,
/// its own browser plugin instead of Claude in Chrome).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Features {
    /// Claude in Chrome.
    pub chrome: bool,
    /// claude.ai artifact tools.
    pub artifacts: bool,
    /// Ultracode (workflows).
    pub ultracode: bool,
}

/// Everything a run is, as data (the callbacks are in `RunWatch`).
#[derive(Debug, Clone, Default)]
pub struct RunSetup {
    pub cwd: PathBuf,
    pub conversation: Option<Conversation>,
    /// The first message. None: no input (nothing more can be sent).
    pub prompt: Option<String>,
    /// The first message is a built-in command (/compact), never echoed back.
    pub prompt_is_command: bool,
    /// Board instructions on top of the provider's own system prompt.
    pub instructions: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// Reads only: no file edits and no commands (ask_ticket's answer, a side answer). Every other run may do both.
    pub no_commands: bool,
    /// A teammate visiting a ticket's chat: the same rights as the ticket's own run. Its turn is over when its AI ends
    /// (nothing it started works on), and an AI may keep its conversation apart from the ticket's (Grok).
    pub guest: bool,
    /// The tool servers it gets; None: none at all (ask_ticket).
    pub tools: Option<BoardTools>,
    /// Narrower rights (ask_ticket's chat reader).
    pub narrow: Option<Narrow>,
    pub identity: Identity,
    /// More environment (the board's saved keys).
    pub env: BTreeMap<String, String>,
    /// The board's settings (`profile.json`), for the provider's own settings in it (Claude: `claudeAiConnectors`).
    pub board: Map<String, Value>,
    pub features: Features,
    /// Keep taking messages this long after the AI goes idle, then end the run (a huddle helper in monitor mode).
    /// 0: end as soon as it is idle with nothing unread.
    pub keep_open_ms: u64,
    /// Tool name prefixes the run must not get (Claude: `--disallowedTools`): the claude.ai connector a ckanban
    /// connection on for this run replaces, so the run doesn't get the same service twice.
    pub hide_tools: Vec<String>,
    /// With several Claude accounts: at a limit this run ends instead of going on with another one (a ticket the user
    /// told not to continue by itself).
    pub stay_on_account: bool,
}

/// A run with narrower rights than a chat's (ask_ticket's chat reader). Tool names are the provider's own.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Narrow {
    /// The only built-in tools it gets.
    pub tools: Option<Vec<String>>,
    /// More tools it can't use.
    pub denied: Vec<String>,
    /// Only the tool servers in `RunSetup::tools`, none of the user's own.
    pub only_board_tools: bool,
    /// More provider settings (Claude: permission deny rules for `--settings`).
    pub settings: Option<Map<String, Value>>,
}

/// Board features that only some providers have. The board keeps them outside the interface (they read or drive
/// the provider's own files and commands, marked `// Claude-only:` in the code) and a provider without one says so
/// here, so the board can hide it.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Capabilities {
    /// The Context panel: the provider's own `/context` on a copy of the conversation.
    pub context_panel: bool,
    /// Rewind and Fork from here: the conversation cut back to before one of the user's messages (Claude: its session
    /// file; Codex: a copy of its thread made before that turn). The folder's files come back from the board's own
    /// snapshots for every AI.
    pub rewind: bool,
    /// Branch: the whole conversation copied into a new ticket (`Provider::copy_conversation`).
    pub branch: bool,
    /// Ask aside: a conversation can be copied while its run goes on (`runloop/aside.rs`).
    pub aside: bool,
    /// Open a conversation in a terminal (`claude --resume`, `codex resume`, `agy --conversation`, `grok --resume`).
    pub terminal: bool,
    /// The provider's own tool servers and account connectors: the Agents and Connections settings, their sign-ins.
    pub connections: bool,
    /// The plan meter, priced from the provider's stored transcripts.
    pub usage_meter: bool,
    /// Its own claude.ai artifact tools (publishing pages from the board).
    pub artifacts: bool,
    /// The chat's `/` menu of the provider's own skills and commands.
    pub slash_commands: bool,
    /// The provider reports the tokens a conversation uses and its window size, so the board can show "X of N
    /// tokens" without the Context panel's breakdown.
    pub context_total: bool,
    /// Its own browser or computer use that runs can use (Claude in Chrome), apart from the board's browser servers.
    pub browser: bool,
    /// A message sent while it works reaches the AI at its next step (Claude's input, Codex's `turn/steer`); without
    /// it the message waits for the end of the whole turn, and Send now ends the turn early (`RunHandle::interrupt`).
    pub steer: bool,
}

/// Where a copied conversation's earlier messages show (`Provider::copy_chat`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum CopyChat {
    /// In the copy's own stored chat (Codex: its fork file points back at the original's).
    Own,
    /// Only once the copy has been used (Grok writes the copied messages with its first answer).
    AfterUse,
    /// Never (Gemini: the copy remembers them but stores only its new messages); the board shows the original's.
    Never,
}

/// The callbacks of a run; they run on the run's task, in order, and must not block.
pub struct RunWatch {
    pub on_event: OnEvent,
    /// The turn ended but background tasks it waits on still run; None once it works or is done again.
    pub on_waiting: Option<OnWaiting>,
    /// The background tasks still running, whenever that list changes, also while the AI works on a new message.
    pub on_tasks: Option<OnTasks>,
    /// No output for `stall_ms` (true), output again (false). 0: no watchdog.
    pub stall_ms: u64,
    pub on_stall: Option<OnStall>,
}

/// Spend as the provider reports it: dollars (Claude) or the share of a plan's usage window used (Codex).
#[derive(Debug, Clone, PartialEq)]
pub enum Spend {
    Usd(f64),
    Plan { used_percent: f64, window_minutes: Option<u64>, resets_at_ms: Option<f64> },
}

/// One message's spend (`id`: the provider's message id, to count a repeated message once).
#[derive(Debug, Clone, PartialEq)]
pub struct MessageSpend {
    pub id: Option<String>,
    pub spend: Spend,
}

/// The account reached its usage limit.
#[derive(Debug, Clone, PartialEq)]
pub struct LimitHit {
    /// The provider's words (the board reads a reset time from them when `resets_at_ms` is None).
    pub message: String,
    pub resets_at_ms: Option<f64>,
}

/// What setup finds: the tool, whether it is signed in, its plan and models (None: the provider can't tell before a run).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Setup {
    pub found: bool,
    /// PATH for runs, with the tool's folder first.
    pub path: String,
    pub signed_in: Option<bool>,
    pub plan: Option<String>,
    pub default_model: Option<String>,
    pub models: Vec<String>,
    /// The models with their labels and efforts, when the provider lists them (Codex's `model/list`); empty: the
    /// catalog builds them itself (Claude's aliases).
    pub model_choices: Vec<ModelChoice>,
}

/// One model a provider offers, as its pickers show it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ModelChoice {
    pub id: String,
    pub label: String,
    pub efforts: Vec<String>,
    /// The provider's default model.
    pub default: bool,
    pub default_effort: Option<String>,
    /// The AI lists it as an older version: pickers fold it away.
    pub older: bool,
}

/// One AI provider. Blocking methods say so; call them from `spawn_blocking`.
pub trait Provider: Send + Sync {
    /// "claude".
    fn id(&self) -> &'static str;
    /// Executable for a verified tool-free routine transport. Other providers fail closed.
    fn routine_program(&self) -> Option<String> { None }
    /// Which provider-only board features it has.
    fn capabilities(&self) -> Capabilities;

    // 1. Setup.
    /// Finds the tool and what it knows about its account.
    fn setup(&self) -> BoxFuture<'static, Setup>;
    /// Words for a run that failed because the tool is missing or signed out; None for any other failure.
    fn setup_hint(&self, error: &str) -> Option<&'static str>;

    // 2. Runs.
    /// Starts a run and returns its handle at once (on a tokio runtime). Steer, stop, stop one task and keep waiting
    /// go through the handle.
    fn start(&self, setup: RunSetup, watch: RunWatch) -> RunHandle;
    /// A copy of a conversation in the same folder, returning the copy's id. Blocking.
    fn fork(&self, from: &str, cwd: &Path) -> Result<String, String>;
    /// Deletes a fork made by `fork` once it is no longer needed. Blocking.
    fn discard(&self, id: &str);
    /// Branch, Fork from here and Codex's Rewind: a copy of conversation `from` (kept in `from_cwd`) that works in
    /// `to_cwd`, the whole of it, or (`before`: a turn id the history reader gave a user message as `turnId`) only
    /// what came before that turn. Answers the copy's id. Claude's copies are the board's own (`runloop/branch.rs`), so
    /// it answers an error here, as does any AI without `Capabilities::branch`.
    fn copy_conversation(&self, _from: &str, _from_cwd: &Path, _to_cwd: &Path, _before: Option<&str>) -> BoxFuture<'static, Result<String, String>> {
        let name = provider_name(self.id());
        Box::pin(async move { Err(format!("{name} conversations can't be copied")) })
    }
    /// Whether a copy made by `copy_conversation` shows the earlier messages in its own stored chat.
    fn copy_chat(&self) -> CopyChat {
        CopyChat::Own
    }
    /// The conversation is open somewhere else (a terminal), so an unattended run must not take it over. workdir: the
    /// folder the user opened it from, if the ticket has one.
    fn open_elsewhere(&self, id: &str, workdir: Option<&str>) -> BoxFuture<'static, bool>;
    /// The terminal command that reopens conversation `id` in folder `dir` (`resumeCommand`), None when the provider
    /// can't open one in a terminal (`Capabilities::terminal`).
    fn resume_command(&self, dir: &str, id: &str) -> Option<String> {
        self.capabilities().terminal.then(|| terminal::resume_command(self.id(), dir, id))
    }
    /// A process command line (`ps`) is this provider's program with conversation `id` open in it.
    fn is_open_command(&self, line: &str, id: &str) -> bool {
        terminal::is_open_command(self.id(), line, id)
    }

    // 3. Run events (the board's run-log format, see the README).
    /// The run's final text: the last turn's result, else its last reply.
    /// Its own commands taken out of its words (`clean.rs`): every provider declares its rules, empty or not.
    fn text_rules(&self) -> &'static clean::TextRules;
    fn final_text(&self, events: &[Value]) -> String;
    /// The text of every turn's end, oldest first.
    fn turn_texts(&self, events: &[Value]) -> Vec<String>;
    /// The conversation exists now (the provider started it or answered in it).
    fn conversation_started(&self, events: &[Value]) -> bool;
    /// The conversation id the run reports, if it does.
    fn conversation_id(&self, events: &[Value]) -> Option<String>;
    /// One event's spend, if it carries one.
    fn message_spend(&self, event: &Value) -> Option<MessageSpend>;
    fn limit(&self, events: &[Value], stderr: &str) -> Option<LimitHit>;
    /// A passing error worth one retry in the same conversation.
    fn transient_error(&self, events: &[Value], stderr: &str) -> Option<String>;
    /// The provider has no conversation with the id it was asked to resume.
    fn conversation_missing(&self, error: &str, events: &[Value]) -> bool;
    /// Words for a run that ended with exit `code` and said nothing.
    fn exit_words(&self, code: i32) -> String;
    /// Words for "no conversation `id` to resume".
    fn missing_words(&self, id: &str) -> String;
    /// The run failed only because the conversation is still held by the AI's own program elsewhere (a terminal the
    /// user just closed): the user's messages stay queued for the next run instead of being marked unsent.
    fn held_elsewhere(&self, _error: &str) -> bool {
        false
    }

    // 4. Board tools and identity are part of `RunSetup` (`tools`, `identity`); each provider passes them its own way.

    // 5. Chat history.
    fn history(&self) -> &dyn ChatHistory;

    // 6. Side calls.
    /// One short answer outside any conversation (the board's naming, linker, helper calls).
    fn side_call(&self, input: SideCallInput) -> BoxFuture<'static, SideCallResult>;

    // 7. Plan usage (Codex's; Claude's meter is the board's `/api/usage`, priced from its transcripts).
    /// The plan usage last seen, as `GET /api/providers` serves it (`usage`); kept, so it never starts a process or
    /// reads a file. Null when unknown.
    fn usage(&self) -> Value {
        Value::Null
    }
    /// Starts keeping `usage` fresh in the background (once, at board start, on a tokio runtime).
    fn watch_usage(&self) {}
    /// Someone looks at the usage (the usage popover, Settings): a meter that polls only while wanted (Gemini's,
    /// Grok's) goes on polling for a while, and polls now when what it kept is old.
    fn want_usage(&self) {}
}
