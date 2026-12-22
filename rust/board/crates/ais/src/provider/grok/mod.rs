//! Grok as a provider: xAI's `grok` command line spoken to over ACP (`grok --no-auto-update agent stdio`), through the
//! shared ACP provider (`provider/acp/`). This file is its `Dialect`:
//! - Program: `grok` on PATH, else `~/.grok/bin/grok` (its installer's folder; `~/.local/bin` holds a link), which
//!   launchd's short PATH misses. `CKANBAN_GROK_BIN` overrides it.
//! - Command line: `--no-auto-update agent [--always-approve] stdio` (`--no-auto-update` is a top-level flag and must
//!   come before `agent`). `--always-approve` for a run that may change anything; without it Grok asks before an edit
//!   (`session/request_permission`, kind `edit`, the path in `rawInput.file_path`) and the board answers by its rules.
//! - Tool servers: only the board's (`RUN_ENV` turns off Grok's Cursor and Claude imports), each named `board-<name>`
//!   (`SERVER_PREFIX`); calls, asks and transcripts read as the board's own names again (`own_server`).
//! - Sign-in: `initialize` lists `authMethods`; the run calls `authenticate` with the cached sign-in (`cached_token`,
//!   `~/.grok/auth.json`, or `xai.api_key` when `XAI_API_KEY` is set). HOME stays the user's: the sign-in lives there.
//! - Models: Grok's own (`grok-*`) only, from `grok models` (the list also offers other companies' models through the
//!   account). Effort rides on the id: `grok-4.7-low` sets model grok-4.7 at effort low (low, medium, high, xhigh;
//!   high is Grok's own default).
//! - Tools: `read_file`, `run_terminal_command`, `write`, `search_replace`..., and tool servers through `search_tool`
//!   then `use_tool {tool_name: "<server>__<tool>", tool_input}`; the name is in `_meta."x.ai/tool".name` (the first
//!   `tool_call`'s `title` is the same raw name).
//! - Extra notifications (`_x.ai/session_notification` with `turn_completed`, `retry_state`, hooks...; `_x.ai/*`) are
//!   not `session/update` and are left out by the runner, except `_x.ai/mcp/init_progress` and `_x.ai/mcp_initialized`
//!   (`tools_starting`): before its first model call Grok waits for every tool server it knows, its own finds too,
//!   so the card says so ("Waiting for Grok's tools to start (1 of 2 ready)"). `GROK_MCP_STARTUP_TIMEOUT_SECS` caps
//!   that wait at 20 s (`env`). Usage is in the prompt answer's `_meta.usage`.
//! - A missing conversation: "Path not found." (`FS_NOT_FOUND`).
//! - History: `history.rs`.
//! - Plan meter: `grok --no-auto-update usage --json` (`read_usage`: one window, `usedPercent` already a percent).

pub mod history;

use std::path::{Path, PathBuf};
use std::time::Duration;

use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use super::acp::dialect::{Dialect, ID_EFFORTS, ToolsStart, find_program, probe_output, reset_in, split_effort};
use super::acp::usage::{self, Poll as UsagePoll};
use super::{ChatHistory, CopyChat, LimitHit, ModelChoice, Setup};

/// A chat guest's own `GROK_HOME`, in its ticket's folder.
const GUEST_HOME: &str = "guest-grok";

/// Grok's reasoning levels, lowest first.
pub const EFFORTS: [&str; 4] = ID_EFFORTS;
/// The effort Grok picks itself.
pub const DEFAULT_EFFORT: &str = "high";
/// The model a new session gets when `grok models` names none.
pub const DEFAULT_MODEL: &str = "grok-4.7";
/// How long `grok whoami` and `grok models` may take.
const PROBE_WAIT: Duration = Duration::from_secs(20);
/// Folders the usual tools live in, after a run's own PATH.
const EXTRA_DIRS: [&str; 2] = ["/opt/homebrew/bin", "/usr/local/bin"];
/// The top-level flag that keeps a run from updating Grok under it.
const NO_UPDATE: &str = "--no-auto-update";
/// A run loads only the tool servers the board passes in `session/new`: Grok otherwise also loads the user's Cursor
/// (`~/.cursor/mcp.json`) and Claude (`~/.claude.json`) servers, and each one that needs a sign-in opens a browser tab
/// on every run. Grok's inner agent host still reads `~/.cursor/mcp.json` itself (as `user-<name>`); no switch turns
/// that off short of another HOME, which would lose the user's own git and tools.
pub const RUN_ENV: [(&str, &str); 2] = [("GROK_CURSOR_MCPS_ENABLED", "false"), ("GROK_CLAUDE_MCPS_ENABLED", "false")];

/// Put before the name of every tool server the board passes. With its Claude import off, Grok also skips a session
/// server whose name is in the user's `~/.claude.json` (grok 2.0.25): where Claude has the board's own `ckanban`, a run
/// got none of the board's tools. A board browser or a connection can share a name with one of the user's too.
const SERVER_PREFIX: &str = "board-";
/// Told to every run with tool servers: the board's instructions name them without the prefix.
const TOOLS_NOTE: &str = "In this run the board's tool servers have `board-` in front of their names: the ckanban tool `set_note` (`mcp__ckanban__set_note`) is `board-ckanban__set_note`, and a server `browser-x` is `board-browser-x`. Find a tool with `search_tool`, then call it with `use_tool` and that full name.";

/// A server's name in a call, without the board's prefix (a chat from before it has none).
fn own_server(name: &str) -> &str {
    name.strip_prefix(SERVER_PREFIX).unwrap_or(name)
}

/// Grok's own limit on how long it waits for its tool servers before the first model call (its default is 60 s, and it
/// also starts servers it finds itself, such as `~/.cursor/mcp.json`'s: one that never answers held every run for a
/// minute). 20 s leaves the board's own servers (an `npx` browser server on a busy Mac) room. A value already set in
/// the daemon's environment wins.
const MCP_WAIT_ENV: &str = "GROK_MCP_STARTUP_TIMEOUT_SECS";
const MCP_WAIT_SECS: &str = "20";

/// Grok's agent, started as `bin` (`CKANBAN_GROK_BIN`, else `grok`).
pub struct GrokDialect {
    pub bin: String,
}

impl GrokDialect {
    pub fn new(bin: impl Into<String>) -> Self {
        GrokDialect { bin: bin.into() }
    }

    /// `CKANBAN_GROK_BIN`, else `grok`.
    pub fn from_env() -> Self {
        Self::new(std::env::var("CKANBAN_GROK_BIN").ok().filter(|b| !b.is_empty()).unwrap_or_else(|| "grok".into()))
    }
}

/// `~/.grok/bin` and `~/.local/bin`, where Grok's installer puts it.
fn own_dirs() -> Vec<String> {
    let home = ckanban_core::home::home_dir();
    vec![home.join(".grok").join("bin").to_string_lossy().into_owned(), home.join(".local").join("bin").to_string_lossy().into_owned()]
}

fn extra_dirs() -> Vec<String> {
    own_dirs().into_iter().chain(EXTRA_DIRS.iter().map(|d| d.to_string())).collect()
}

/// `bin` as a path when it is one, else found on PATH, in `~/.grok/bin`, `~/.local/bin` or the usual folders.
pub fn find(bin: &str) -> Option<PathBuf> {
    find_program(bin, &extra_dirs())
}

/// A Grok model of xAI's own ("grok-4.7"), not one of the other companies' models the account also offers.
pub fn own_model(id: &str) -> bool {
    id.starts_with("grok-")
}

/// "grok-4.7" → "Grok 4.7".
fn label_of(id: &str) -> String {
    id.split('-').map(|w| {
        let mut c = w.chars();
        match c.next() {
            Some(f) => f.to_uppercase().chain(c).collect::<String>(),
            None => String::new(),
        }
    }).collect::<Vec<_>>().join(" ")
}

/// `grok models`' answer as the board's choices: Grok's own models, each with every effort; the default marked.
/// Signed in it prints "Default model: grok-4.7" then "  * grok-4.7 (default)" / "  - grok-4.6" lines; signed out it
/// lists only "default".
pub fn read_models(text: &str) -> Vec<ModelChoice> {
    let default = text.lines().find_map(|l| l.trim().strip_prefix("Default model:")).map(|m| m.trim().to_string());
    let mut out: Vec<ModelChoice> = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        let Some(rest) = t.strip_prefix("- ").or_else(|| t.strip_prefix("* ")) else { continue };
        let star = t.starts_with('*');
        let id = rest.split_whitespace().next().unwrap_or("");
        if !own_model(id) || id.contains(' ') || out.iter().any(|m| m.id == id) {
            continue;
        }
        let is_default = star || default.as_deref() == Some(id);
        out.push(ModelChoice { id: id.into(), label: label_of(id), efforts: EFFORTS.iter().map(|e| e.to_string()).collect(), default: is_default, default_effort: Some(DEFAULT_EFFORT.into()), older: false });
    }
    if !out.iter().any(|m| m.default)
        && let Some(first) = out.first_mut()
    {
        first.default = true;
    }
    out
}

/// What `grok whoami` printed: signed in ("Logged in as ...") or not; None when it can't tell.
pub fn read_whoami(text: &str) -> Option<bool> {
    let lower = text.to_lowercase();
    if lower.contains("not logged in") || lower.contains("not signed in") || lower.contains("grok login") || lower.contains("no credentials") {
        return Some(false);
    }
    if lower.contains("logged in as") || lower.contains("signed in as") {
        return Some(true);
    }
    None
}

/// `grok usage --json`'s answer as the meter's window: `{status:"ok", plan:"Team", period:"monthly", usedPercent
/// (already a percent: 0.264 is 0.26%), resetsAt (ISO)}`.
pub fn read_usage(text: &str) -> UsagePoll {
    let v = usage::json_in(text);
    let used = v.as_ref().filter(|v| v.get("status").and_then(Value::as_str) == Some("ok")).and_then(|v| v.get("usedPercent").and_then(Value::as_f64).map(|u| (v, u)));
    let Some((v, used)) = used else {
        return if usage::signed_out_words(text) { UsagePoll::SignedOut } else { UsagePoll::NoAnswer };
    };
    let period = v.get("period").and_then(Value::as_str).unwrap_or("monthly");
    UsagePoll::Plan {
        plan: v.get("plan").and_then(Value::as_str).map(str::to_string),
        windows: vec![usage::Window {
            id: period.to_string(),
            label: period.to_string(),
            window_minutes: usage::period_minutes(period),
            used_percent: usage::round2(used),
            resets_at_ms: v.get("resetsAt").and_then(Value::as_str).and_then(ckanban_core::time::parse_date),
        }],
    }
}

/// Finds grok and asks `grok whoami` (signed in) and `grok models` (its models), side by side.
pub async fn probe(bin: &str) -> Setup {
    let extra = extra_dirs();
    let path = super::acp::runner::path_for_runs(&std::env::var("PATH").unwrap_or_default(), &extra);
    let Some(program) = find(bin) else { return Setup { found: false, path, ..Default::default() } };
    let mut setup = Setup { found: true, path: path.clone(), ..Default::default() };
    let (who, models) = tokio::join!(probe_output(&program, &[NO_UPDATE, "whoami"], &path, PROBE_WAIT), probe_output(&program, &[NO_UPDATE, "models"], &path, PROBE_WAIT));
    setup.signed_in = who.as_deref().and_then(read_whoami);
    if setup.signed_in != Some(false)
        && let Some(text) = models
    {
        let models = read_models(&text);
        if setup.signed_in.is_none() && !models.is_empty() {
            setup.signed_in = Some(true);
        }
        setup.models = models.iter().map(|m| m.id.clone()).collect();
        setup.default_model = models.iter().find(|m| m.default).map(|m| m.id.clone());
        setup.model_choices = models;
    }
    setup
}

/// The words of a used-up plan or spending limit (Grok's plan has a monthly limit, `grok usage`).
const LIMIT_WORDS: [&str; 8] = ["usage limit", "monthly limit", "spending limit", "quota", "out of credits", "insufficient credits", "credit limit", "limit reached"];
/// The words of a passing error.
const TRANSIENT_WORDS: [&str; 7] = ["rate limit", "overloaded", "temporarily unavailable", "service unavailable", "try again", "timed out", "connection reset"];

/// Grok's own commands (`provider::clean`): none; Grok writes no commands of its own into its messages (checked in its transcripts, Dec 2026).
pub static TEXT_RULES: crate::provider::clean::TextRules = crate::provider::clean::TextRules::none(super::GROK);

impl Dialect for GrokDialect {
    fn id(&self) -> &'static str {
        super::GROK
    }

    fn name(&self) -> &'static str {
        "Grok"
    }

    fn text_rules(&self) -> &'static crate::provider::clean::TextRules {
        &TEXT_RULES
    }

    fn program(&self) -> Option<PathBuf> {
        find(&self.bin)
    }

    fn env(&self) -> Vec<(String, String)> {
        if std::env::var_os(MCP_WAIT_ENV).is_some() {
            return Vec::new();
        }
        vec![(MCP_WAIT_ENV.into(), MCP_WAIT_SECS.into())]
    }

    /// `_x.ai/mcp/init_progress {total, connected}`, then `_x.ai/mcp_initialized` once Grok stops waiting.
    fn tools_starting(&self, method: &str, params: &Value) -> Option<ToolsStart> {
        match method {
            "_x.ai/mcp/init_progress" => {
                let n = |k: &str| params.get(k).and_then(Value::as_u64).unwrap_or(0);
                (n("total") > 0).then(|| ToolsStart::Progress { connected: n("connected"), total: n("total") })
            }
            "_x.ai/mcp_initialized" => Some(ToolsStart::Ready),
            _ => None,
        }
    }

    fn args(&self, full_access: bool) -> Vec<String> {
        let mut a = vec![NO_UPDATE.to_string(), "agent".to_string()];
        if full_access {
            a.push("--always-approve".into());
        }
        a.push("stdio".into());
        a
    }

    fn extra_path(&self) -> Vec<String> {
        extra_dirs()
    }

    fn run_env(&self) -> Vec<(&'static str, &'static str)> {
        RUN_ENV.to_vec()
    }

    fn server_name(&self, name: &str) -> String {
        format!("{SERVER_PREFIX}{name}")
    }

    fn tools_note(&self) -> Option<&'static str> {
        Some(TOOLS_NOTE)
    }

    /// A Grok home of its own in its ticket's folder (about 15 MB), where the guest's conversation is kept apart from
    /// the ticket's own; it shares the sign-in.
    fn guest_env(&self, ticket: Option<&Path>) -> Vec<(String, String)> {
        let Some(home) = ticket.map(|d| d.join(GUEST_HOME)) else { return Vec::new() };
        let _ = std::fs::create_dir_all(&home);
        let auth = ckanban_core::home::home_dir().join(".grok").join("auth.json");
        [("GROK_HOME", &home), ("GROK_AUTH_PATH", &auth)].map(|(k, p)| (k.to_string(), p.to_string_lossy().into_owned())).to_vec()
    }

    fn auth_method(&self, init: &Value) -> Option<String> {
        let methods: Vec<&str> = init.get("authMethods").and_then(Value::as_array).map(|a| a.iter().filter_map(|m| m.get("id").and_then(Value::as_str)).collect()).unwrap_or_default();
        let has = |m: &str| methods.contains(&m);
        if std::env::var("XAI_API_KEY").is_ok_and(|k| !k.trim().is_empty()) && has("xai.api_key") {
            return Some("xai.api_key".into());
        }
        if has("cached_token") {
            return Some("cached_token".into());
        }
        // The agent's own pick, unless it is a browser sign-in nobody would see.
        init.pointer("/_meta/defaultAuthMethodId").and_then(Value::as_str).filter(|m| has(m) && *m != "grok.com").map(str::to_string)
    }

    fn call_name(&self, u: &Value) -> String {
        u.pointer("/_meta/x.ai~1tool/name").and_then(Value::as_str).or_else(|| u.get("name").and_then(Value::as_str)).unwrap_or("").to_string()
    }

    fn permission_call(&self, call: &Value) -> Value {
        let mut c = call.clone();
        let own_kind = call.pointer("/_meta/x.ai~1tool/kind").and_then(Value::as_str);
        if c.get("kind").and_then(Value::as_str).is_none_or(str::is_empty) {
            // Grok's own kinds: "write" is an edit; "use_tool" and "search_tool" are tool calls.
            let kind = match own_kind {
                Some("write" | "edit") => "edit",
                Some("read") => "read",
                Some("execute") => "execute",
                Some("delete") => "delete",
                Some(_) | None => "other",
            };
            c["kind"] = kind.into();
        }
        // A tool server's tool: `tool_name` "<server>__<tool>" read as the board's rules read agy's.
        if let Some(name) = call.pointer("/rawInput/tool_name").and_then(Value::as_str)
            && let Some((server, tool)) = name.split_once("__")
            && let Some(input) = c.get_mut("rawInput").and_then(Value::as_object_mut)
        {
            input.insert("ServerName".into(), own_server(server).into());
            input.insert("ToolName".into(), tool.into());
        }
        c
    }

    fn setup(&self) -> BoxFuture<'static, Setup> {
        let bin = self.bin.clone();
        async move { probe(&bin).await }.boxed()
    }

    fn setup_hint(&self, error: &str) -> Option<&'static str> {
        let e = error.to_lowercase();
        if e.contains("failed to start") {
            return Some("Grok isn't installed, or the board can't find it. Install it with `curl -fsSL https://x.ai/cli/unified/install.sh | bash`, run `grok login` in a terminal, then press Check again in Settings.");
        }
        if e.contains("isn't signed in") || e.contains("not logged in") || e.contains("authentication required") || e.contains("unauthorized") || e.contains("grok login") {
            return Some("Grok isn't signed in. Run `grok login` in a terminal and sign in, then press Check again in Settings.");
        }
        None
    }

    fn model_id(&self, model: Option<&str>, effort: Option<&str>, available: &[String], current: Option<&str>) -> Option<String> {
        let model = model.map(str::trim).filter(|m| !m.is_empty() && *m != "default");
        let effort = effort.map(str::trim).filter(|e| EFFORTS.contains(e));
        if model.is_none() && effort.is_none() {
            return None;
        }
        let base = match model {
            Some(m) => m.to_string(),
            None => current.map(|c| split_effort(c).0.to_string()).or_else(|| available.iter().find(|a| own_model(a)).cloned()).unwrap_or_else(|| DEFAULT_MODEL.into()),
        };
        match effort {
            // Only Grok's own models take the effort in their id ("grok-4.7-low").
            Some(e) if own_model(&base) => Some(format!("{}-{e}", split_effort(&base).0)),
            _ => Some(base),
        }
    }

    fn tool(&self, name: &str, args: &Value) -> Option<(String, Value)> {
        let text = |keys: &[&str]| keys.iter().find_map(|k| args.get(*k).and_then(Value::as_str)).unwrap_or("").to_string();
        let path = || text(&["file_path", "target_file", "path", "absolute_path"]);
        Some(match name {
            "read_file" => ("Read".into(), json!({ "file_path": path() })),
            "run_terminal_command" => ("Bash".into(), json!({ "command": text(&["command"]) })),
            "write" => ("Write".into(), json!({ "file_path": path(), "content": text(&["content", "contents"]) })),
            "search_replace" | "edit" | "multi_edit" | "edit_file" => ("Edit".into(), json!({ "file_path": path() })),
            "delete_file" => ("Delete".into(), json!({ "file_path": path() })),
            "list_dir" => ("LS".into(), json!({ "path": text(&["target_directory", "path"]) })),
            "grep" | "grep_search" => ("Grep".into(), json!({ "pattern": text(&["pattern", "query"]), "path": text(&["path", "target_directory"]) })),
            "glob_file_search" | "file_search" => ("Glob".into(), json!({ "pattern": text(&["glob_pattern", "pattern", "query"]) })),
            "web_search" => ("WebSearch".into(), json!({ "query": text(&["query", "search_term"]) })),
            "web_fetch" => ("WebFetch".into(), json!({ "url": text(&["url"]) })),
            "search_tool" => ("ToolSearch".into(), json!({ "query": text(&["query"]) })),
            "use_tool" => {
                let full = text(&["tool_name"]);
                let input = match args.get("tool_input") {
                    Some(Value::String(s)) => serde_json::from_str(s).unwrap_or_else(|_| json!({})),
                    Some(v @ Value::Object(_)) => v.clone(),
                    _ => json!({}),
                };
                match full.split_once("__") {
                    Some((server, tool)) => (format!("mcp__{}__{tool}", own_server(server)), input),
                    None => (if full.is_empty() { "Tool".into() } else { full }, input),
                }
            }
            _ => return None,
        })
    }

    fn limit(&self, text: &str, now_ms: f64) -> Option<LimitHit> {
        let lower = text.to_lowercase();
        if !LIMIT_WORDS.iter().any(|w| lower.contains(w)) || lower.contains("rate limit") {
            return None;
        }
        Some(LimitHit { message: text.trim().to_string(), resets_at_ms: reset_in(text, now_ms) })
    }

    fn transient(&self, text: &str) -> bool {
        let lower = text.to_lowercase();
        TRANSIENT_WORDS.iter().any(|w| lower.contains(w))
    }

    fn conversation_missing(&self, error: &str) -> bool {
        error.contains("Path not found") || error.contains("FS_NOT_FOUND")
    }

    fn usage_args(&self) -> Option<Vec<&'static str>> {
        Some(vec![NO_UPDATE, "usage", "--json"])
    }

    fn read_usage(&self, text: &str) -> UsagePoll {
        read_usage(text)
    }

    fn history(&self) -> &'static dyn ChatHistory {
        &history::GrokHistory
    }

    /// Grok's own copy request (the standard `session/fork` is "Method not found").
    fn fork_call(&self, from: &str, from_cwd: &Path, to_cwd: &Path) -> (String, Value) {
        ("_x.ai/session/fork".into(), json!({ "sourceSessionId": from, "sourceCwd": from_cwd.to_string_lossy(), "newCwd": to_cwd.to_string_lossy() }))
    }

    fn forked_id(&self, answer: &Value) -> Option<String> {
        answer.get("newSessionId").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
    }

    /// The copy's transcript, with the copied messages, is written at its first answer.
    fn copy_chat(&self) -> CopyChat {
        CopyChat::AfterUse
    }
}

#[cfg(test)]
mod tests;
