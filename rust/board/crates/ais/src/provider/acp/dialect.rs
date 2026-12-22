//! What one ACP agent does its own way (`Dialect`): its program and command line, its setup, how the board's model and
//! effort become its model id, its own tool names, its limit and passing-error words, a missing conversation's words
//! and where its chat history is. Everything else (the JSON-RPC client, the run, the event translation) is shared in
//! `acp/`. Gemini's agent (`agy acp`) is `provider/gemini/`; Grok's (`grok agent stdio`) is `provider/grok/`. The
//! helpers below (finding a program, model ids that carry the effort, "resets in" words, a short probe command) are
//! shared by the dialects.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::Value;

use crate::provider::{ChatHistory, CopyChat, LimitHit, Setup};

/// One ACP agent's own ways. Blocking methods say so.
pub trait Dialect: Send + Sync + 'static {
    /// The board's provider id ("gemini").
    fn id(&self) -> &'static str;
    /// Its name as people read it ("Gemini").
    fn name(&self) -> &'static str;
    /// Its own commands taken out of its words (`provider::clean`); declared by every dialect, empty or not.
    fn text_rules(&self) -> &'static crate::provider::clean::TextRules;
    /// The program to start: found on PATH or where it installs (launchd's PATH is short). None: not installed.
    /// Blocking (a few stats).
    fn program(&self) -> Option<PathBuf>;
    /// The command line after the program. `full_access`: a run that may change anything (the agent's own
    /// "skip permissions" switch); else it asks, and the board answers each ask (`answer_permission`).
    fn args(&self, full_access: bool) -> Vec<String>;
    /// Folders to add to a run's PATH after its own (where the agent and the usual tools live).
    fn extra_path(&self) -> Vec<String>;
    /// Variables every run of this agent gets, over the daemon's and the run's own (Grok: load only the board's tool
    /// servers, not the user's Cursor or Claude ones).
    fn run_env(&self) -> Vec<(&'static str, &'static str)> {
        Vec::new()
    }
    /// More variables a chat guest's run of this agent gets (Grok: a home of its own in its ticket's folder `ticket`,
    /// where its kept conversation stays). Blocking (may make a folder).
    fn guest_env(&self, _ticket: Option<&std::path::Path>) -> Vec<(String, String)> {
        Vec::new()
    }
    /// The `authenticate` method to call after `initialize` (its answer, `init`); None: the agent needs none (Gemini).
    fn auth_method(&self, _init: &Value) -> Option<String> {
        None
    }
    /// A tool call's own name in a `tool_call` / `tool_call_update` (`u`): its `name` (agy); a dialect may keep it
    /// elsewhere.
    fn call_name(&self, u: &Value) -> String {
        u.get("name").and_then(Value::as_str).unwrap_or("").to_string()
    }
    /// A `session/request_permission`'s `toolCall` in the shape the board's rules read (`rpc::permitted`: `kind`,
    /// `locations` or a path in `rawInput`, `rawInput.ServerName` / `ToolName` for a tool server's tool).
    fn permission_call(&self, call: &Value) -> Value {
        call.clone()
    }
    /// The name one of the board's tool servers gets with this agent (Grok: `board-<name>`, or it is skipped when the
    /// user has a server of the same name). What reads the agent's calls takes it off again (`tool`,
    /// `permission_call`, the history).
    fn server_name(&self, name: &str) -> String {
        name.to_string()
    }
    /// A line for a run with tool servers about how their names read with this agent, after the board's instructions.
    fn tools_note(&self) -> Option<&'static str> {
        None
    }
    /// Extra variables for the agent's process, set before the run's own (`RunSetup::env` wins). Default none.
    fn env(&self) -> Vec<(String, String)> {
        Vec::new()
    }
    /// A notification of the agent's own (not `session/update`: `method`, `params`) about its tool servers starting,
    /// for the live line shown until the prompt's first real update. Default: the agent sends none.
    fn tools_starting(&self, _method: &str, _params: &Value) -> Option<ToolsStart> {
        None
    }
    /// Finds the agent and what it knows about its account and models. Starts a process: never on a request path.
    fn setup(&self) -> BoxFuture<'static, Setup>;
    /// Plain words for a run that failed because the agent is missing or signed out; None for any other failure.
    fn setup_hint(&self, error: &str) -> Option<&'static str>;
    /// The model id to pick with `session/set_model` for the ticket's `model` and `effort`, from the ids the agent
    /// offers (`available`) and the one it picked itself (`current`). None: leave the agent's own choice.
    fn model_id(&self, model: Option<&str>, effort: Option<&str>, available: &[String], current: Option<&str>) -> Option<String>;
    /// A tool call in the agent's own names (`name`, `args` as its update gives them) as Claude Code's tool name and
    /// input, so the card, the run log and the chat draw it as for Claude; None: the shared reading by ACP `kind`.
    fn tool(&self, name: &str, args: &Value) -> Option<(String, Value)>;
    /// The account's usage limit, read from an error's words (`now_ms` for a reset given as "in 2h30m").
    fn limit(&self, text: &str, now_ms: f64) -> Option<LimitHit>;
    /// An error worth one more try (the service busy for a moment).
    fn transient(&self, text: &str) -> bool;
    /// The agent has no conversation with the id it was asked to resume.
    fn conversation_missing(&self, error: &str) -> bool;
    /// Its stored conversations.
    fn history(&self) -> &'static dyn ChatHistory;
    /// The request that copies conversation `from` (kept in `from_cwd`) into one working in `to_cwd`: ACP's
    /// `session/fork` (agy); a dialect may name its own.
    fn fork_call(&self, from: &str, _from_cwd: &Path, to_cwd: &Path) -> (String, Value) {
        ("session/fork".into(), serde_json::json!({ "sessionId": from, "cwd": to_cwd.to_string_lossy(), "mcpServers": [] }))
    }
    /// The copy's id in `fork_call`'s answer.
    fn forked_id(&self, answer: &Value) -> Option<String> {
        answer.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
    }
    /// Whether a copy shows the earlier messages in its own stored chat.
    fn copy_chat(&self) -> CopyChat {
        CopyChat::Never
    }
    /// The arguments that make the program print its plan usage as JSON (`usage --json`); None: no plan meter.
    fn usage_args(&self) -> Option<Vec<&'static str>> {
        None
    }
    /// That command's output (stdout, then stderr) read as the meter's windows (`acp/usage.rs`).
    fn read_usage(&self, _text: &str) -> super::usage::Poll {
        super::usage::Poll::NoAnswer
    }
}

/// The agent's tool servers starting (`Dialect::tools_starting`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolsStart {
    /// `connected` of `total` servers are up.
    Progress { connected: u64, total: u64 },
    /// All are up, or the agent stopped waiting for them.
    Ready,
}

/// `bin` as a path when it is one, else found on PATH, then in `dirs` (launchd's PATH is short).
pub fn find_program(bin: &str, dirs: &[String]) -> Option<PathBuf> {
    if bin.contains('/') {
        return Path::new(bin).is_file().then(|| PathBuf::from(bin));
    }
    let mut path = std::env::var("PATH").unwrap_or_default();
    for d in dirs {
        path.push(':');
        path.push_str(d);
    }
    crate::provider::claude::install::which(bin, &path)
}

/// The thinking levels a model id can end with (agy's `gemini-4-hydrogen-low`, Grok's `grok-4.7-low`), lowest first.
pub const ID_EFFORTS: [&str; 4] = crate::provider::catalog::ID_EFFORTS;

/// A model id without its effort: `gemini-4-hydrogen-low` → (`gemini-4-hydrogen`, Some("low")).
pub fn split_effort(id: &str) -> (&str, Option<&'static str>) {
    // Longest first: "-xhigh" before "-high".
    for e in ["xhigh", "medium", "high", "low"] {
        if let Some(base) = id.strip_suffix(e).and_then(|b| b.strip_suffix('-')).filter(|b| !b.is_empty()) {
            return (base, ID_EFFORTS.iter().copied().find(|x| *x == e));
        }
    }
    (id, None)
}

/// When a limit resets, from "Resets in 2h30m0s" (None: the board reads its own way or waits for the next hour).
pub fn reset_in(text: &str, now_ms: f64) -> Option<f64> {
    let lower = text.to_lowercase();
    let i = lower.find("resets in ")?;
    let rest = &text[i + "resets in ".len()..];
    let word: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '.').collect();
    go_duration_ms(word.trim_end_matches('.')).map(|ms| now_ms + ms)
}

/// What `program args` printed (stdout, then stderr) within `wait`, with `path` as its PATH and no run's identity;
/// None when it didn't start or took too long. For setup probes (`agy models`, `grok whoami`).
pub async fn probe_output(program: &Path, args: &[&str], path: &str, wait: Duration) -> Option<String> {
    let run = tokio::process::Command::new(program).args(args).env("PATH", path).env_remove("CKANBAN_TICKET").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).output();
    match tokio::time::timeout(wait, run).await {
        Ok(Ok(out)) => Some(format!("{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr))),
        _ => None,
    }
}

/// A Go-style duration ("2h30m0s", "45m", "1.5h", "90s", "300ms") in milliseconds; None when it isn't one.
pub fn go_duration_ms(text: &str) -> Option<f64> {
    let t = text.trim();
    if t.is_empty() {
        return None;
    }
    let (mut total, mut num, mut i) = (0.0, String::new(), 0);
    let b = t.as_bytes();
    let mut any = false;
    while i < b.len() {
        let c = b[i] as char;
        if c.is_ascii_digit() || c == '.' {
            num.push(c);
            i += 1;
            continue;
        }
        let unit_end = t[i..].find(|ch: char| ch.is_ascii_digit() || ch == '.').map(|n| i + n).unwrap_or(b.len());
        let unit = &t[i..unit_end];
        let n: f64 = num.parse().ok()?;
        let ms = match unit {
            "h" => 3_600_000.0,
            "m" => 60_000.0,
            "s" => 1000.0,
            "ms" => 1.0,
            _ => return None,
        };
        total += n * ms;
        any = true;
        num.clear();
        i = unit_end;
    }
    (any && num.is_empty()).then_some(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_ids_carry_their_effort() {
        assert_eq!(split_effort("gemini-4-hydrogen-xhigh"), ("gemini-4-hydrogen", Some("xhigh")));
        assert_eq!(split_effort("grok-4.7-low"), ("grok-4.7", Some("low")));
        assert_eq!(split_effort("grok-4.7"), ("grok-4.7", None));
        assert_eq!(split_effort("high"), ("high", None));
        assert_eq!(reset_in("Resets in 45m.", 1000.0), Some(1000.0 + 2_700_000.0));
        assert_eq!(reset_in("soon", 1.0), None);
    }

    #[test]
    fn reads_go_durations() {
        assert_eq!(go_duration_ms("2h30m0s"), Some(9_000_000.0));
        assert_eq!(go_duration_ms("45m"), Some(2_700_000.0));
        assert_eq!(go_duration_ms("1.5h"), Some(5_400_000.0));
        assert_eq!(go_duration_ms("300ms"), Some(300.0));
        assert_eq!(go_duration_ms("soon"), None);
        assert_eq!(go_duration_ms("12"), None);
        assert_eq!(go_duration_ms(""), None);
    }
}
