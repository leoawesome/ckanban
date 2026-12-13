//! The shared check that no AI's own commands reach the user (`clean.rs`): for every provider id the board knows
//! (`PROVIDER_IDS`) it feeds that AI's live event samples through its translator and its history samples through its
//! chat reader, and checks the chat text, the card's live line, the run-log chat, the final text, the turn texts and the
//! card summary for a raw command line (`::name{...}`).
//!
//! A new AI must add its cleaning entry (`Provider::text_rules`, `clean::rules_for`) and its samples here
//! (`samples`): without either the test fails. The samples of an AI with rules must hold each command it names.

use std::sync::Arc;

use regex::Regex;
use serde_json::{Value, json};

use super::{PROVIDER_IDS, Provider, Providers, clean};
use crate::runs::activity::summarize_event;

/// A command line as an AI writes it for its own app, found independently of `clean.rs`.
fn leaks(text: &str) -> bool {
    static RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"(?m)^\s*::[A-Za-z][\w-]*(\[[^\]\n]*\])?\{").unwrap());
    RE.is_match(text)
}

/// One AI's samples: its run events as the board logs them (after its translator), and one stored conversation.
struct Samples {
    events: Vec<Value>,
    /// The raw text the AI wrote in those events (to check it holds the AI's commands).
    raw: String,
    history: &'static str,
}

/// A real Codex message from a fattinterior ticket (t_20261212_5pjl, 12 Dec 2026), as its rollout file holds it.
const CODEX_BROWSER_LINE: &str = r#"{"timestamp":"2026-12-12T06:57:05.346Z","ordinal":187,"type":"event_msg","payload":{"type":"item_completed","thread_id":"01a26906-cfdb-7473-b994-fb4b7767ac89","turn_id":"01a26908-d0a7-75a2-888e-d7231fb19fa2","item":{"type":"AgentMessage","id":"msg_047a9a67642a9c76016b1cf04117a087d08e9a1647426052a8","content":[{"type":"Text","text":"::browser-complete{title=\"Confirmed browser access unavailable\"}"}],"phase":"commentary"},"content_token_count":13,"started_at_ms":1797058625073,"completed_at_ms":1797058625345}}"#;
const CODEX_OTHER_LINE: &str = r#"{"timestamp":"2026-12-12T06:57:06.000Z","type":"event_msg","payload":{"type":"item_completed","turn_id":"01a26908-d0a7-75a2-888e-d7231fb19fa2","item":{"type":"AgentMessage","id":"msg_2","content":[{"type":"Text","text":"Checked the page.\n::open-panel[Files]{path=\"/w\"}"}],"phase":"final_answer"}}}"#;

fn codex_history() -> &'static str {
    let s = format!("{}{CODEX_BROWSER_LINE}\n{CODEX_OTHER_LINE}\n", include_str!("../../crates/ais/src/provider/codex/history/fixtures/probe-turns.jsonl"));
    Box::leak(s.into_boxed_str())
}

fn codex_samples() -> Samples {
    let mut t = super::codex::translate::Translator::default();
    let mut events = vec![t.init(&json!({ "thread": { "id": "th1", "cwd": "/w" }, "model": "gpt-6.2-sol" }), "/w")];
    let mut raw = String::new();
    t.turn_started();
    let mut message = |t: &mut super::codex::translate::Translator, id: &str, text: &str, phase: &str, events: &mut Vec<Value>| {
        events.extend(t.notification("item/started", &json!({ "item": { "type": "agentMessage", "id": id } })));
        // Streamed in small pieces, cut inside the command.
        for piece in text.as_bytes().chunks(7) {
            events.extend(t.notification("item/agentMessage/delta", &json!({ "itemId": id, "delta": String::from_utf8_lossy(piece) })));
        }
        events.extend(t.notification("item/completed", &json!({ "item": { "type": "agentMessage", "id": id, "text": text, "phase": phase } })));
        raw.push_str(text);
        raw.push('\n');
    };
    message(&mut t, "m1", "Looking at the page.", "commentary", &mut events);
    message(&mut t, "m2", "::browser-complete{title=\"Confirmed browser access unavailable\"}", "commentary", &mut events);
    message(&mut t, "m3", "Done.\n::open-panel{path=\"/w\"}", "final_answer", &mut events);
    events.extend(t.notification("turn/completed", &json!({ "turn": { "id": "u1", "status": "completed" } })));
    // A turn whose only words are a command: no answer.
    t.turn_started();
    message(&mut t, "m4", "::browser-complete{title=\"Stopped browser work\"}", "final_answer", &mut events);
    events.extend(t.notification("turn/completed", &json!({ "turn": { "id": "u2", "status": "completed" } })));
    Samples { events, raw, history: codex_history() }
}

/// An ACP agent's real capture (`<ai>/fixtures/acp-updates.jsonl`) through the shared translator.
fn acp_samples(d: &dyn super::acp::dialect::Dialect, updates: &str, history: &'static str) -> Samples {
    let mut t = super::acp::translate::Translator::new(d.id());
    let mut events = vec![t.init("s1", &json!({}), "/w")];
    let mut raw = String::new();
    for line in updates.lines().filter(|l| !l.trim().is_empty()) {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if let Some(u) = v.pointer("/params/update") {
            if let Some(text) = u.pointer("/content/text").and_then(Value::as_str) {
                raw.push_str(text);
            }
            events.extend(t.update(d, u));
        }
    }
    events.extend(t.result(&json!({ "stopReason": "end_turn" })));
    Samples { events, raw, history }
}

fn claude_samples() -> Samples {
    let text = "I read the file and fixed the test.";
    let events = vec![
        json!({ "type": "system", "subtype": "init", "session_id": "c1", "model": "claude-opus-5-5", "cwd": "/w" }),
        json!({ "type": "assistant", "message": { "id": "a1", "role": "assistant", "content": [{ "type": "text", "text": text }] }, "session_id": "c1", "parent_tool_use_id": null }),
        json!({ "type": "result", "subtype": "success", "result": text, "session_id": "c1" }),
    ];
    let history = concat!(
        r#"{"type":"user","uuid":"u1","timestamp":"2026-12-12T00:00:00Z","message":{"role":"user","content":"Fix the test"}}"#, "\n",
        r#"{"type":"assistant","uuid":"a1","timestamp":"2026-12-12T00:00:01Z","message":{"role":"assistant","content":[{"type":"text","text":"I read the file and fixed the test."}]}}"#, "\n",
    );
    Samples { events, raw: text.into(), history }
}

/// Every AI's samples. A new AI adds its own here.
fn samples(id: &str) -> Option<Samples> {
    Some(match id {
        super::CLAUDE => claude_samples(),
        super::CODEX => codex_samples(),
        super::GEMINI => acp_samples(&super::gemini::GeminiDialect::new("agy"), include_str!("../../crates/ais/src/provider/gemini/fixtures/acp-updates.jsonl"), include_str!("../../crates/ais/src/provider/gemini/fixtures/transcript_full.jsonl")),
        super::GROK => acp_samples(&super::grok::GrokDialect::new("grok"), include_str!("../../crates/ais/src/provider/grok/fixtures/acp-updates.jsonl"), include_str!("../../crates/ais/src/provider/grok/fixtures/transcript.jsonl")),
        _ => return None,
    })
}

fn texts_of(entries: &[Value]) -> Vec<String> {
    entries.iter().filter_map(|e| e.get("text").and_then(Value::as_str).map(str::to_string)).collect()
}

fn check(what: &str, id: &str, texts: impl IntoIterator<Item = String>) {
    for t in texts {
        assert!(!leaks(&t), "{id}: a raw command reached {what}: {t:?}");
    }
}

#[test]
fn no_ais_own_commands_reach_the_user() {
    super::install_ais();
    let providers = Providers::new("claude");
    let dir = tempfile::tempdir().unwrap();
    for id in PROVIDER_IDS {
        let rules = clean::rules_for(id).unwrap_or_else(|| panic!("{id} has no cleaning entry (clean::rules_for)"));
        let p: Arc<dyn Provider> = providers.get(id).unwrap_or_else(|| panic!("{id} is not registered"));
        assert_eq!(p.text_rules().ai, id, "{id}'s Provider::text_rules is another AI's");
        assert!(std::ptr::eq(p.text_rules(), rules), "{id}: Provider::text_rules and clean::rules_for differ");
        let s = samples(id).unwrap_or_else(|| panic!("{id} has no leak samples (leak_tests::samples)"));
        assert!(!s.events.is_empty() && !s.history.is_empty(), "{id}: empty samples");
        for r in rules.rules.iter().filter(|r| r.name != "*") {
            assert!(s.raw.contains(&format!("::{}{{", r.name)) && s.history.contains(&format!("::{}{{", r.name)), "{id}: samples lack its command ::{}", r.name);
        }

        // Run events: the AI's words, the card's live line, the answer.
        for e in &s.events {
            let blocks = e.pointer("/message/content").and_then(Value::as_array).cloned().unwrap_or_default();
            check("a run event's text", id, blocks.iter().filter_map(|b| b.get("text").and_then(Value::as_str).map(str::to_string)));
            check("the draft", id, e.pointer("/event/delta/text").and_then(Value::as_str).map(str::to_string));
            check("the card's live line", id, summarize_event(e, false));
        }
        let draft: String = s.events.iter().filter_map(|e| e.pointer("/event/delta/text").and_then(Value::as_str)).collect();
        check("the draft", id, [draft]);
        check("the final text", id, [p.final_text(&s.events)]);
        check("a turn's text", id, p.turn_texts(&s.events));

        // The chat read from the board's run log.
        let log = dir.path().join(format!("{id}.activity.jsonl"));
        let lines: String = s.events.iter().map(|e| json!({ "run": 1, "at": "2026-12-12T00:00:00Z", "event": e }).to_string() + "\n").collect();
        std::fs::write(&log, lines).unwrap();
        let chat = crate::sessions::log_chat::read(&log).expect("run-log chat");
        for (_, parsed) in &chat.sessions {
            check("the run-log chat", id, texts_of(&parsed.entries));
        }

        // The chat history and the card summary, through the AI's own reader.
        let mut reader = super::chat_files(id, Some(dir.path())).unwrap().reader();
        reader.feed(s.history.as_bytes());
        let parsed = reader.result();
        assert!(!parsed.entries.is_empty(), "{id}: the history sample read as nothing");
        check("the chat history", id, texts_of(&parsed.entries));
        check("the card summary", id, parsed.last_message.get("text").and_then(Value::as_str).map(str::to_string));
        check("the title", id, parsed.title.as_str().map(str::to_string));
    }
}

#[test]
fn codex_browser_line_reads_as_a_small_note() {
    super::install_ais();
    let s = codex_samples();
    let mut reader = super::chat_files(super::CODEX, None).unwrap().reader();
    reader.feed(s.history.as_bytes());
    let p = reader.result();
    let note = p.entries.iter().find(|e| e["kind"] == "board" && e["text"].as_str().is_some_and(|t| t.starts_with("Browser step"))).expect("note row");
    assert_eq!(note["text"], "Browser step ended: Confirmed browser access unavailable");
    assert_eq!(note["role"], "assistant");
    // The live events: a note event for the live line, and the command-only turn has no answer.
    let notes: Vec<&Value> = s.events.iter().filter(|e| e["subtype"] == "ai_note").collect();
    assert_eq!(notes.len(), 2);
    assert_eq!(summarize_event(notes[0], false).as_deref(), Some("Browser step ended: Confirmed browser access unavailable"));
    let results: Vec<&str> = s.events.iter().filter(|e| e["type"] == "result").filter_map(|e| e["result"].as_str()).collect();
    assert_eq!(results, vec!["Done.", ""]);
    // The first turn's answer is its final answer, without the hidden command.
    let draft: String = s.events.iter().filter_map(|e| e.pointer("/event/delta/text").and_then(Value::as_str)).collect();
    assert_eq!(draft, "Looking at the page.Done.\n");
}
