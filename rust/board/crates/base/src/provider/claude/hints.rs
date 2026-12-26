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
        return Some("Claude Code isn't signed in. Tap Sign in on the board, then start the ticket again.");
    }
    None
}

/// Why a run failed, as one line: the error's first line, a raw technical one as a plain sentence. Any AI's error; the
/// page says the same (`web/src/lib/failedLine.ts`), so change both, and their shared cases in
/// `test/fixtures/failed-line.json`. "" when there is no reason.
pub fn failed_line(error: &str) -> String {
    static RES: OnceLock<[Regex; 6]> = OnceLock::new();
    let [code, long, busy, reach, exited, raw] = RES.get_or_init(|| {
        [
            r"API Error:? ?\(?([0-9]{3})\b",
            r"(?i)prompt is too long",
            r"(?i)API Error.*overloaded",
            r"Can't reach the API|ECONNRE|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|Unable to connect to API($|[^:])|Connection lost before a response|went to sleep before a response",
            r"^[A-Za-z0-9_]+ exited with code -?[0-9]+$",
            r"^([\[{<]|[A-Za-z]+(Error|Exception):|Traceback |thread ')",
        ]
        .map(|r| Regex::new(r).expect("failure regex"))
    });
    let first = error.trim().split('\n').next().unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ");
    let code = code.captures(&first).map(|c| c[1].to_string());
    let plain = match code.as_deref() {
        _ if first.contains("cannot be used with root/sudo privileges") => "Claude refuses to work as root. Install ckanban under a normal user.",
        _ if long.is_match(&first) => "This chat is too long for the AI.",
        Some("401" | "403") => "The AI's service didn't accept the sign-in. Sign in again first.",
        Some(c) if c == "429" || c.starts_with('5') => "The AI's service is busy or down. Try again in a few minutes.",
        _ if busy.is_match(&first) => "The AI's service is busy or down. Try again in a few minutes.",
        Some(c) => return format!("The AI's service refused the request (error {c})."),
        None if reach.is_match(&first) => "The AI's service couldn't be reached. Check the internet connection.",
        None if first.starts_with("API Error") => "The AI's service answered with an error.",
        None if exited.is_match(&first) => "The AI stopped without saying why.",
        None if raw.is_match(&first) => "The AI stopped with a technical error.",
        None => return first.chars().take(200).collect(),
    };
    plain.into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn why_a_run_failed_as_the_page_says_it() {
        let v: Value = serde_json::from_str(include_str!("../../../../../../../test/fixtures/failed-line.json")).unwrap();
        for c in v["cases"].as_array().unwrap() {
            assert_eq!(failed_line(c[1].as_str().unwrap()), c[2].as_str().unwrap(), "{}", c[0]);
        }
        assert_eq!(failed_line(&"🎂".repeat(300)).chars().count(), 200);
    }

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
