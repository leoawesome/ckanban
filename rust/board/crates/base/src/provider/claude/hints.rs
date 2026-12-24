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

/// Claude Code's words when it isn't signed in (any more).
fn login_re() -> &'static Regex {
    static LOGIN: OnceLock<Regex> = OnceLock::new();
    LOGIN.get_or_init(|| Regex::new(r"(?i-u:Please run /login)").expect("login regex"))
}

/// Claude Code's own message (never Claude's) says it isn't signed in.
pub fn login_words(text: &str) -> bool {
    login_re().is_match(text)
}

/// A run's event says Claude isn't signed in: its error result ("Not logged in · Please run /login"). Claude's own
/// answers that only quote those words are no error results.
pub fn signed_out(ev: &Value) -> bool {
    ev.get("type").and_then(Value::as_str) == Some("result")
        && ev.get("is_error") == Some(&Value::Bool(true))
        && ev.get("result").and_then(Value::as_str).is_some_and(|t| login_re().is_match(t))
}

/// `claudeSetupHint`: a run that failed because Claude Code isn't installed or signed in, in plain words; None for
/// any other failure.
pub fn claude_setup_hint(error: &str) -> Option<&'static str> {
    static MISSING: OnceLock<Regex> = OnceLock::new();
    let missing = MISSING.get_or_init(|| {
        Regex::new(r#"(?i-u:failed to start )[^\n\r\u{2028}\u{2029}]*(?i-u:claude)|(?i-u:Executable not found in \$PATH: "?claude"?)"#).expect("setup regex")
    });
    if missing.is_match(error) {
        return Some("Claude Code isn't installed, or the board can't find it. Install it from https://claude.com/claude-code and sign in, then start the ticket again. If it still fails, run `ckanban install` in Terminal so the board finds Claude Code.");
    }
    if login_re().is_match(error) {
        return Some("Claude Code isn't signed in. Open Terminal, type `claude`, sign in, then start the ticket again.");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_an_error_result_means_signed_out() {
        let out = json!({ "type": "result", "subtype": "success", "is_error": true, "result": "Not logged in · Please run /login" });
        assert!(signed_out(&out));
        assert!(signed_out(&json!({ "type": "result", "is_error": true, "result": "OAuth token has expired · Please run /login" })));
        assert!(!signed_out(&json!({ "type": "result", "is_error": false, "result": "The docs say: Please run /login" })));
        assert!(!signed_out(&json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "Please run /login" }] } })));
        assert!(!signed_out(&json!({ "type": "result", "is_error": true, "result": "API Error: 529 overloaded" })));
    }
}
