//! "Try this": one thing the user can try that behaves differently since a run, from its result line's `tryIt`.
//!
//! What the ticket keeps: `tryIt`, the last finished run's `{at, text}` (null once a later run ends without one), and
//! `tryIts`, the newest `MAX_ENTRIES` of them for the chat. An empty `text` is the warning: the run changed files in
//! its folder but named nothing to try, which may mean it didn't do the task.

use std::path::Path;

use serde_json::{Map, Value, json};

use crate::runs::result::RunResult;

/// Entries a ticket keeps (the chat shows each one where it happened).
pub const MAX_ENTRIES: usize = 20;

/// The run used Claude's edit tools on a file inside `dir` (its copy of the folder, or the folder itself). Notes and
/// reports written elsewhere (the outputs folder) don't count.
pub fn edited_under(events: &[Value], dir: &Path) -> bool {
    let real = dir.canonicalize().ok();
    let inside = |p: &str| {
        let p = Path::new(p);
        p.starts_with(dir) || real.as_deref().is_some_and(|r| p.starts_with(r))
    };
    events.iter().filter(|e| e.get("type").and_then(Value::as_str) == Some("assistant")).any(|e| {
        e.get("message").and_then(|m| m.get("content")).and_then(Value::as_array).is_some_and(|c| {
            c.iter().any(|b| {
                b.get("type").and_then(Value::as_str) == Some("tool_use")
                    && matches!(b.get("name").and_then(Value::as_str), Some("Edit" | "Write" | "NotebookEdit" | "MultiEdit"))
                    && b.get("input").and_then(|i| i.get("file_path").or_else(|| i.get("notebook_path"))).and_then(Value::as_str).is_some_and(inside)
            })
        })
    })
}

/// The fields to write on the ticket as a run ends, None when nothing changes. `changed`: the run changed files in its
/// folder. Only a run that ends done gets an entry: one that names something to try, or one that changed files (then
/// an empty text, the warning).
pub fn patch(ticket: &Map<String, Value>, result: Option<&RunResult>, changed: bool, at: &str) -> Option<Map<String, Value>> {
    let text = result.filter(|r| r.status == "done").map(|r| r.try_it.clone().unwrap_or_default());
    let mut p = Map::new();
    match text {
        Some(t) if !t.is_empty() || changed => {
            let e = json!({ "at": at, "text": t });
            let mut list = ticket.get("tryIts").and_then(Value::as_array).cloned().unwrap_or_default();
            list.push(e.clone());
            let cut = list.len().saturating_sub(MAX_ENTRIES);
            p.insert("tryIt".into(), e);
            p.insert("tryIts".into(), Value::Array(list.split_off(cut)));
        }
        _ if ticket.get("tryIt").is_some_and(|v| !v.is_null()) => {
            p.insert("tryIt".into(), Value::Null);
        }
        _ => return None,
    }
    Some(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn res(status: &str, t: Option<&str>) -> RunResult {
        RunResult { status: status.into(), pr_url: None, pr_urls: vec![], summary: "s".into(), quiet: false, verdict: None, try_it: t.map(str::to_string), ideas: vec![], way: None, close_on_merge: None, acted: vec![] }
    }

    fn edit(name: &str, path: &str) -> Value {
        json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "name": name, "input": { "file_path": path } }] } })
    }

    #[test]
    fn only_edits_inside_the_folder_count() {
        let dir = Path::new("/no/such/copy");
        assert!(edited_under(&[edit("Edit", "/no/such/copy/src/a.rs")], dir));
        assert!(edited_under(&[edit("Write", "/no/such/copy/new.md")], dir));
        assert!(!edited_under(&[edit("Write", "/Users/x/.claude-kanban/outputs/report.md")], dir));
        assert!(!edited_under(&[edit("Read", "/no/such/copy/src/a.rs")], dir));
        assert!(!edited_under(&[], dir));
    }

    #[test]
    fn a_named_try_is_kept_and_listed() {
        let t = Map::new();
        let p = patch(&t, Some(&res("done", Some("Click Save twice"))), false, "2026-12-10T00:00:00Z").unwrap();
        assert_eq!(p["tryIt"], json!({ "at": "2026-12-10T00:00:00Z", "text": "Click Save twice" }));
        assert_eq!(p["tryIts"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn changed_files_without_a_try_warn() {
        let p = patch(&Map::new(), Some(&res("done", None)), true, "a").unwrap();
        assert_eq!(p["tryIt"]["text"], "");
        let p = patch(&Map::new(), Some(&res("done", Some(""))), true, "a").unwrap();
        assert_eq!(p["tryIt"]["text"], "");
    }

    #[test]
    fn nothing_changed_and_nothing_named_clears_or_skips() {
        assert!(patch(&Map::new(), Some(&res("done", Some(""))), false, "a").is_none());
        assert!(patch(&Map::new(), Some(&res("questions", Some("x"))), true, "a").is_none());
        assert!(patch(&Map::new(), None, true, "a").is_none());
        let mut t = Map::new();
        t.insert("tryIt".into(), json!({ "at": "a", "text": "x" }));
        let p = patch(&t, Some(&res("blocked", None)), true, "b").unwrap();
        assert_eq!(p["tryIt"], Value::Null);
        assert!(!p.contains_key("tryIts"));
    }

    #[test]
    fn the_list_keeps_the_newest() {
        let mut t = Map::new();
        t.insert("tryIts".into(), Value::Array((0..MAX_ENTRIES).map(|i| json!({ "at": i.to_string(), "text": "x" })).collect()));
        let p = patch(&t, Some(&res("done", Some("y"))), false, "new").unwrap();
        let l = p["tryIts"].as_array().unwrap();
        assert_eq!(l.len(), MAX_ENTRIES);
        assert_eq!(l[0]["at"], "1");
        assert_eq!(l.last().unwrap()["text"], "y");
    }
}
