//! Claude Code's failures in plain words (`runloop/rules.rs` re-exports these).

use std::sync::OnceLock;

use regex::Regex;
use serde_json::Value;

/// `sessionMissing`: Claude's answer to `--resume` with a session it has no transcript for.
pub fn session_missing(error: &str, events: &[Value]) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?i-u:No conversation found with session ID)").expect("session regex"));
    re.is_match(error)
        || events.iter().any(|e| {
            e.get("type").and_then(Value::as_str) == Some("result")
                && e.get("errors").and_then(Value::as_array).is_some_and(|errs| errs.iter().any(|m| m.as_str().is_some_and(|m| re.is_match(m))))
        })
}

/// `claudeSetupHint`: a run that failed because Claude Code isn't installed or signed in, in plain words; None for
/// any other failure.
pub fn claude_setup_hint(error: &str) -> Option<&'static str> {
    static MISSING: OnceLock<Regex> = OnceLock::new();
    static LOGIN: OnceLock<Regex> = OnceLock::new();
    let missing = MISSING.get_or_init(|| {
        Regex::new(r#"(?i-u:failed to start )[^\n\r\u{2028}\u{2029}]*(?i-u:claude)|(?i-u:Executable not found in \$PATH: "?claude"?)"#).expect("setup regex")
    });
    let login = LOGIN.get_or_init(|| Regex::new(r"(?i-u:Please run /login)").expect("login regex"));
    if missing.is_match(error) {
        return Some("Claude Code isn't installed, or the board can't find it. Install it from https://claude.com/claude-code and sign in, then start the ticket again. If it still fails, run `ckanban install` in Terminal so the board finds Claude Code.");
    }
    if login.is_match(error) {
        return Some("Claude Code isn't signed in. Open Terminal, type `claude`, sign in, then start the ticket again.");
    }
    None
}
