//! The old chat as text, for a new session that continues one the AI lost (Claude Code deletes its session files after
//! `cleanupPeriodDays`; another AI may lose its own). The board's run log still has the chat (`log_chat`), so the new
//! session's first prompt carries it: the last RECENT_TURNS turns in full (tool calls as one line each), older turns
//! shortened to about OLDER_CHARS characters, photos and files as their paths so the AI can open them again. The text
//! is capped at about CARRY_TOKENS tokens: when longer, the newest turns are kept and the text says how many older ones
//! were left out.
//!
//! A deliberate fresh chat (the button, auto fresh for big cold chats) never carries the chat: only a lost session.

use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use super::js;
use super::search::rough_tokens;

/// About how many tokens the carried chat may take.
pub const CARRY_TOKENS: usize = 15_000;
/// How many of the newest turns go in full.
pub const RECENT_TURNS: usize = 3;
/// About how many characters an older message keeps.
pub const OLDER_CHARS: usize = 500;
/// The most one message of a recent turn keeps (a pasted log should not eat the whole budget).
const RECENT_CHARS: usize = 12_000;
/// The most a tool call's line keeps.
const TOOL_CHARS: usize = 200;

/// The carried chat and its numbers (for the note and the report).
#[derive(Debug, Clone, PartialEq)]
pub struct Carried {
    pub text: String,
    /// Turns in the old chat.
    pub turns: usize,
    /// Older turns left out to stay under the cap.
    pub left_out: usize,
    /// Rough token count of `text`.
    pub tokens: usize,
}

/// The entries of these sessions as the run log holds them, oldest session first (blocking: reads the log). Sessions
/// the log doesn't have are skipped.
pub fn log_entries(log: &Path, sids: &[String]) -> Vec<Value> {
    let Some(chat) = super::log_chat::read(log) else { return Vec::new() };
    let mut out = Vec::new();
    for sid in sids {
        if let Some(p) = chat.get(sid) {
            out.extend(p.entries.iter().cloned());
        }
    }
    out
}

/// The sessions a lost session's chat runs through: `lost` itself, and before it each earlier session that was in turn
/// continued as lost (so a chat lost twice still carries both parts). `earlier`: the ticket's `earlierSessions`, oldest
/// first, the lost one already at its end or not in it yet.
pub fn chain(earlier: &[Value], lost: &str) -> Vec<String> {
    let sid = |e: &Value| e.get("sessionId").and_then(Value::as_str).map(str::to_string);
    let lost_mark = |e: &Value| e.get("lost").and_then(Value::as_bool) == Some(true);
    let mut list: Vec<&Value> = earlier.iter().collect();
    if list.last().and_then(|e| sid(e)).as_deref() == Some(lost) {
        list.pop();
    }
    let mut out = vec![lost.to_string()];
    for e in list.iter().rev() {
        if !lost_mark(e) {
            break;
        }
        match sid(e) {
            Some(s) if !out.contains(&s) => out.push(s),
            _ => break,
        }
    }
    out.reverse();
    out
}

/// The chat's divider after an earlier session that was lost (`earlierSessions` entry marked `lost`), in place of the
/// fresh-chat one, once its messages were sent to the new session as text (the entry marked `carried`).
pub const LOST_DIVIDER: &str = "New session from here: the earlier one was gone, so the AI got the messages above as text.";
/// The same before anything was carried (no message sent yet, or the board's log had no messages of it).
pub const LOST_DIVIDER_PLAIN: &str = "New session from here: the earlier one was gone.";

/// The divider text after this `earlierSessions` entry when it was lost, or when the user undid that teammate's turn.
pub fn lost_divider(entry: Option<&Value>) -> Option<String> {
    if entry.and_then(|e| e.get("undone")).and_then(Value::as_bool) == Some(true) {
        // Only the structured event carries the identity. A plain divider has no roster.
        return Some("The turn was undone.".into());
    }
    let e = entry.filter(|e| e.get("lost").and_then(Value::as_bool) == Some(true))?;
    Some(if e.get("carried").and_then(Value::as_bool) == Some(true) { LOST_DIVIDER } else { LOST_DIVIDER_PLAIN }.to_string())
}

/// `earlierSessions` with its last entry, the lost session just carried, marked `carried` (for the divider). None
/// when the last entry isn't a lost session.
pub fn mark_carried(earlier: Option<&Value>) -> Option<Value> {
    let mut list = earlier.and_then(Value::as_array).cloned()?;
    let last = list.last_mut().and_then(Value::as_object_mut).filter(|e| e.get("lost").and_then(Value::as_bool) == Some(true))?;
    last.insert("carried".into(), Value::Bool(true));
    Some(Value::Array(list))
}

fn text_of(e: &Value) -> &str {
    e.get("text").and_then(Value::as_str).unwrap_or("")
}

fn kind_of(e: &Value) -> &str {
    e.get("kind").and_then(Value::as_str).unwrap_or("")
}

/// A user's message starts a turn.
fn starts_turn(e: &Value) -> bool {
    kind_of(e) == "text" && e.get("role").and_then(Value::as_str) == Some("user") && !js::trim(text_of(e)).is_empty()
}

fn when(at: &str) -> String {
    if at.is_empty() { String::new() } else { format!(" ({})", js::cut16(at, 16).replacen('T', " ", 1)) }
}

/// Who wrote a message, AI-neutral ("AI" for the assistant whichever AI it was).
fn who(e: &Value) -> String {
    match super::search::who_wrote(e).as_str() {
        "Claude" => "AI".into(),
        w => w.into(),
    }
}

/// Paths of photos and files a message links (`![image](/path)`, `[file](/path)`).
fn linked_paths(text: &str) -> Vec<String> {
    static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[[^\]\n]*\]\((/[^)\s]+)\)").expect("link regex"));
    LINK.captures_iter(text).filter_map(|c| c.get(1)).map(|m| m.as_str().to_string()).collect()
}

/// A message cut to `max` characters; the photos and files it links that the cut dropped are kept as their paths.
fn cut_keep_paths(text: &str, max: usize) -> String {
    let text = js::trim(text);
    if js::len16(text) <= max {
        return text.to_string();
    }
    let head = js::cut16(text, max);
    let mut out = format!("{} …", js::trim(head));
    let lost: Vec<String> = linked_paths(text).into_iter().filter(|p| !head.contains(p.as_str())).collect();
    if !lost.is_empty() {
        out.push_str(&format!(" (attached: {})", lost.join(", ")));
    }
    out
}

fn first_line(text: &str, max: usize) -> String {
    let line = js::trim(text).split('\n').next().unwrap_or("");
    let line = js::trim(line);
    if js::len16(line) > max { format!("{}…", js::cut16(line, max)) } else { line.to_string() }
}

/// One turn as lines. `full`: a recent turn (messages whole, tool calls as one line each).
fn render_turn(entries: &[&Value], full: bool) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut tools = 0usize;
    for e in entries {
        let kind = kind_of(e);
        let text = text_of(e);
        if js::trim(text).is_empty() || js::truthy(e.get("commandOutput")) {
            continue;
        }
        match kind {
            "text" => {
                let body = if full { cut_keep_paths(text, RECENT_CHARS) } else { cut_keep_paths(text, OLDER_CHARS) };
                let at = if starts_turn(e) { when(e.get("at").and_then(Value::as_str).unwrap_or("")) } else { String::new() };
                lines.push(format!("{}{at}: {body}", who(e)));
            }
            "tool" | "agent" | "workflow" => {
                if full {
                    lines.push(format!("  [tool] {}", first_line(text, TOOL_CHARS)));
                } else {
                    tools += 1;
                }
            }
            "board" => {
                if full {
                    lines.push(format!("  [board] {}", first_line(text, TOOL_CHARS)));
                }
            }
            _ => {
                if full {
                    lines.push(format!("  [{kind}] {}", first_line(text, TOOL_CHARS)));
                }
            }
        }
    }
    if tools > 0 {
        lines.push(format!("  ({tools} tool call{})", if tools == 1 { "" } else { "s" }));
    }
    lines.join("\n")
}

/// The old chat as text, newest turns kept under `max_tokens`. None when it has no messages. `lookup`: how the AI can
/// read what was left out (said only when something was).
pub fn carry_text(entries: &[Value], max_tokens: usize, lookup: Option<&str>) -> Option<Carried> {
    let mut turns: Vec<Vec<&Value>> = Vec::new();
    for e in entries {
        if starts_turn(e) || turns.is_empty() {
            turns.push(Vec::new());
        }
        if let Some(t) = turns.last_mut() {
            t.push(e);
        }
    }
    turns.retain(|t| t.iter().any(|e| kind_of(e) == "text" && !js::trim(text_of(e)).is_empty() && !js::truthy(e.get("commandOutput"))));
    if turns.is_empty() {
        return None;
    }
    let n = turns.len();
    let budget = max_tokens * 4;
    let mut kept: Vec<String> = Vec::new();
    let mut used = 0usize;
    for (i, turn) in turns.iter().enumerate().rev() {
        let full = i + RECENT_TURNS >= n;
        let label = if full { "in full" } else { "shortened" };
        let block = format!("--- Turn {} of {n} ({label})\n{}", i + 1, render_turn(turn, full));
        let len = js::len16(&block);
        if used + len > budget {
            if kept.is_empty() {
                // The newest turn alone is over the cap: its start, cut to fit.
                kept.push(format!("{} …", js::cut16(&block, budget.saturating_sub(2))));
            }
            break;
        }
        used += len + 2;
        kept.push(block);
    }
    let left_out = n - kept.len();
    kept.reverse();
    let mut text = String::new();
    if left_out > 0 {
        text.push_str(&format!(
            "({left_out} older turn{} left out to keep this short{}.)\n\n",
            if left_out == 1 { " is" } else { "s are" },
            lookup.map(|l| format!("; {l}")).unwrap_or_default()
        ));
    }
    text.push_str(&kept.join("\n\n"));
    let tokens = rough_tokens(&text);
    Some(Carried { text, turns: n, left_out, tokens })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn user(t: &str) -> Value {
        json!({ "kind": "text", "role": "user", "text": t, "at": "2026-10-23T10:00:00.000Z" })
    }
    fn ai(t: &str) -> Value {
        json!({ "kind": "text", "role": "assistant", "text": t })
    }
    fn tool(t: &str) -> Value {
        json!({ "kind": "tool", "role": "assistant", "text": t })
    }

    #[test]
    fn recent_turns_full_older_short() {
        let long = "x".repeat(900);
        let mut e = Vec::new();
        for i in 0..5 {
            e.push(user(&format!("question {i} {long}")));
            e.push(tool(&format!("Read: /tmp/file{i}.txt\nmore")));
            e.push(ai(&format!("answer {i}")));
        }
        let c = carry_text(&e, CARRY_TOKENS, None).expect("text");
        assert_eq!((c.turns, c.left_out), (5, 0));
        assert!(c.text.contains("--- Turn 1 of 5 (shortened)"), "{}", c.text);
        assert!(c.text.contains("--- Turn 3 of 5 (in full)"));
        assert!(c.text.contains("(1 tool call)"));
        assert!(c.text.contains("  [tool] Read: /tmp/file4.txt\n"));
        assert!(!c.text.contains("[tool] Read: /tmp/file0.txt"));
        // Older messages are cut, recent ones whole.
        assert!(c.text.contains(&format!("question 4 {long}")));
        assert!(!c.text.contains(&format!("question 0 {long}")));
        assert!(c.text.contains("User (2026-10-23 10:00): question 0"));
        assert!(c.text.contains("AI: answer 0"));
    }

    #[test]
    fn photos_survive_the_cut() {
        let text = format!("{}\n![image](/Users/x/.claude-kanban/attachments/abc.jpg)", "y".repeat(800));
        let e = vec![user(&text), ai("ok"), user("a"), ai("b"), user("c"), ai("d"), user("e"), ai("f")];
        let c = carry_text(&e, CARRY_TOKENS, None).expect("text");
        assert!(c.text.contains("(attached: /Users/x/.claude-kanban/attachments/abc.jpg)"), "{}", c.text);
    }

    #[test]
    fn cap_keeps_newest_and_says_what_was_left_out() {
        let mut e = Vec::new();
        for i in 0..40 {
            e.push(user(&format!("msg {i} {}", "z".repeat(400))));
            e.push(ai(&"w".repeat(400)));
        }
        let c = carry_text(&e, 1000, Some("search_chat and read_chat can fetch them")).expect("text");
        assert!(c.left_out > 0);
        assert!(c.tokens <= 1100, "{}", c.tokens);
        assert!(c.text.starts_with(&format!("({} older turns are left out to keep this short; search_chat and read_chat can fetch them.)", c.left_out)));
        assert!(c.text.contains("msg 39"));
        assert!(!c.text.contains("msg 0 "));
    }

    #[test]
    fn one_huge_turn_is_cut_to_fit() {
        let e = vec![user(&"q".repeat(100_000)), ai("ok")];
        let c = carry_text(&e, 1000, None).expect("text");
        assert!(c.tokens <= 1001);
        assert_eq!(c.left_out, 0);
    }

    #[test]
    fn empty_chat_carries_nothing() {
        assert_eq!(carry_text(&[tool("Bash: ls")], CARRY_TOKENS, None), None);
        assert_eq!(carry_text(&[], CARRY_TOKENS, None), None);
    }

    /// The divider says the messages went to the AI as text only once they did (`carried`).
    #[test]
    fn divider_tells_only_what_happened() {
        assert_eq!(lost_divider(Some(&json!({ "undone": true, "who": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }))).as_deref(), Some("The turn was undone."));
        assert_eq!(lost_divider(Some(&json!({ "sessionId": "a" }))), None);
        assert_eq!(lost_divider(Some(&json!({ "sessionId": "a", "lost": true }))).as_deref(), Some(LOST_DIVIDER_PLAIN));
        assert_eq!(lost_divider(Some(&json!({ "sessionId": "a", "lost": true, "carried": true }))).as_deref(), Some(LOST_DIVIDER));
        let list = json!([{ "sessionId": "a" }, { "sessionId": "b", "lost": true }]);
        assert_eq!(mark_carried(Some(&list)), Some(json!([{ "sessionId": "a" }, { "sessionId": "b", "lost": true, "carried": true }])));
        assert_eq!(mark_carried(Some(&json!([{ "sessionId": "a" }]))), None);
        assert_eq!(mark_carried(None), None);
    }

    #[test]
    fn chain_follows_sessions_lost_before() {
        let e = vec![
            json!({ "sessionId": "a" }),
            json!({ "sessionId": "b", "lost": true }),
            json!({ "sessionId": "c", "lost": true }),
        ];
        assert_eq!(chain(&e, "c"), vec!["b", "c"]);
        assert_eq!(chain(&e, "d"), vec!["b", "c", "d"]);
        assert_eq!(chain(&e[..1], "a"), vec!["a"]);
        assert_eq!(chain(&[], "x"), vec!["x"]);
    }

    /// Read-only size check on a real run log: CARRY_LOG=<activity.jsonl> CARRY_OUT=<file> cargo test -p ckanban-board
    /// carry::tests::size_of_a_real_log -- --ignored --nocapture
    #[test]
    #[ignore]
    fn size_of_a_real_log() {
        let Ok(log) = std::env::var("CARRY_LOG") else { return };
        let chat = crate::sessions::log_chat::read(Path::new(&log)).expect("log");
        let sids: Vec<String> = chat.sessions.iter().map(|(s, _)| s.clone()).collect();
        let entries = log_entries(Path::new(&log), &sids);
        let c = carry_text(&entries, CARRY_TOKENS, Some("search_chat fetches them")).expect("text");
        println!("sessions {} entries {} turns {} left out {} chars {} tokens {}", sids.len(), entries.len(), c.turns, c.left_out, js::len16(&c.text), c.tokens);
        if let Ok(out) = std::env::var("CARRY_OUT") {
            std::fs::write(out, &c.text).unwrap();
        }
    }
}
