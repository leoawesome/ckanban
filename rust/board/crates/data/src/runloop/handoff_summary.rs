//! `handoff_view` (`runloop/handoff.rs` re-exports it), here below the sessions crate so the chat routes can use it.

use serde_json::{Map, Value};

/// A hand-off entry of `earlierSessions` with its summary read back, for the chat (`sessions/routes.rs`).
pub fn handoff_view(dir: &std::path::Path, h: &Map<String, Value>) -> Map<String, Value> {
    let mut v = h.clone();
    if let Some(f) = h.get("summaryFile").and_then(Value::as_str).filter(|f| !f.contains('/') && !f.contains("..")) {
        v.insert("summary".into(), std::fs::read_to_string(dir.join(f)).map(Value::String).unwrap_or(Value::Null));
    }
    v
}
