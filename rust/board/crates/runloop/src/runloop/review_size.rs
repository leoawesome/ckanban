//! The review-size warning: after a run that may change files, the board measures the ticket's whole change (lines
//! added plus removed, lock and generated files left out: `git::review_size`) and keeps it on the ticket as
//! `changeSize: {lines, files, at}`. The card shows "N lines to review" once it passes the board's `reviewLimit`
//! (`index/view.rs` `bigChange`, against the limit as it is now), with a button that asks Claude to split the rest.
//!
//! Skipped: boards with the limit off (0), main tickets with tasks (their copy holds their tasks' work, each task is
//! measured on its own; a main ticket working alone is measured like any ticket) and linked sessions (the user's own checkout). Nothing here holds a lock: git runs as child processes,
//! the files are read on the blocking pool.

use std::path::Path;
use std::sync::Arc;

use serde_json::{Value, json};

use super::board::{RunLoop, now_iso, obj};
use crate::git::diff;
use crate::git::repo::{self, RepoKind};
use crate::git::review_size;

impl RunLoop {
    /// Measures the ticket's change after a run and saves it (`changeSize`), before the run's end is written.
    pub(super) async fn measure_review_size(self: &Arc<Self>, slug: &str, id: &str, in_place: bool, repo_kind: RepoKind) {
        let me = self.clone();
        let (s, i) = (slug.to_string(), id.to_string());
        let looked = tokio::task::spawn_blocking(move || {
            let profile = me.profile(&s)?;
            let t = me.get(&s, &i)?;
            if review_size::limit(&profile) == 0 {
                return None;
            }
            // A main ticket with tasks: the work is split already, and its copy holds its tasks' work.
            if t.main && !me.tickets.tool_tickets(&s, &i).is_empty() {
                if t.get("changeSize").is_some_and(|v| !v.is_null()) {
                    me.patch_quiet(&s, &i, obj(json!({ "changeSize": null })));
                }
                return None;
            }
            Some((profile, Value::Object(t.json.clone())))
        })
        .await
        .ok()
        .flatten();
        let Some((profile, t)) = looked else { return };
        let size = if in_place && matches!(repo_kind, RepoKind::Plain | RepoKind::Empty) {
            let me = self.clone();
            let (s, i) = (slug.to_string(), id.to_string());
            tokio::task::spawn_blocking(move || me.plain_review_size(&s, &i)).await.ok()
        } else {
            change_stats(&profile, &t).await.map(|s| review_size::total(&s))
        };
        let Some((lines, files)) = size else { return };
        self.save_review_size(slug, id, lines, files).await;
    }

    /// Saves `changeSize` when it changed (a run that changed nothing leaves the ticket file alone).
    async fn save_review_size(self: &Arc<Self>, slug: &str, id: &str, lines: u64, files: u64) {
        let me = self.clone();
        let (s, i) = (slug.to_string(), id.to_string());
        let _ = tokio::task::spawn_blocking(move || {
            let Some(t) = me.get(&s, &i) else { return };
            let old = t.get("changeSize");
            let same = |k: &str, n: u64| old.and_then(|o| o.get(k)).and_then(Value::as_u64) == Some(n);
            if same("lines", lines) && same("files", files) {
                return;
            }
            me.patch_quiet(&s, &i, obj(json!({ "changeSize": { "lines": lines, "files": files, "at": now_iso() } })));
        })
        .await;
    }

    /// After Undo or Redo of a run in a folder without version history: the ticket's size again (blocking).
    pub(super) fn remeasure_plain(&self, slug: &str, id: &str) {
        let Some(t) = self.get(slug, id) else { return };
        if t.get("changeSize").is_none() {
            return;
        }
        let (lines, files) = self.plain_review_size(slug, id);
        self.patch_quiet(slug, id, obj(json!({ "changeSize": { "lines": lines, "files": files, "at": now_iso() } })));
    }
}

/// Lines changed per file in a ticket's whole change, the same comparison as its Changes tab: its copy against where it
/// started (a main ticket: since it started), or the folder since its first run. None: no version history to compare
/// with (a plain folder, a linked session). Used by the review-size warning and the shape check (`shape.rs`).
pub(super) async fn change_stats(profile: &serde_json::Map<String, Value>, t: &Value) -> Option<Vec<(Option<u64>, String)>> {
    let get = |k: &str| t.get(k).and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_string);
    if let Some(wt) = get("worktree") {
        let wt = Path::new(&wt);
        let base = match profile.get("baseBranch").and_then(Value::as_str).filter(|b| !b.is_empty()) {
            Some(b) => b.to_string(),
            None => repo::detect_base_branch(wt).await,
        };
        let pr_base = t.get("pr").and_then(|p| p.get("base")).and_then(Value::as_str);
        // A main ticket: everything in its copy since it started, as its Changes tab shows.
        let start = get("startSha").filter(|_| t.get("main").is_some_and(|m| m == &Value::Bool(true)));
        diff::numstat(wt, &base, pr_base, start.as_deref()).await
    } else if let (None, Some(sha), Some(path)) = (get("workdir"), get("baseSha"), profile.get("path").and_then(Value::as_str)) {
        // A ticket working in the folder itself (with version history): the folder since its first run.
        diff::numstat(Path::new(path), "", None, Some(&sha)).await
    } else {
        None
    }
}
