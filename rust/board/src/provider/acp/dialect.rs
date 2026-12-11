//! What one ACP agent does its own way (`Dialect`): its program and command line, its setup, how the board's model and
//! effort become its model id, its own tool names, its limit and passing-error words, a missing conversation's words
//! and where its chat history is. Everything else (the JSON-RPC client, the run, the event translation) is shared in
//! `acp/`. Gemini's agent (`agy acp`) is `provider/gemini/`; Grok's (`grok agent stdio`) is the next one.

use std::path::PathBuf;

use futures_util::future::BoxFuture;
use serde_json::Value;

use crate::provider::{ChatHistory, LimitHit, Setup};

/// One ACP agent's own ways. Blocking methods say so.
pub trait Dialect: Send + Sync + 'static {
    /// The board's provider id ("gemini").
    fn id(&self) -> &'static str;
    /// Its name as people read it ("Gemini").
    fn name(&self) -> &'static str;
    /// The program to start: found on PATH or where it installs (launchd's PATH is short). None: not installed.
    /// Blocking (a few stats).
    fn program(&self) -> Option<PathBuf>;
    /// The command line after the program. `full_access`: a run that may change anything (the agent's own
    /// "skip permissions" switch); else it asks, and the board answers each ask (`answer_permission`).
    fn args(&self, full_access: bool) -> Vec<String>;
    /// Folders to add to a run's PATH after its own (where the agent and the usual tools live).
    fn extra_path(&self) -> Vec<String>;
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
