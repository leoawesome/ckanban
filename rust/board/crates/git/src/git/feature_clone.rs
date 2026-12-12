//! Feature copies on git boards: a task (tool ticket) of a feature starts on an instant clone of its main ticket's copy
//! (the feature copy), packages and build output included, and copies go once their work is done.
//!
//! - Making the copy (`try_feature_clone`, called by `ensure_session_now`): when the task's `startFrom` is its main
//!   ticket's branch and that copy exists and has no unsaved changes, `clone::clone_worktree` makes the task's copy
//!   on its own branch, holding the main ticket's merge lock (a merge into the feature copy never lands mid-clone).
//!   `setupPending` is the feature copy's, or true when the package lists (lockfiles) differ; `clonedFrom` names the
//!   main ticket. Any failure (not APFS, a dirty feature copy, an existing branch) logs one line and the caller makes
//!   today's fresh copy.
//! - Installing once per feature (`shared_setup_source`, `clone_deps_from`, used by `landing.rs` `run_setup`): a task
//!   cloned from the feature copy whose lockfiles still match runs the setup in the feature copy (the main ticket's
//!   setups entry, so four tasks asking share one install), then clones the installed package folders in.
//! - Cleanup: a task's clone goes after a run once its work is in the feature copy (`remove_merged_clone`); every
//!   clone of a feature goes when the feature is Done or deleted (`cleanup_feature_clones`), and the sweep treats
//!   clones of Done or deleted features as left behind (`feature_over`). A copy with unsaved changes is always kept,
//!   branches are never deleted (commits stay in the version history), and deletes follow `dryrun::deletes_on()`.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use serde_json::{Value, json};

use super::clone;
use super::cmd::run;
use super::landing::Git;
use super::ops::{s, set, truthy};
use super::repo;
use super::trim;
use crate::dryrun;

/// The ticket field naming the main ticket whose copy the ticket's copy was cloned from.
pub const CLONED_FROM: &str = "clonedFrom";

/// Makes `dst` an instant copy of the feature copy on a new branch: `(repo, feature dir, dst, new branch)`. Blocking.
pub type Cloner = Arc<dyn Fn(&Path, &Path, &Path, &str) -> Result<(), String> + Send + Sync>;

pub fn default_cloner() -> Cloner {
    Arc::new(clone::clone_worktree)
}

async fn git(args: &[&str], dir: &Path) -> super::cmd::RunResult {
    let mut cmd = vec!["git"];
    cmd.extend_from_slice(args);
    run(&cmd, dir, &[], None).await
}

fn same_path(a: &Path, b: &Path) -> bool {
    a == b || matches!((std::fs::canonicalize(a), std::fs::canonicalize(b)), (Ok(x), Ok(y)) if x == y)
}

/// Clones the installed package folders of the (set up) feature copy into the task's copy, replacing what it had.
/// None: nothing to clone (the setup made no package folders) or a clone failed; the caller then runs the command.
pub(super) async fn clone_deps_from(slug: &str, id: &str, feature: &Path, dst: &Path, command: &str) -> Option<Value> {
    let started = Instant::now();
    let (f, d) = (feature.to_path_buf(), dst.to_path_buf());
    let r = tokio::task::spawn_blocking(move || -> Result<Vec<PathBuf>, String> {
        // A Python environment holds paths into the feature copy: the task's copy makes its own (the command runs).
        if let Some(v) = clone::find_venvs(&f).first() {
            return Err(format!("the feature's copy has a Python environment ({}), which only works in its own folder", v.display()));
        }
        let dirs = trim::find_dependency_dirs(&f);
        if dirs.is_empty() {
            return Err("the feature's copy has no installed package folders".into());
        }
        // What the copy had (a half install cloned with the feature copy, or its own) goes first.
        trim::remove_dirs(&d, &dirs);
        for rel in &dirs {
            clone::clone_dir(&f.join(rel), &d.join(rel))?;
        }
        Ok(dirs)
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    match r {
        Ok(dirs) => {
            let list = names(&dirs);
            Some(json!({
                "copied": [], "missing": [], "command": command, "ok": true, "exitCode": 0, "timedOut": false,
                "output": format!("Packages were already installed in the feature's copy; copied them into this copy ({list})."),
                "durationMs": started.elapsed().as_millis() as u64,
            }))
        }
        Err(e) => {
            eprintln!("ticket {slug}/{id}: couldn't copy the installed packages from the feature's copy, installing in its own copy: {e}");
            None
        }
    }
}

/// What `clone_feature_now` found in the new clone.
struct Cloned {
    /// Its package lists differ from what the feature copy last installed (`clone::SETUP_LOCKS`).
    stale: bool,
    /// The Python environments removed from it.
    venvs: Vec<PathBuf>,
}

fn names(dirs: &[PathBuf]) -> String {
    dirs.iter().map(|d| d.to_string_lossy().into_owned()).collect::<Vec<_>>().join(", ")
}

/// The feature branch a task's copy starts from: its `startFrom` when that is its main ticket's branch; or, for a
/// task cloned from the feature copy before whose copy went once its work was merged (`remove_merged_clone`), the
/// main ticket's branch again.
pub(super) fn feature_branch_of<'a>(t: &Value, main: &'a Value) -> Option<&'a str> {
    let main_branch = set(main, "branch")?;
    match set(t, "startFrom") {
        Some(sf) => (sf == main_branch).then_some(main_branch),
        None => (set(t, CLONED_FROM).is_some() && set(t, CLONED_FROM) == s(main, "id") && set(t, "worktree").is_none()).then_some(main_branch),
    }
}

fn git_sync(dir: &Path, args: &[&str]) -> Option<std::process::Output> {
    std::process::Command::new(crate::git::cmd::git_bin()).args(args).current_dir(dir).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).output().ok()
}

/// Removes a clone just made (its folder, its worktree entry, its new branch). Blocking.
fn undo_clone(repo: &Path, dst: &Path, branch: &str) {
    let _ = git_sync(repo, &["worktree", "remove", "--force", &dst.to_string_lossy()]);
    let _ = std::fs::remove_dir_all(dst);
    let _ = git_sync(repo, &["worktree", "prune"]);
    let _ = git_sync(repo, &["branch", "-D", branch]);
}

/// Before a task's clone (its session lock held, so no clone of this ticket runs now): what a clone cut off by a
/// stopped daemon left behind for this copy. Its scratch folders (`.ckclone-*/<copy name>`) go and the worktree entries
/// they held are pruned; a copy folder the ticket never recorded that isn't on the task's own branch (the clone stopped
/// before its `.git` was pointed at its own entry, so it would commit onto the feature's branch) goes; the task's
/// branch goes when it holds no commit the feature branch lacks and no copy has it checked out. Blocking.
pub(super) fn clear_half_clone(repo: &Path, dst: &Path, branch: &str, feature_branch: &str) -> Result<(), String> {
    let (Some(parent), Some(name)) = (dst.parent(), dst.file_name()) else { return Ok(()) };
    let mut pruned = false;
    if let Ok(rd) = std::fs::read_dir(parent) {
        for e in rd.flatten() {
            let scratch = e.path();
            if e.file_name().to_string_lossy().starts_with(".ckclone-") && scratch.join(name).exists() {
                std::fs::remove_dir_all(&scratch).map_err(|e| format!("Cannot remove {}: {e}", scratch.display()))?;
                pruned = true;
            }
        }
    }
    if std::fs::symlink_metadata(dst.join(".git")).is_ok_and(|m| m.is_file()) {
        let head = git_sync(dst, &["symbolic-ref", "-q", "HEAD"]).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
        if head.as_deref() != Some(&format!("refs/heads/{branch}")) {
            std::fs::remove_dir_all(dst).map_err(|e| format!("Cannot remove {}: {e}", dst.display()))?;
            pruned = true;
        }
    }
    if pruned {
        let _ = git_sync(repo, &["worktree", "prune"]);
    }
    if dst.exists() {
        return Ok(());
    }
    let has = |args: &[&str]| git_sync(repo, args).is_some_and(|o| o.status.success());
    let refname = format!("refs/heads/{branch}");
    if has(&["rev-parse", "--verify", "--quiet", &refname]) && has(&["merge-base", "--is-ancestor", &refname, feature_branch]) {
        let listed = git_sync(repo, &["worktree", "list", "--porcelain"]).map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
        if !listed.lines().any(|l| l == format!("branch {refname}")) {
            let _ = git_sync(repo, &["branch", "-D", branch]);
        }
    }
    Ok(())
}

/// The copy is on a branch (commits made on a detached HEAD would be lost when it goes).
async fn on_branch(dir: &Path) -> bool {
    git(&["symbolic-ref", "-q", "HEAD"], dir).await.ok()
}

impl Git {
    /// Tests: makes instant copies with `f` (a failing one checks the fallback).
    pub fn set_cloner(&self, f: Cloner) {
        *self.cloner.lock() = f;
    }

    /// `ensure_session_now`'s instant copy for a task of a feature: `(main ticket id, setupPending)` when `dir` was
    /// made as a clone of the feature copy on `branch`, None when the ticket doesn't qualify or the clone failed
    /// (then nothing was left behind and the caller makes today's fresh copy).
    pub(super) async fn try_feature_clone(&self, slug: &str, id: &str, t: &Value, repo_path: &Path, dir: &Path, branch: &str) -> Option<(String, bool)> {
        if !truthy(t, "tool") || truthy(t, "main") {
            return None;
        }
        let main = self.ops.main_of(slug, id)?;
        let main_id = s(&main, "id").filter(|m| *m != id)?.to_string();
        feature_branch_of(t, &main)?;
        let feature = PathBuf::from(set(&main, "worktree")?);
        if !feature.is_dir() {
            return None;
        }
        if dir.exists() || repo::branch_exists(repo_path, branch).await {
            return None;
        }
        let lock = self.merge_lock(slug, &main_id);
        let out = {
            let _held = lock.lock().await;
            // Read before the clone: packages being installed while it is made count as not there yet.
            let main_now = self.ops.ticket(slug, &main_id);
            let feature_pending = main_now.as_ref().is_none_or(|m| truthy(m, "setupPending")) || self.setup_running(slug, &main_id);
            let made = self.clone_feature_now(&main_id, main_now.clone(), repo_path, &feature, dir, branch).await;
            if let Ok(c) = &made {
                if c.stale && main_now.as_ref().is_some_and(|m| !truthy(m, "setupPending")) {
                    // The feature copy's packages lists changed since its last install (not by a merge, which marks it
                    // itself): its next shared install runs again.
                    let _ = self.ops.patch(slug, &main_id, super::ops::patch1("setupPending", json!(true)));
                }
                if !c.venvs.is_empty() {
                    eprintln!("ticket {slug}/{id}: left the feature copy's Python environment out of its copy ({}); it makes its own at setup", names(&c.venvs));
                }
            }
            made.map(|c| feature_pending || c.stale || !c.venvs.is_empty())
        };
        self.drop_merge_lock(slug, &main_id, &lock);
        match out {
            Ok(pending) => Some((main_id, pending)),
            Err(e) => {
                eprintln!("ticket {slug}/{id}: couldn't make an instant copy of the feature's copy, making a fresh copy instead: {e}");
                None
            }
        }
    }

    /// Before `ensure_session_now` looks at the copy folder of a feature task that has no copy yet: clears what a clone
    /// cut off by a stopped daemon left behind (`clear_half_clone`).
    pub(super) async fn clear_half_clone_for(&self, slug: &str, id: &str, t: &Value, repo_path: &Path, dir: &Path, branch: &str) {
        if !truthy(t, "tool") || truthy(t, "main") || set(t, "worktree").is_some() {
            return;
        }
        let Some(main) = self.ops.main_of(slug, id) else { return };
        if s(&main, "id") == Some(id) {
            return;
        }
        // A task whose merged copy was removed: its branch holds nothing the feature branch lacks, so it goes here and
        // the clone below makes it again at the feature copy's commit.
        let Some(feature_branch) = feature_branch_of(t, &main) else { return };
        let (r, d, b, f) = (repo_path.to_path_buf(), dir.to_path_buf(), branch.to_string(), feature_branch.to_string());
        if let Err(e) = tokio::task::spawn_blocking(move || clear_half_clone(&r, &d, &b, &f)).await.unwrap_or_else(|e| Err(e.to_string())) {
            eprintln!("ticket {slug}/{id}: couldn't clear a half-made copy: {e}");
        }
    }

    /// The clone itself (the merge lock held). `main`: the main ticket as read before it.
    async fn clone_feature_now(&self, main_id: &str, main: Option<Value>, repo_path: &Path, feature: &Path, dir: &Path, branch: &str) -> Result<Cloned, String> {
        // Unsaved work in the feature copy would be carried into every task's copy: a fresh copy then.
        let st = git(&["status", "--porcelain"], feature).await;
        if !st.ok() {
            return Err(format!("git status failed in the feature's copy: {}", st.stderr.trim()));
        }
        if !st.out().is_empty() {
            return Err(format!("the feature's copy ({main_id}) has changes that aren't committed"));
        }
        let cloner = self.cloner.lock().clone();
        let (r, f, d, b) = (repo_path.to_path_buf(), feature.to_path_buf(), dir.to_path_buf(), branch.to_string());
        tokio::task::spawn_blocking(move || {
            cloner(&r, &f, &d, &b)?;
            // The feature's run may have edited its copy during the clone: a task never starts with those half edits.
            let st = std::process::Command::new(crate::git::cmd::git_bin()).args(["status", "--porcelain"]).current_dir(&d).stdin(std::process::Stdio::null()).output();
            if !st.as_ref().is_ok_and(|o| o.status.success() && o.stdout.is_empty()) {
                undo_clone(&r, &d, &b);
                return Err("the feature's copy changed while it was being copied".to_string());
            }
            // A Python environment points into the feature copy (its activate script, editable installs): code run in
            // the task's copy would import the feature copy's files. The task makes its own at setup.
            let venvs = clone::remove_venvs(&d);
            // Compared with what the feature copy last installed (the clone has the feature copy's package lists).
            let stale = main.as_ref().is_some_and(|m| clone::differs_from_installed(m, &d));
            Ok(Cloned { stale, venvs })
        })
        .await
        .unwrap_or_else(|e| Err(format!("the clone stopped unexpectedly: {e}")))
    }

    /// For `run_setup`: the main ticket and its copy when this ticket's setup can be the feature's install: it was
    /// cloned from the feature copy, waits for setup, the feature is open and both package lists match.
    pub(super) async fn shared_setup_source(&self, slug: &str, id: &str) -> Option<(String, PathBuf)> {
        // A setup of this ticket running already: `run_setup_in` joins it (and reads the ticket after the list).
        if self.setup_running(slug, id) {
            return None;
        }
        let (profile, t) = (self.ops.profile(slug)?, self.ops.ticket(slug, id)?);
        if s(&profile, "setupCommand").unwrap_or("").trim().is_empty() || !truthy(&t, "setupPending") {
            return None;
        }
        let main_id = set(&t, CLONED_FROM)?.to_string();
        let wt = PathBuf::from(set(&t, "worktree")?);
        let main = self.ops.ticket(slug, &main_id)?;
        if s(&main, "status") == Some("done") {
            return None;
        }
        let feature = PathBuf::from(set(&main, "worktree")?);
        if !wt.is_dir() || !feature.is_dir() || same_path(&wt, &feature) {
            return None;
        }
        let (f, w) = (feature.clone(), wt.clone());
        let differ = tokio::task::spawn_blocking(move || clone::lockfiles_differ(&f, &w)).await.unwrap_or(true);
        if differ {
            eprintln!("ticket {slug}/{id}: its package lists differ from the feature's copy, so it installs in its own copy");
            return None;
        }
        Some((main_id, feature))
    }

    /// The sweep: the ticket's copy is an instant copy of a feature copy whose feature is Done or deleted (never the
    /// feature's own copy: a main ticket's copy goes only when the main ticket is Done).
    pub(super) fn feature_over(&self, slug: &str, t: &Value) -> bool {
        if truthy(t, "main") {
            return false;
        }
        let Some(main_id) = set(t, CLONED_FROM) else { return false };
        match self.ops.ticket(slug, main_id) {
            Some(m) => s(&m, "status") == Some("done"),
            // A main ticket file the board couldn't load still counts as open.
            None => !ckanban_core::DataDir::new(self.root.clone()).ticket_dir(slug, main_id).join("ticket.md").exists(),
        }
    }

    fn copy_in_use(&self, slug: &str, id: &str) -> bool {
        self.ops.is_running(slug, id) || self.ops.busy(slug, id) || self.setup_running(slug, id)
    }

    /// After a run (on its own task): removes the task's clone if its work is in the feature copy, else frees the
    /// copy's build output (`build_free.rs`).
    pub fn tidy_copy_after_run(self: &Arc<Self>, slug: &str, id: &str) {
        let (me, slug, id) = (self.clone(), slug.to_string(), id.to_string());
        tokio::spawn(async move {
            let deleting = dryrun::deletes_on();
            let look = super::build_free::ProcLook::default();
            if me.remove_copied_folder_copy_with(&slug, &id, deleting, &look).await || me.remove_merged_clone_with(&slug, &id, deleting, &look).await {
                return;
            }
            me.free_build_with(&slug, &id, deleting, &look).await;
        });
    }

    /// Removes a task's clone once its work is merged into the feature copy: `merged` is the copy's HEAD, that commit
    /// is in the feature's branch, nothing runs in it and it has no unsaved changes. True when removed. With deletes
    /// off it only reports (job `clone-cleanup`) and keeps the copy.
    pub async fn remove_merged_clone(&self, slug: &str, id: &str, deleting: bool) -> bool {
        self.remove_merged_clone_with(slug, id, deleting, &super::build_free::ProcLook::default()).await
    }

    async fn remove_merged_clone_with(&self, slug: &str, id: &str, deleting: bool, look: &super::build_free::ProcLook) -> bool {
        let lock = self.session_lock(slug, id);
        // A copy being made or trimmed right now: next time.
        let held = lock.try_lock().ok();
        let out = match held {
            Some(_) => self.remove_merged_clone_locked(slug, id, deleting, look).await,
            None => false,
        };
        drop(held);
        self.drop_session_lock(slug, id, &lock);
        out
    }

    async fn remove_merged_clone_locked(&self, slug: &str, id: &str, deleting: bool, look: &super::build_free::ProcLook) -> bool {
        let (Some(profile), Some(t)) = (self.ops.profile(slug), self.ops.ticket(slug, id)) else { return false };
        let (Some(main_id), Some(wt), Some(merged)) = (set(&t, CLONED_FROM), set(&t, "worktree"), set(&t, "merged")) else { return false };
        let wt = PathBuf::from(wt);
        if truthy(&t, "main") || !wt.is_dir() || self.copy_in_use(slug, id) {
            return false;
        }
        let Some(main) = self.ops.ticket(slug, main_id) else { return false };
        let Some(main_branch) = set(&main, "branch") else { return false };
        // Never the feature's own copy.
        if set(&main, "worktree").is_some_and(|mw| same_path(Path::new(mw), &wt)) || main_branch.starts_with('-') {
            return false;
        }
        let head = git(&["rev-parse", "HEAD"], &wt).await;
        if !head.ok() || head.out() != merged || look.busy(&wt).await {
            return false;
        }
        let repo_path = PathBuf::from(s(&profile, "path").unwrap_or(""));
        if !git(&["merge-base", "--is-ancestor", merged, main_branch], &repo_path).await.ok() {
            return false;
        }
        if !deleting {
            let (action, reason) = super::landing::would_remove(&wt).await;
            dryrun::report(&self.root, "clone-cleanup", super::landing::decision(slug, id, &wt, action, reason));
            return false;
        }
        // Last look right before removing.
        if self.copy_in_use(slug, id) || self.ops.ticket(slug, id).as_ref().and_then(|t| set(t, "worktree").map(PathBuf::from)) != Some(wt.clone()) {
            return false;
        }
        let r = self.remove_ticket_worktree(&profile, &wt).await;
        if !r.removed {
            eprintln!("ticket {slug}/{id}: kept its copy at {} although its work is merged: {}", wt.display(), r.reason.unwrap_or_default());
            return false;
        }
        let _ = self.ops.patch(slug, id, super::ops::patch1("worktree", Value::Null));
        eprintln!("ticket {slug}/{id}: removed its copy, its work is in the feature's copy");
        true
    }

    /// A feature is Done or deleted: removes every clone of its copy still kept by its tasks. A clone with unsaved
    /// changes is kept (a "Worktree kept at" comment on its ticket and a log line), one in use is left for the sweep.
    /// With deletes off it only reports (job `feature-cleanup`).
    pub async fn cleanup_feature_clones(&self, slug: &str, main_id: &str, deleting: bool) {
        let Some(profile) = self.ops.profile(slug) else { return };
        let (ops, sl, mid) = (self.ops.clone(), slug.to_string(), main_id.to_string());
        // The board's listing, in memory (the index), once per feature closing; only ids are kept.
        let ids = tokio::task::spawn_blocking(move || {
            ops.tickets(&sl).iter().filter(|t| s(t, CLONED_FROM) == Some(mid.as_str()) && set(t, "worktree").is_some()).filter_map(|t| s(t, "id").map(str::to_string)).collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default();
        for id in ids {
            if id == main_id {
                continue;
            }
            let lock = self.session_lock(slug, &id);
            let Ok(held) = lock.try_lock() else {
                self.drop_session_lock(slug, &id, &lock);
                continue;
            };
            self.cleanup_one_clone(slug, &id, main_id, &profile, deleting).await;
            drop(held);
            self.drop_session_lock(slug, &id, &lock);
        }
    }

    /// The sweep: a clone of a closed feature whose HEAD isn't on a branch is kept (its commits would be lost).
    pub(super) async fn detached_clone(&self, t: &Value, dir: &Path) -> bool {
        set(t, CLONED_FROM).is_some() && dir.exists() && !on_branch(dir).await
    }

    async fn cleanup_one_clone(&self, slug: &str, id: &str, main_id: &str, profile: &Value, deleting: bool) {
        let Some(t) = self.ops.ticket(slug, id) else { return };
        let Some(wt) = set(&t, "worktree").map(PathBuf::from) else { return };
        if set(&t, CLONED_FROM) != Some(main_id) || truthy(&t, "main") || self.copy_in_use(slug, id) {
            return;
        }
        if !deleting {
            let (action, reason) = super::landing::would_remove(&wt).await;
            dryrun::report(&self.root, "feature-cleanup", super::landing::decision(slug, id, &wt, action, reason));
            return;
        }
        let r = if wt.exists() && !super::folder_copy::is_folder_copy(&wt) && !on_branch(&wt).await {
            repo::Removed { removed: false, reason: Some("its commits are not on a branch".into()) }
        } else {
            self.remove_ticket_worktree(profile, &wt).await
        };
        if r.removed {
            let _ = self.ops.patch(slug, id, super::ops::patch1("worktree", Value::Null));
        } else {
            let reason = r.reason.unwrap_or_default();
            eprintln!("ticket {slug}/{id}: kept its copy at {} after its feature closed: {reason}", wt.display());
            let what = if truthy(&t, super::folder_copy::FOLDER_CLONE) { "Copy of the folder" } else { "Worktree" };
            self.ops.add_comment(slug, id, "ai", &format!("{what} kept at {}: {reason}", wt.display()));
        }
    }
}

#[cfg(test)]
mod tests;
