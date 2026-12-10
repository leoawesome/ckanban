//! The AI provider layer: what the board needs from the AI that works its tickets, in six pieces (setup, runs, run
//! events, board tools and identity, chat history, side calls). Claude Code (`claude/`) is the only provider today.
//! See `README.md` for the pieces and how a second provider (Codex) fits in.
//!
//! Shared types say nothing about how a provider runs: a run is a `RunHandle` (not a child process), a conversation id
//! is an opaque string the provider understands (Claude's session id, Codex's thread id), and spend is dollars or a
//! share of a plan's window.

pub mod claude;
pub mod history;
pub mod run;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use futures_util::future::BoxFuture;
use serde_json::{Map, Value};

pub use history::{ChatHistory, HistoryFiles, HistoryReader, Parsed};
pub use run::{BackgroundTask, OnEvent, OnStall, OnWaiting, RunHandle, RunOutput};

use crate::runs::side_call::{SideCallInput, SideCallResult};

/// The provider runs use: Claude Code as `bin` (`CKANBAN_CLAUDE_BIN`, else `claude`). The one place that picks it.
pub fn for_bin(bin: impl Into<String>) -> std::sync::Arc<dyn Provider> {
    std::sync::Arc::new(claude::ClaudeProvider::new(bin))
}

/// The conversations folder the chat view, cards and search read (`folder`, else the provider's own). The one place
/// that picks the provider for chat history.
pub fn chat_files(folder: Option<&Path>) -> std::sync::Arc<dyn HistoryFiles> {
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
    /// thread ids) reports the real one through `conversation_id`, and the board must save that before a resume (not
    /// wired yet: Claude takes the board's id).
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
    pub frontdesk: Option<String>,
    /// `<board>/<chat>` of a quick chat (`CKANBAN_QUICK_CHAT`): the board's tools know they run in one.
    pub quick_chat: Option<String>,
}

impl Identity {
    /// The identity as environment variables (`RUN_IDENTITY_ENV`), only those set.
    pub fn vars(&self) -> Vec<(&'static str, String)> {
        [("CKANBAN_OUTPUT_DIR", &self.output_dir), ("CKANBAN_TICKET", &self.ticket), ("CKANBAN_HUDDLE_AGENT", &self.huddle_agent), ("CKANBAN_FRONTDESK", &self.frontdesk), ("CKANBAN_QUICK_CHAT", &self.quick_chat)]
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
    /// A Planning chat: can't edit files or start a huddle; may use the board's ticket tools without asking.
    pub planning: bool,
    /// Can't edit files (a main ticket).
    pub no_edit: bool,
    /// Can't run commands either (ask_ticket's answer: read only).
    pub no_commands: bool,
    /// The tool servers it gets; None: none at all (ask_ticket).
    pub tools: Option<BoardTools>,
    /// Narrower rights (the Telegram front desk).
    pub narrow: Option<Narrow>,
    pub identity: Identity,
    /// More environment (the board's saved keys).
    pub env: BTreeMap<String, String>,
    /// The board's settings (`profile.json`), for the provider's own settings in it (Claude: `claudeAiConnectors`).
    pub board: Map<String, Value>,
    pub features: Features,
    /// Spending cap in dollars (a provider that reports no dollars can't apply it).
    pub cap_usd: Option<f64>,
    /// Keep taking messages this long after the AI goes idle, then end the run (a huddle helper in monitor mode).
    /// 0: end as soon as it is idle with nothing unread.
    pub keep_open_ms: u64,
    /// The run needs Claude in Chrome (`claude_accounts::needs_chrome`): with several Claude accounts it runs on the
    /// one Chrome is paired with; every other run uses the active account.
    pub needs_chrome: bool,
}

/// A run with narrower rights than a chat's (the Telegram front desk). Tool names are the provider's own (Claude's
/// today: the front desk's rules are written for Claude Code).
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
    /// Rewind, fork from a message and Branch: cutting and copying the stored conversation into another folder.
    pub rewind: bool,
    /// Open a conversation in a terminal (`claude --resume`).
    pub terminal: bool,
    /// The provider's own tool servers and account connectors: the Agents and Connections settings, their sign-ins.
    pub connections: bool,
    /// The plan meter, priced from the provider's stored transcripts.
    pub usage_meter: bool,
    /// Its own claude.ai artifact tools (publishing pages from the board).
    pub artifacts: bool,
    /// The chat's `/` menu of the provider's own skills and commands.
    pub slash_commands: bool,
}

/// The callbacks of a run; they run on the run's task, in order, and must not block.
pub struct RunWatch {
    pub on_event: OnEvent,
    /// The turn ended but background tasks it waits on still run; None once it works or is done again.
    pub on_waiting: Option<OnWaiting>,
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
}

/// One AI provider. Blocking methods say so; call them from `spawn_blocking`.
pub trait Provider: Send + Sync {
    /// "claude".
    fn id(&self) -> &'static str;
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
    /// The conversation is open somewhere else (a terminal), so an unattended run must not take it over. workdir: the
    /// folder the user opened it from, if the ticket has one.
    fn open_elsewhere(&self, id: &str, workdir: Option<&str>) -> BoxFuture<'static, bool>;

    // 3. Run events (the board's run-log format, see the README).
    /// The run's final text: the last turn's result, else its last reply.
    fn final_text(&self, events: &[Value]) -> String;
    /// The text of every turn's end, oldest first.
    fn turn_texts(&self, events: &[Value]) -> Vec<String>;
    /// The conversation exists now (the provider started it or answered in it).
    fn conversation_started(&self, events: &[Value]) -> bool;
    /// The conversation id the run reports, if it does.
    fn conversation_id(&self, events: &[Value]) -> Option<String>;
    /// One event's spend, if it carries one.
    fn message_spend(&self, event: &Value) -> Option<MessageSpend>;
    /// The run stopped because it reached `cap_usd`.
    fn cap_reached(&self, events: &[Value]) -> bool;
    fn limit(&self, events: &[Value], stderr: &str) -> Option<LimitHit>;
    /// A passing error worth one retry in the same conversation.
    fn transient_error(&self, events: &[Value], stderr: &str) -> Option<String>;
    /// The provider has no conversation with the id it was asked to resume.
    fn conversation_missing(&self, error: &str, events: &[Value]) -> bool;
    /// Words for a run that ended with exit `code` and said nothing.
    fn exit_words(&self, code: i32) -> String;
    /// Words for "no conversation `id` to resume".
    fn missing_words(&self, id: &str) -> String;

    // 4. Board tools and identity are part of `RunSetup` (`tools`, `identity`); each provider passes them its own way.

    // 5. Chat history.
    fn history(&self) -> &dyn ChatHistory;

    // 6. Side calls.
    /// One short answer outside any conversation (the board's naming, linker, helper calls).
    fn side_call(&self, input: SideCallInput) -> BoxFuture<'static, SideCallResult>;
}
