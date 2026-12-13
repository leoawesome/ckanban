//! The text cleaning of `provider/clean.rs` (in the base crate) with Codex's rules (moved here from clean.rs's tests,
//! which sit in a crate below this one).

use std::borrow::Cow;

use crate::provider::clean::{TextRules, final_text};
use super::TEXT_RULES as RULES;

#[test]
fn a_command_line_becomes_a_note() {
    let c = RULES.clean("::browser-complete{title=\"Confirmed browser access unavailable\"}");
    assert_eq!(c.text, "");
    assert_eq!(c.notes, vec!["Browser step ended: Confirmed browser access unavailable"]);
    assert!(!c.has_text());
    assert_eq!(RULES.answer("::browser-complete{title=\"x\"}"), None);
}

#[test]
fn other_commands_are_hidden_and_words_stay() {
    let c = RULES.clean("Checked it.\n  ::open-panel[Files]{path='/a' }\nDone.");
    assert_eq!(c.text, "Checked it.\nDone.");
    assert!(c.notes.is_empty());
    // Not a whole line, or not a command: left alone (and borrowed).
    for t in ["Use `::browser-complete{}` when done", "a::b{c}", "::{x}", "::9x{}", "no colons"] {
        assert!(matches!(RULES.clean(t).text, Cow::Borrowed(_)), "{t}");
    }
    assert_eq!(RULES.clean("::browser-complete{}").notes, vec!["Browser step ended"]);
    assert_eq!(RULES.clean("::browser-complete{id=1 title=\"Said \\\"hi\\\"\"}").notes, vec!["Browser step ended: Said \"hi\""]);
}

#[test]
fn the_answer_skips_a_command_only_message() {
    let ev = |t: &str| serde_json::json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": t }] } });
    let events = vec![ev("The answer."), ev("::browser-complete{title=\"x\"}")];
    assert_eq!(final_text(&RULES, &events), "The answer.");
    assert_eq!(final_text(&TextRules::none("claude"), &events), "::browser-complete{title=\"x\"}");
}
