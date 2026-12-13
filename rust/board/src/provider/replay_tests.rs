//! Codex's user messages (`provider/codex/translate.rs`, in the AI crate) read back as the replayed text of
//! `runloop/rules.rs` (moved here from the translator's tests, then from runloop's: those two crates don't see each
//! other).

use serde_json::json;

use crate::runloop::rules::replay_text;

#[test]
fn codex_user_messages_echo_as_read() {
    let mut t = super::codex::translate::Translator::default();
    let init = t.init(&json!({ "thread": { "id": "th1", "cwd": "/w" }, "model": "gpt-6.2-sol" }), "/x");
    assert_eq!(init["session_id"], "th1");
    let ev = t.notification("item/completed", &json!({ "item": { "type": "userMessage", "id": "u", "content": [{ "type": "text", "text": "hi" }] } }));
    assert_eq!(replay_text(&ev[0]).as_deref(), Some("hi"));
}
