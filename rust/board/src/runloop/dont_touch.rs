//! The "Don't touch" check at a run's end: the ticket's own changed files against the checked lines of its list
//! (`tickets::dont_touch`), saved on the ticket as `dontTouchCheck`. Only this ticket, only when its run ends; never a
//! pass over the board.
//!
//! The changed files are what the Changes tab compares (`git::routes::changes`: the copy against where it started, a
//! main ticket's copy since it started, a ticket working in the folder since its first run). When that has nothing to
//! say (a folder without version history, or work already put into the main version so the copy shows no change), the
//! files the ticket's runs named in their Edit and Write calls (its activity log digest) are used instead.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Map, Value};

use super::board::RunLoop;
use crate::tickets::dont_touch;

/// `file` as a path from `root` (None when it is outside it).
fn relative(file: &str, root: &Path) -> Option<String> {
    let rel = Path::new(file).strip_prefix(root).ok()?;
    let s = rel.to_string_lossy().into_owned();
    (!s.is_empty()).then_some(s)
}

impl RunLoop {
    /// Checks the ticket's list against its changed files and saves the result (null when it has no checked line).
    pub(super) async fn check_dont_touch(self: &Arc<Self>, slug: &str, id: &str) {
        let Some(t) = self.get(slug, id) else { return };
        let lines = dont_touch::lines_of(&t.json);
        if !dont_touch::has_checked(&lines) {
            if t.get("dontTouchCheck").is_some_and(|v| !v.is_null()) {
                self.save_check(slug, id, Value::Null).await;
            }
            return;
        }
        let Some(profile) = self.profile(slug) else { return };
        let project = PathBuf::from(profile.get("path").and_then(Value::as_str).unwrap_or(""));
        let tj = Value::Object(t.json.clone());
        let from_changes = match crate::git::routes::changes(&Value::Object(profile.clone()), &project, &tj, false).await {
            Ok(d) => {
                let mut names: Vec<String> = Vec::new();
                for f in d.files.iter().filter(|f| !f.more) {
                    names.push(f.path.clone());
                    if let Some(o) = &f.old_path {
                        names.push(o.clone());
                    }
                }
                names
            }
            Err(_) => Vec::new(),
        };
        let (files, from) = if from_changes.is_empty() {
            // The run's own folder: its copy, else the project folder.
            let root = t.s("worktree").filter(|w| !w.is_empty()).map(PathBuf::from).unwrap_or_else(|| project.clone());
            let log = self.tickets.ticket_dir(slug, id).join("activity.jsonl");
            let edited = self.digests.get(&log).await.edited;
            let mut files: Vec<String> = edited.iter().filter_map(|f| relative(f, &root).or_else(|| relative(f, &project))).collect();
            files.sort();
            files.dedup();
            (files, "edits")
        } else {
            (from_changes, "changes")
        };
        let v = dont_touch::check_value(&lines, &files, from, &crate::tickets::writer::now());
        self.save_check(slug, id, v).await;
    }

    async fn save_check(self: &Arc<Self>, slug: &str, id: &str, v: Value) {
        let (me, slug, id) = (self.clone(), slug.to_string(), id.to_string());
        let _ = tokio::task::spawn_blocking(move || {
            let mut p = Map::new();
            p.insert("dontTouchCheck".into(), v);
            if me.get(&slug, &id).is_some() {
                me.patch_quiet(&slug, &id, p);
            }
        })
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_from_the_run_folder() {
        assert_eq!(relative("/w/copy/src/a.ts", Path::new("/w/copy")).as_deref(), Some("src/a.ts"));
        assert_eq!(relative("/elsewhere/a.ts", Path::new("/w/copy")), None);
    }
}
