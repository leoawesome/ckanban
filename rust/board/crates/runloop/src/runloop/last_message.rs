//! The user's last message when it got no answer, for the summary of a hand-over (`handoff.rs`): one a usage limit, an error
//! or Stop cut off would be lost with the old chat, and the user would be asked the same again.
//! Read from the end of the ticket's run log (`activity.jsonl`), at most `TAIL`: older messages than that aren't found.

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use serde_json::{Map, Value};

use super::handoff::{cap_chars, cap_words, handoff_text};
use super::limit::CONTINUE_TEXT;
use super::writer::{By, Writer};
use crate::runs::js;
use crate::sessions::log_chat::{REWIND, REWIND_UNDO};
use crate::sessions::markers;

const TAIL: u64 = 2 * 1024 * 1024;
const WORDS: usize = 500;

#[derive(Clone)]
pub(super) struct LastMessage {
    text: String,
    /// Words or a tool step came after it, but the run didn't get to its end.
    started: bool,
}

impl LastMessage {
    /// Its part of the summary. Quoted, so a heading in it isn't one of the summary's.
    pub fn section(&self) -> String {
        let head = if self.started { "The user's last message; work on it had started" } else { "The user's last message, not answered yet" };
        let text = cap_chars(&cap_words(&self.text, WORDS), WORDS * 8);
        let quoted: Vec<String> = text.lines().map(|l| format!("> {l}").trim_end().to_string()).collect();
        format!("## {head}\n{}\n\nCheck what was already done about it before you act, above all anything sent to someone.", quoted.join("\n"))
    }
}

/// The user's newest message in the run log at `file` when no run got to its end after it. `queued`: the ticket's
/// waiting messages; one that waits there reaches the next one by itself. Blocking.
pub(super) fn unanswered(file: &Path, queued: &[Map<String, Value>]) -> Option<LastMessage> {
    let mut last: Option<LastMessage> = None;
    let mut taken_back = None;
    // The first line is cut when the log is longer; it doesn't parse and is left out.
    for l in tail(file)?.lines().filter_map(|l| serde_json::from_str::<Map<String, Value>>(l).ok()) {
        let Some(ev) = l.get("event") else { continue };
        // A sub-agent's own events.
        if ev.get("parent_tool_use_id").is_some_and(Value::is_string) {
            continue;
        }
        match ev.get("type").and_then(Value::as_str) {
            Some("user") => {
                if let Some(text) = said_by_user(&l, ev) {
                    last = Some(LastMessage { text, started: false });
                }
            }
            Some("assistant") => {
                if let Some(m) = last.as_mut().filter(|_| worked(ev)) {
                    m.started = true;
                }
            }
            Some("result") if !js::truthy(ev.get("is_error")) && ev.get("subtype").and_then(Value::as_str) == Some("success") => last = None,
            // A rewind cuts the chat at a message of the user's, so their newest one always goes with it.
            Some(REWIND) => taken_back = last.take(),
            Some(REWIND_UNDO) => last = last.or(taken_back.take()),
            _ => {}
        }
    }
    last.filter(|m| !queued.iter().any(|q| q.get("text").and_then(Value::as_str).is_some_and(|t| js::trim(t) == m.text)))
}

/// The words of a log line that is a message of the user's; None for the board's, another ticket's or an AI's.
fn said_by_user(l: &Map<String, Value>, ev: &Value) -> Option<String> {
    let by = Writer::of(l).by;
    if !matches!(by, By::User | By::Form | By::Button | By::Old) {
        return None;
    }
    let m = markers::user_text(ev.get("message")?.get("content")?)?;
    let text = js::trim(&m.text);
    if m.kind != "text" || m.huddle.is_some() || text.is_empty() || text == CONTINUE_TEXT {
        return None;
    }
    // Lines of older boards don't say who wrote them.
    let takes_over = handoff_text("");
    let boards = || markers::from_ticket(text).is_some() || markers::from_automation(text).is_some() || takes_over.split_once(':').is_some_and(|(start, _)| text.starts_with(start));
    (by != By::Old || !boards()).then(|| text.to_string())
}

/// The AI did something: words or a tool step. The notice of a limit or an error is neither.
fn worked(ev: &Value) -> bool {
    let error = js::truthy(ev.get("error")) || js::truthy(ev.get("is_api_error_message")) || ev.pointer("/message/model").and_then(Value::as_str) == Some("<synthetic>");
    !error
        && ev.pointer("/message/content").and_then(Value::as_array).is_some_and(|c| {
            c.iter().any(|b| match b.get("type").and_then(Value::as_str) {
                Some("tool_use") => true,
                Some("text") => b.get("text").and_then(Value::as_str).is_some_and(|t| !js::trim(t).is_empty()),
                _ => false,
            })
        })
}

fn tail(file: &Path) -> Option<String> {
    let mut f = std::fs::File::open(file).ok()?;
    let len = f.metadata().ok()?.len();
    f.seek(SeekFrom::Start(len.saturating_sub(TAIL))).ok()?;
    let mut buf = Vec::new();
    f.take(TAIL).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::super::test_board::{Board, board, ticket};

    const LIMIT: &str = "You've hit your session limit · resets 5pm";
    const WAITS: &str = "## The user's last message, not answered yet\n";
    const STARTED: &str = "## The user's last message; work on it had started\n";

    fn said(text: &str, by: &str) -> (Value, Option<String>) {
        let text = format!("{text}\n\n<ckanban-context note=\"\">\n(Sent from the board's ticket chat.)\n</ckanban-context>");
        (json!({ "type": "user", "isReplay": true, "uuid": "u1", "session_id": "s", "message": { "role": "user", "content": [{ "type": "text", "text": text }] } }), (!by.is_empty()).then(|| by.to_string()))
    }
    fn plain(ev: Value) -> (Value, Option<String>) {
        (ev, None)
    }
    fn limit() -> [(Value, Option<String>); 2] {
        [
            plain(json!({ "type": "assistant", "error": "rate_limit", "message": { "model": "<synthetic>", "content": [{ "type": "text", "text": LIMIT }] } })),
            plain(json!({ "type": "result", "subtype": "success", "is_error": true, "result": LIMIT })),
        ]
    }
    fn words(t: &str) -> (Value, Option<String>) {
        plain(json!({ "type": "assistant", "message": { "model": "claude", "content": [{ "type": "text", "text": t }] } }))
    }
    fn step() -> (Value, Option<String>) {
        plain(json!({ "type": "assistant", "message": { "model": "claude", "content": [{ "type": "tool_use", "name": "Bash", "input": {} }] } }))
    }
    fn ended() -> (Value, Option<String>) {
        plain(json!({ "type": "result", "subtype": "success", "is_error": false, "result": "ok" }))
    }

    fn log(b: &Board, id: &str, events: &[(Value, Option<String>)]) {
        let text: String = events.iter().map(|(ev, by)| {
            let mut l = json!({ "run": 6, "at": "2026-12-12T06:49:58.276Z", "event": ev });
            if let Some(by) = by {
                l["by"] = json!(by);
            }
            format!("{l}\n")
        }).collect();
        std::fs::write(b.core.tickets.ticket_dir("b", id).join("activity.jsonl"), text).unwrap();
    }

    fn summary(b: &Board, id: &str) -> String {
        b.runs.handoff_summary("b", &b.runs.get("b", id).unwrap(), "claude", "codex", "limit")
    }

    fn of(events: &[(Value, Option<String>)]) -> String {
        let b = board();
        let id = ticket(&b, "Kitchen page", json!({ "body": "Update the prices.", "status": "review", "outcome": "limit" }));
        log(&b, &id, events);
        summary(&b, &id)
    }

    /// The answers and the limit came in the same second: the next one asked all of it again.
    #[tokio::test]
    async fn answers_cut_off_by_a_limit_go_to_the_next_one() {
        // `by` is missing on lines of older boards.
        for by in ["form", "user", "button", ""] {
            let [notice, end] = limit();
            let s = of(&[said("My answers:\n- Which price? → RM10,500", by), notice, end]);
            let at = s.find(WAITS).unwrap_or_else(|| panic!("{by}: {s}"));
            assert!(at > s.find("## Ticket").unwrap() && at < s.find("## Goal").unwrap(), "right after the ticket's title: {s}");
            assert!(s.contains("> - Which price? → RM10,500") && s.contains("Check what was already done about it before you act, above all anything sent to someone."), "{s}");
            assert!(!s.contains("ckanban-context"), "only the user's words: {s}");
        }
    }

    #[tokio::test]
    async fn a_message_with_work_begun_says_so_and_an_answered_one_stays_out() {
        let [notice, end] = limit();
        for begun in [step(), words("I'll look at the page first.")] {
            let s = of(&[said("Use blue", "user"), begun, notice.clone(), end.clone()]);
            assert!(s.contains(STARTED) && s.contains("> Use blue") && !s.contains(WAITS), "{s}");
        }
        for events in [
            vec![said("Use blue", "user"), words("Done."), ended()],
            // Answered, and the board's own next run is what stopped.
            vec![said("Use blue", "user"), words("Done."), ended(), said("The feature's family changed", "board"), notice.clone(), end.clone()],
        ] {
            assert!(!of(&events).contains("The user's last message"));
        }
    }

    #[tokio::test]
    async fn only_the_users_own_words_are_passed_on() {
        let [notice, end] = limit();
        for (text, by) in [
            ("continue", "board"), ("Look again", "board"), ("Message from ticket t_1 (\"Other\"): News", "ticket"), ("From a script", "unknown"),
            ("continue", ""), ("Message from ticket t_1 (\"Other\"): News", ""), ("Message from automation (\"W\"): News", ""),
            ("Continue the work on this ticket. You take over from Claude: the hand-off summary sent with this message says where it stands.", ""),
        ] {
            assert!(!of(&[said(text, by), notice.clone(), end.clone()]).contains("The user's last message"), "{by}: {text}");
            // One behind it still waits.
            let s = of(&[said("Use blue", "user"), notice.clone(), end.clone(), said(text, by), notice.clone(), end.clone()]);
            assert!(s.contains("> Use blue") && !s.contains(&format!("> {text}")), "{by}: {s}");
        }
        // A sub-agent's prompt is no message.
        let mut sub = said("Search the prices", "");
        sub.0["parent_tool_use_id"] = json!("x");
        assert!(!of(&[sub, notice.clone(), end.clone()]).contains("The user's last message"));
        // Taken back with Rewind.
        let back = plain(json!({ "type": "ckanban_rewind", "session_id": "s", "uuid": "u1" }));
        assert!(!of(&[said("Use blue", "user"), notice.clone(), end.clone(), back.clone()]).contains("The user's last message"));
        assert!(of(&[said("Use blue", "user"), notice, end, back, plain(json!({ "type": "ckanban_rewind_undo", "session_id": "s" }))]).contains("> Use blue"));
    }

    #[tokio::test]
    async fn one_that_waits_in_the_queue_isnt_said_twice_and_a_long_one_is_cut() {
        let b = board();
        let id = ticket(&b, "Kitchen page", json!({ "status": "review", "outcome": "limit", "queued": [{ "id": "m1", "text": "Use blue", "state": "held" }] }));
        let [notice, end] = limit();
        log(&b, &id, &[said("Use blue", "user"), notice.clone(), end.clone()]);
        assert!(!summary(&b, &id).contains("The user's last message"));
        log(&b, &id, &[said(&format!("{}last", "w ".repeat(700)), "user"), notice, end]);
        let s = summary(&b, &id);
        assert!(s.contains(WAITS) && !s.contains("last\n") && s.contains("Check what was already done"), "{s}");
    }

    #[tokio::test]
    async fn only_the_end_of_a_long_log_is_read() {
        let b = board();
        let id = ticket(&b, "Kitchen page", json!({ "status": "review", "outcome": "limit" }));
        let [notice, end] = limit();
        let big = words(&"x".repeat(3 * 1024 * 1024));
        log(&b, &id, &[said("Too far back", "user"), big.clone(), said("Use blue", "user"), notice.clone(), end.clone()]);
        assert!(summary(&b, &id).contains("> Use blue"));
        log(&b, &id, &[said("Too far back", "user"), big, notice, end]);
        assert!(!summary(&b, &id).contains("The user's last message"));
    }

    #[tokio::test]
    async fn the_last_result_is_never_a_note_of_the_board() {
        let b = board();
        let id = ticket(&b, "Kitchen page", json!({ "status": "review", "outcome": "limit" }));
        b.runs.note("b", &id, "Built the price table.");
        for note in [
            "Stuck: there are questions for you.", "Back to Review: its plan is stuck.", "Created by the run of t_1 (\"Prices\").", "Created as a main ticket, with 2 tasks.",
            "Made from an idea a run of t_1 (\"Prices\") left alone.", "Moved it to done by you.", "Changed tags by the run of t_1 (\"Prices\").", "Small job: a title.",
            "Usage limit hit: 5pm", "Handed off from Claude to Codex.",
        ] {
            b.runs.note("b", &id, note);
            let s = summary(&b, &id);
            assert!(s.contains("## Last result\nBuilt the price table.\n") && !s.contains(note), "{note}: {s}");
        }
        assert!(summary(&b, &id).contains("you don't have Claude's chat in mind, but can look things up in it with search_chat"));
    }
}
