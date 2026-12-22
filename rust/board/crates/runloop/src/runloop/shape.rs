//! The shape check: a ticket with `shapeCheck` on builds a rough version first and stops for the user's look. The run
//! ends with status "questions" and `shape: {note, screenshots}` in its result line; the board adds the files the
//! ticket's change touches (from version history, or Claude's edits in a plain folder) and keeps it on the ticket:
//! `shape`, the waiting check (null once a later run ends without one), and `shapeChecks`, the newest `MAX_ENTRIES`
//! for the chat. The user answers in the chat ("Shape is right, finish it" or what to change); the run's prompt says
//! what to do then (`prompts::rules::shape_rule`).
//!
//! Only standalone tickets: not a main ticket, not a task (`on`).

use std::path::Path;
use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::RunLoop;
use crate::git::landing::Session;
use crate::git::repo::RepoKind;
use crate::runs::result::{RunResult, parse_result};

/// Shape checks a ticket keeps (the chat shows each one where it happened).
pub const MAX_ENTRIES: usize = 10;
/// Files listed in one shape check; the rest are counted in `moreFiles`.
pub const MAX_FILES: usize = 100;
/// Screenshots kept in one shape check.
pub const MAX_SHOTS: usize = 4;

/// The shape check applies to this ticket: switched on, and a standalone ticket (not a main ticket, not a task).
pub fn on(t: &Map<String, Value>) -> bool {
    let yes = |k: &str| t.get(k) == Some(&Value::Bool(true));
    yes("shapeCheck") && !yes("main") && !yes("tool")
}

/// A screenshot's name inside the ticket's outputs folder, from what the run wrote (a name, or a path into the
/// folder). None: not an image, or a path that leaves the folder.
pub fn shot_name(raw: &str) -> Option<String> {
    let raw = raw.trim();
    let name = match raw.rfind("/outputs/") {
        Some(i) => &raw[i + "/outputs/".len()..],
        None => raw,
    };
    let lower = name.to_ascii_lowercase();
    let image = [".png", ".jpg", ".jpeg", ".gif", ".webp"].iter().any(|e| lower.ends_with(e));
    let safe = !name.is_empty() && !name.starts_with('/') && !name.split('/').any(|p| p.is_empty() || p == "." || p == "..") && !name.contains('\\');
    (image && safe).then(|| name.to_string())
}

/// The files Claude's edit tools wrote inside `dir`, relative to it, in order of first edit (a plain folder has no
/// version history to compare with).
pub fn edited_paths(events: &[Value], dir: &Path) -> Vec<String> {
    let real = dir.canonicalize().ok();
    let rel = |p: &str| -> Option<String> {
        let p = Path::new(p);
        p.strip_prefix(dir).ok().or_else(|| real.as_deref().and_then(|r| p.strip_prefix(r).ok())).map(|r| r.to_string_lossy().into_owned())
    };
    let mut out: Vec<String> = Vec::new();
    for e in events.iter().filter(|e| e.get("type").and_then(Value::as_str) == Some("assistant")) {
        let Some(content) = e.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) else { continue };
        for b in content {
            let edit = b.get("type").and_then(Value::as_str) == Some("tool_use")
                && matches!(b.get("name").and_then(Value::as_str), Some("Edit" | "Write" | "NotebookEdit" | "MultiEdit"));
            let path = b.get("input").and_then(|i| i.get("file_path").or_else(|| i.get("notebook_path"))).and_then(Value::as_str);
            if edit && let Some(r) = path.and_then(rel).filter(|r| !r.is_empty()) && !out.contains(&r) {
                out.push(r);
            }
        }
    }
    out
}

/// The files list a shape check keeps: `{path, lines}` (`lines` null for a binary file or a plain folder).
pub fn files_json(stats: Vec<(Option<u64>, String)>) -> Vec<Value> {
    stats.into_iter().map(|(n, p)| json!({ "path": p, "lines": n })).collect()
}

/// The fields to write on the ticket as a run ends, None when nothing changes. `files`: what the change touches,
/// worked out before (`RunLoop::shape_files`).
pub fn patch(ticket: &Map<String, Value>, result: Option<&RunResult>, files: Option<Vec<Value>>, at: &str) -> Option<Map<String, Value>> {
    let shape = result.filter(|r| r.status == "questions").and_then(|r| r.shape.as_ref()).filter(|_| on(ticket));
    let mut p = Map::new();
    match shape {
        Some(s) => {
            let note = s.get("note").and_then(Value::as_str).map(str::trim).unwrap_or("");
            let shots: Vec<Value> = s
                .get("screenshots")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).filter_map(shot_name).take(MAX_SHOTS).map(Value::String).collect())
                .unwrap_or_default();
            let mut files = files.unwrap_or_default();
            let more = files.len().saturating_sub(MAX_FILES);
            files.truncate(MAX_FILES);
            let e = json!({ "at": at, "note": note, "screenshots": shots, "files": files, "moreFiles": more });
            let mut list = ticket.get("shapeChecks").and_then(Value::as_array).cloned().unwrap_or_default();
            list.push(e.clone());
            let cut = list.len().saturating_sub(MAX_ENTRIES);
            p.insert("shape".into(), e);
            p.insert("shapeChecks".into(), Value::Array(list.split_off(cut)));
        }
        None if ticket.get("shape").is_some_and(|v| !v.is_null()) => {
            p.insert("shape".into(), Value::Null);
        }
        None => return None,
    }
    Some(p)
}

impl RunLoop {
    /// The files a shape check lists, worked out after a run that ends with one on a ticket where it applies (None
    /// otherwise). Git runs as child processes; the ticket and board files are read on the blocking pool.
    pub(super) async fn shape_files(self: &Arc<Self>, slug: &str, id: &str, session: &Session, events: &[Value]) -> Option<Vec<Value>> {
        parse_result(&self.provider.final_text(events)).and_then(|r| r.shape)?;
        let me = self.clone();
        let (s, i) = (slug.to_string(), id.to_string());
        let (profile, t) = tokio::task::spawn_blocking(move || Some((me.profile(&s)?, me.get(&s, &i)?)))
            .await
            .ok()
            .flatten()?;
        if !on(&t.json) {
            return None;
        }
        let plain = session.in_place && matches!(session.repo, RepoKind::Plain | RepoKind::Empty);
        let stats = if plain { None } else { super::review_size::change_stats(&profile, &Value::Object(t.json.clone())).await };
        Some(match stats {
            Some(st) => files_json(st),
            None => edited_paths(events, &session.dir).into_iter().map(|p| json!({ "path": p, "lines": null })).collect(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn res(status: &str, shape: Option<Value>) -> RunResult {
        RunResult { status: status.into(), pr_url: None, pr_urls: vec![], summary: "s".into(), quiet: false, verdict: None, try_it: None, ideas: vec![], shape, way: None }
    }

    fn ticket(extra: Value) -> Map<String, Value> {
        let mut t = json!({ "shapeCheck": true });
        t.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        t.as_object().unwrap().clone()
    }

    #[test]
    fn only_standalone_tickets_with_it_on() {
        assert!(on(&ticket(json!({}))));
        assert!(!on(&ticket(json!({ "main": true }))));
        assert!(!on(&ticket(json!({ "tool": true }))));
        assert!(!on(json!({ "shapeCheck": null }).as_object().unwrap()));
    }

    #[test]
    fn screenshot_names_stay_in_the_outputs_folder() {
        assert_eq!(shot_name("shape.png").as_deref(), Some("shape.png"));
        assert_eq!(shot_name("/Users/x/.claude-kanban/profiles/b/tickets/t/outputs/shots/a.PNG").as_deref(), Some("shots/a.PNG"));
        assert!(shot_name("../secret.png").is_none());
        assert!(shot_name("/etc/x.png").is_none());
        assert!(shot_name("notes.md").is_none());
        assert!(shot_name("").is_none());
    }

    #[test]
    fn edits_inside_the_folder_are_listed_once() {
        let edit = |p: &str| json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "name": "Write", "input": { "file_path": p } }] } });
        let dir = Path::new("/no/such/copy");
        let ev = [edit("/no/such/copy/a.ts"), edit("/elsewhere/b.md"), edit("/no/such/copy/a.ts"), edit("/no/such/copy/web/c.tsx")];
        assert_eq!(edited_paths(&ev, dir), vec!["a.ts".to_string(), "web/c.tsx".to_string()]);
    }

    #[test]
    fn a_shape_is_kept_and_listed() {
        let shape = json!({ "note": " tickets get shapeCheck ", "screenshots": ["a.png", "../x.png", "b.txt"] });
        let files = files_json(vec![(Some(12), "src/a.rs".into()), (None, "logo.png".into())]);
        let p = patch(&ticket(json!({})), Some(&res("questions", Some(shape))), Some(files), "t1").unwrap();
        assert_eq!(p["shape"]["note"], "tickets get shapeCheck");
        assert_eq!(p["shape"]["screenshots"], json!(["a.png"]));
        assert_eq!(p["shape"]["files"], json!([{ "path": "src/a.rs", "lines": 12 }, { "path": "logo.png", "lines": null }]));
        assert_eq!(p["shape"]["moreFiles"], 0);
        assert_eq!(p["shapeChecks"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn no_shape_when_off_or_not_asking() {
        let shape = json!({ "note": "n" });
        assert!(patch(json!({}).as_object().unwrap(), Some(&res("questions", Some(shape.clone()))), None, "a").is_none());
        assert!(patch(&ticket(json!({})), Some(&res("done", Some(shape))), None, "a").is_none());
        let waiting = ticket(json!({ "shape": { "at": "a" }, "shapeChecks": [{ "at": "a" }] }));
        let p = patch(&waiting, Some(&res("done", None)), None, "b").unwrap();
        assert_eq!(p["shape"], Value::Null);
        assert!(!p.contains_key("shapeChecks"));
    }

    #[test]
    fn long_lists_are_cut() {
        let files = files_json((0..MAX_FILES + 5).map(|i| (Some(1), format!("f{i}"))).collect());
        let mut t = ticket(json!({}));
        t.insert("shapeChecks".into(), Value::Array((0..MAX_ENTRIES).map(|i| json!({ "at": i.to_string() })).collect()));
        let p = patch(&t, Some(&res("questions", Some(json!({})))), Some(files), "new").unwrap();
        assert_eq!(p["shape"]["files"].as_array().unwrap().len(), MAX_FILES);
        assert_eq!(p["shape"]["moreFiles"], 5);
        let l = p["shapeChecks"].as_array().unwrap();
        assert_eq!(l.len(), MAX_ENTRIES);
        assert_eq!(l[0]["at"], "1");
    }
}
