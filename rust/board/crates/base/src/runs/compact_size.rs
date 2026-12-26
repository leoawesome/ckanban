//! The size at which Claude's chats really get summarised, learned from the board's own runs. Claude Code summarises a
//! chat long before the window its `/context` names is full, and says so only afterwards (`compact_boundary`). The newest
//! size per model is kept in `<data>/compact-sizes.json`. Only a cache: missing or damaged, the Context panel counts
//! against the window as Claude reports it.

use std::path::PathBuf;

use parking_lot::Mutex;
use serde_json::{Map, Value, json};

use super::js;

/// A size learned longer ago says nothing any more (Claude Code or the plan may have changed).
const KEEP_MS: f64 = 14.0 * 24.0 * 3600.0 * 1000.0;

/// The model's name without its window ("claude-opus-5-6[1m]" is "claude-opus-5-6").
fn model_key(model: &str) -> &str {
    let m = js::trim(model);
    m.strip_suffix("[1m]").unwrap_or(m)
}

pub struct CompactSizes {
    file: Option<PathBuf>,
    /// model → `{ "tokens", "at" }`; read from the file once.
    sizes: Mutex<Option<Map<String, Value>>>,
}

impl CompactSizes {
    /// `<data>/compact-sizes.json`, or None to keep them in memory only.
    pub fn new(file: Option<PathBuf>) -> Self {
        CompactSizes { file, sizes: Mutex::new(None) }
    }

    fn load(&self) -> Map<String, Value> {
        let saved = self.file.as_ref().and_then(|f| std::fs::read_to_string(f).ok()).and_then(|t| js::parse(&t));
        match saved.and_then(|v| v.get("sizes").cloned()) {
            Some(Value::Object(m)) => m,
            _ => Map::new(),
        }
    }

    /// Learns from an event of a run on `model`: an automatic summary of the main chat (not a helper's, not the user's own
    /// `/compact`). True when it did.
    pub fn learn(&self, model: &str, ev: &Value) -> bool {
        let is = |k: &str, v: &str| ev.get(k).and_then(Value::as_str) == Some(v);
        if !is("type", "system") || !is("subtype", "compact_boundary") || js::truthy(ev.get("parent_tool_use_id")) || model_key(model).is_empty() {
            return false;
        }
        let Some(meta) = ev.get("compact_metadata").filter(|m| m.get("trigger").and_then(Value::as_str) == Some("auto")) else { return false };
        let Some(tokens) = meta.get("pre_tokens").and_then(Value::as_u64).filter(|n| *n > 0) else { return false };
        let saved = {
            let mut g = self.sizes.lock();
            let m = g.get_or_insert_with(|| self.load());
            m.insert(model_key(model).to_string(), json!({ "tokens": tokens, "at": ckanban_core::time::iso(ckanban_core::time::now_ms()) }));
            m.clone()
        };
        if let Some(f) = &self.file {
            let text = serde_json::to_string_pretty(&json!({ "sizes": saved })).unwrap_or_default();
            if let Err(e) = ckanban_core::atomic::atomic_write(f, text) {
                eprintln!("couldn't save the size chats get summarised at {e}");
            }
        }
        true
    }

    /// How many tokens a chat on `model` had when one was last summarised, when that is under 14 days ago.
    pub fn size(&self, model: &str) -> Option<f64> {
        let mut g = self.sizes.lock();
        let e = g.get_or_insert_with(|| self.load()).get(model_key(model))?;
        let at = e.get("at").and_then(Value::as_str).and_then(ckanban_core::time::parse_date)?;
        let tokens = e.get("tokens").and_then(Value::as_f64).filter(|n| *n > 0.0)?;
        (ckanban_core::time::now_ms() - at < KEEP_MS).then_some(tokens)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary(trigger: &str, tokens: u64) -> Value {
        json!({ "type": "system", "subtype": "compact_boundary", "compact_metadata": { "trigger": trigger, "pre_tokens": tokens } })
    }

    #[test]
    fn learns_the_newest_automatic_summary_of_the_main_chat() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("compact-sizes.json");
        let c = CompactSizes::new(Some(f.clone()));
        assert_eq!(c.size("claude-opus-5-6"), None);
        assert!(!c.learn("claude-opus-5-6", &summary("manual", 90_000)));
        let mut helper = summary("auto", 80_000);
        helper["parent_tool_use_id"] = json!("toolu_1");
        assert!(!c.learn("claude-opus-5-6", &helper));
        assert!(!c.learn("", &summary("auto", 80_000)));
        assert_eq!(c.size("claude-opus-5-6"), None);
        assert!(c.learn("claude-opus-5-6[1m]", &summary("auto", 385_000)));
        assert!(c.learn("claude-opus-5-6", &summary("auto", 367_000)));
        assert_eq!(c.size("claude-opus-5-6[1m]"), Some(367_000.0));
        assert_eq!(c.size("claude-sonnet-5-6"), None);
        // Kept over a restart; a damaged file or an old entry is as if nothing was learned.
        assert_eq!(CompactSizes::new(Some(f.clone())).size("claude-opus-5-6"), Some(367_000.0));
        std::fs::write(&f, "{ oops").unwrap();
        assert_eq!(CompactSizes::new(Some(f.clone())).size("claude-opus-5-6"), None);
        std::fs::write(&f, r#"{"sizes":{"claude-opus-5-6":{"tokens":367000,"at":"2026-12-01T00:00:00.000Z"}}}"#).unwrap();
        let old = CompactSizes::new(Some(f));
        assert_eq!(old.size("claude-opus-5-6").is_some(), ckanban_core::time::now_ms() - ckanban_core::time::parse_date("2026-12-01T00:00:00.000Z").unwrap() < KEEP_MS);
    }
}
