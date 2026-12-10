//! The checks at a run's end, each only for this ticket and only when its run ends; never a pass over the board:
//! - "Don't touch": the ticket's changed files against the checked lines of its list (`tickets::dont_touch`), saved as
//!   `dontTouchCheck`;
//! - "changed outside Claude's edits": the same changed files against the files its runs' edit calls named
//!   (`tickets::edit_check`), saved as `editCheck`.
//!
//! The changed files are what the Changes tab compares (`git::routes::changes`: the copy against where it started, a
//! main ticket's copy since it started, a ticket working in the folder since its first run). When that has nothing to
//! say (a folder without version history, or work already put into the main version so the copy shows no change), the
//! "Don't touch" check uses the files the ticket's runs named in their Edit and Write calls (its activity log digest)
//! instead, and the edit check has nothing to compare (null).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Map, Value};

use super::board::RunLoop;
use crate::tickets::{dont_touch, edit_check};

/// `file` as a path from the first of `roots` it is inside (None when it is outside all of them).
fn relative(file: &str, roots: &[PathBuf]) -> Option<String> {
    let f = Path::new(file);
    roots.iter().find_map(|r| {
        let s = f.strip_prefix(r).ok()?.to_string_lossy().into_owned();
        (!s.is_empty()).then_some(s)
    })
}

impl RunLoop {
    /// Both run-end checks: the changed files are worked out once.
    pub(super) async fn check_run_end(self: &Arc<Self>, slug: &str, id: &str) {
        let Some(t) = self.get(slug, id) else { return };
        let lines = dont_touch::lines_of(&t.json);
        let has_list = dont_touch::has_checked(&lines);
        let is_main = t.main;
        let had = |k: &str| t.get(k).is_some_and(|v| !v.is_null());
        let Some(profile) = self.profile(slug) else { return };
        let project = PathBuf::from(profile.get("path").and_then(Value::as_str).unwrap_or(""));
        let tj = Value::Object(t.json.clone());
        let (changed, complete) = match crate::git::routes::changes(&Value::Object(profile.clone()), &project, &tj, false).await {
            Ok(d) => {
                let files: Vec<edit_check::Changed> =
                    d.files.iter().filter(|f| !f.more).map(|f| edit_check::Changed { path: f.path.clone(), old_path: f.old_path.clone() }).collect();
                (files, d.more_files.is_none())
            }
            Err(_) => (Vec::new(), true),
        };
        let edited = self.edited_files(slug, id, is_main, &project).await;
        let now = crate::tickets::writer::now();

        let dont = if has_list {
            let (files, from): (Vec<String>, &str) = if changed.is_empty() {
                (edited.clone(), "edits")
            } else {
                (changed.iter().flat_map(|c| std::iter::once(c.path.clone()).chain(c.old_path.clone())).collect(), "changes")
            };
            Some(dont_touch::check_value(&lines, &files, from, &now))
        } else {
            had("dontTouchCheck").then_some(Value::Null)
        };
        // The Changes tab can hold work no run of this ticket made: a main ticket's counts from where it started, so it
        // also has what its copy took in from the main version; a ticket whose pull request went into another branch
        // compares against that branch, so it has everything the main version gained since. Only files that also
        // still differ from the base branch can be "outside".
        let own = if changed.is_empty() { None } else { self.own_files(&profile, &t.json).await };
        let edits = if changed.is_empty() { Value::Null } else { edit_check::check_value(&changed, &edited, own.as_ref(), complete, &now) };
        let edits = (!edits.is_null() || had("editCheck")).then_some(edits);
        if dont.is_some() || edits.is_some() {
            self.save_checks(slug, id, dont, edits).await;
        }
    }

    /// The files the edit calls named, as paths from the project folder: the ticket's own runs' calls; for a main
    /// ticket also its tasks' (their work lands in its copy), as `families::read_changes` gathers them. Each log is
    /// read through the digest cache (only what was appended since last time); a family has a handful of tasks.
    async fn edited_files(self: &Arc<Self>, slug: &str, id: &str, is_main: bool, project: &Path) -> Vec<String> {
        let (me, slug, id, project) = (self.clone(), slug.to_string(), id.to_string(), project.to_path_buf());
        tokio::task::spawn_blocking(move || {
            // (log, the folder its runs worked in: their copy, else the project folder)
            let mut sources: Vec<(PathBuf, Option<PathBuf>)> = Vec::new();
            let folder = |json: &Map<String, Value>| json.get("worktree").and_then(Value::as_str).filter(|w| !w.is_empty()).map(PathBuf::from);
            if is_main {
                let list = me.tickets.list(&slug);
                for r in crate::index::family::feature_rows(&list, &id) {
                    let t = list.at(r.idx);
                    if r.depth == 0 || !t.main {
                        sources.push((me.tickets.ticket_dir(&slug, &t.id).join("activity.jsonl"), folder(&t.json)));
                    }
                }
            }
            if sources.is_empty() {
                let w = me.get(&slug, &id).and_then(|t| folder(&t.json));
                sources.push((me.tickets.ticket_dir(&slug, &id).join("activity.jsonl"), w));
            }
            // As given and as the disk resolves them (`/var` is `/private/var` on a Mac): an edit call names the path
            // its own shell saw.
            let resolved = |p: &Path| -> Vec<PathBuf> {
                let mut v = vec![p.to_path_buf()];
                v.extend(std::fs::canonicalize(p).ok().filter(|c| c != p));
                v
            };
            let project_roots = resolved(&project);
            let mut out: Vec<String> = Vec::new();
            for (log, w) in sources {
                let mut roots = w.as_deref().map(resolved).unwrap_or_default();
                roots.extend(project_roots.iter().cloned());
                out.extend(me.digests.get_now(&log).edited.iter().filter_map(|f| relative(f, &roots)));
            }
            out.sort();
            out.dedup();
            out
        })
        .await
        .unwrap_or_default()
    }

    /// The files a ticket's copy still changes against the base branch (names only), or None when git can't tell (no
    /// copy: a ticket working in the folder itself keeps the Changes tab's list as it is).
    async fn own_files(&self, profile: &Map<String, Value>, t: &Map<String, Value>) -> Option<std::collections::HashSet<String>> {
        let wt = t.get("worktree").and_then(Value::as_str).filter(|w| !w.is_empty()).map(PathBuf::from)?;
        let base = match profile.get("baseBranch").and_then(Value::as_str).filter(|b| !b.is_empty()) {
            Some(b) => b.to_string(),
            None => crate::git::repo::detect_base_branch(&wt).await,
        };
        // The base branch itself, never the pull request's base (that is what the Changes tab already compares).
        crate::git::diff::changed_files(&wt, &base, None).await.map(|v| v.into_iter().collect())
    }

    async fn save_checks(self: &Arc<Self>, slug: &str, id: &str, dont: Option<Value>, edits: Option<Value>) {
        let (me, slug, id) = (self.clone(), slug.to_string(), id.to_string());
        let _ = tokio::task::spawn_blocking(move || {
            let mut p = Map::new();
            if let Some(v) = dont {
                p.insert("dontTouchCheck".into(), v);
            }
            if let Some(v) = edits {
                p.insert("editCheck".into(), v);
            }
            if me.get(&slug, &id).is_some() {
                me.patch_quiet(&slug, &id, p);
            }
        })
        .await;
    }
}
