//! Which models are new here, for the "New" tag on an AI's card and the line after an update. Every model an AI listed
//! is kept in `<data>/ai-models-seen.json`; one that wasn't there before is new for `NEW_FOR_MS`. The first list of an
//! AI only fills the file, so nothing is new then. A list that gets shorter (signed out) forgets nothing. The file
//! holds one short line per model ever listed, a few dozen in all.

use std::path::PathBuf;

use parking_lot::Mutex;
use serde_json::{Map, Value, json};

use ckanban_core::time::{iso, now_ms, parse_date};

/// As long as a run's "new version" mark (`NEW_VERSION_DAYS` in `web/src/lib/models.ts`).
const NEW_FOR_MS: f64 = 7.0 * 24.0 * 3600_000.0;

pub struct NewModels {
    file: PathBuf,
    /// AI → model → when it first showed up (ISO), or null for one that was there from the start.
    seen: Mutex<Option<Map<String, Value>>>,
}

impl NewModels {
    pub fn new(file: PathBuf) -> Self {
        NewModels { file, seen: Mutex::new(None) }
    }

    /// Remembers the models of one `/api/providers` entry and answers the labels of its new ones, in its order. An
    /// older model the AI starts to list isn't new. Blocking.
    pub fn note(&self, entry: &Value) -> Vec<String> {
        self.note_at(entry, now_ms())
    }

    fn note_at(&self, entry: &Value, now: f64) -> Vec<String> {
        let id = entry["id"].as_str().unwrap_or("");
        let models: Vec<(&str, &Value)> = entry["models"].as_array().into_iter().flatten().filter_map(|m| Some((m.get("resolved").and_then(Value::as_str).or_else(|| m["id"].as_str())?, m))).collect();
        // Claude's built-in names stand in until Claude Code has answered: they say nothing about what is new.
        let stand_in = id == super::CLAUDE && !models.iter().any(|(_, m)| m.get("resolved").is_some());
        if models.is_empty() || stand_in {
            return Vec::new();
        }
        let mut g = self.seen.lock();
        let all = g.get_or_insert_with(|| {
            let saved = std::fs::read_to_string(&self.file).ok().and_then(|t| crate::runs::js::parse(&t));
            saved.and_then(|v| v.get("seen").and_then(Value::as_object).cloned()).unwrap_or_default()
        });
        let first = !all.get(id).is_some_and(Value::is_object);
        let mut seen = all.get(id).and_then(Value::as_object).cloned().unwrap_or_default();
        let before = seen.len();
        for (key, m) in &models {
            if !seen.contains_key(*key) {
                let old = first || m.get("older") == Some(&Value::Bool(true));
                seen.insert(key.to_string(), if old { Value::Null } else { json!(iso(now)) });
            }
        }
        let mut out: Vec<String> = Vec::new();
        for (key, m) in &models {
            let at = seen.get(*key).and_then(Value::as_str).and_then(parse_date);
            let label = m["label"].as_str().unwrap_or(key).to_string();
            if at.is_some_and(|at| now - at < NEW_FOR_MS) && m.get("older").is_none() && !out.contains(&label) {
                out.push(label);
            }
        }
        if seen.len() != before {
            all.insert(id.to_string(), Value::Object(seen));
            let text = serde_json::to_string_pretty(&json!({ "seen": all })).unwrap_or_default();
            if let Err(e) = ckanban_core::atomic::atomic_write(&self.file, text + "\n") {
                eprintln!("couldn't save which models were seen {e}");
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_model_that_shows_up_later_is_new() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("ai-models-seen.json");
        let n = NewModels::new(f.clone());
        let e = |ids: &[&str]| json!({ "id": "grok", "models": ids.iter().map(|i| json!({ "id": i, "label": i.to_uppercase() })).collect::<Vec<_>>() });
        assert!(n.note_at(&e(&["a", "b"]), 1000.0).is_empty());
        assert_eq!(n.note_at(&e(&["c", "a"]), 2000.0), ["C"]);
        // Signed out for a moment, then back; a fresh daemon reads the same file.
        assert!(n.note_at(&e(&[]), 2500.0).is_empty());
        let n = NewModels::new(f);
        assert_eq!(n.note_at(&e(&["a", "b", "c"]), 3000.0), ["C"]);
        assert!(n.note_at(&e(&["a", "b", "c"]), 2000.0 + NEW_FOR_MS).is_empty());
    }

    #[test]
    fn claudes_built_in_names_dont_count_and_an_alias_follows_its_version() {
        let dir = tempfile::tempdir().unwrap();
        let n = NewModels::new(dir.path().join("s.json"));
        let opus = |v: &str| json!({ "id": "claude", "models": [{ "id": "opus", "label": v, "resolved": v }, { "id": "old", "label": "old", "resolved": format!("before-{v}"), "older": true }] });
        assert!(n.note_at(&json!({ "id": "claude", "models": [{ "id": "opus", "label": "Opus 5.5" }] }), 1.0).is_empty());
        assert!(n.note_at(&opus("Opus 5.6"), 2.0).is_empty());
        assert_eq!(n.note_at(&opus("Opus 5.7"), 3.0), ["Opus 5.7"]);
    }
}
