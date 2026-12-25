//! Frees build output in a ticket's copy of the folder once its run ends, so ticket copies stop filling the disk.
//! A task that runs again later builds again as needed.
//!
//! Which copies: the board's own copy of a ticket (`worktree` is `<project>/../.ckanban-worktrees/<board>/<ticket id>`,
//! never the project folder), for task clones (tool tickets with their own copy) and tickets outside a feature.
//! Never a main ticket's copy (the feature copy) while it isn't Done, since its tasks' clones reuse that build; never a
//! task's copy that is its main ticket's copy; never a ticket that runs in place or in a linked folder (`workdir`).
//!
//! Which folders (relative to the copy): `FIXED` always, `IGNORED_ONLY` (`build`, `dist`) only when git ignores them.
//! With git, any of them that holds a file in the version history is kept. Without git, only `FIXED`. Installed
//! packages (`node_modules` itself) stay: the package trim on Done (`trim.rs`) handles those. Symlinks are never
//! followed or removed (`trim::remove_dirs`).
//!
//! When: after the run's end (`runloop/board.rs` after `after_run`), on its own task. Skipped while the copy is in use:
//! a run or setup of the ticket, its session lock taken (a copy being made, the package trim), or any process whose
//! working folder is inside the copy (a check left running in the background). The lock is held while deleting, so a
//! run starting meanwhile waits for it. It follows `dryrun::deletes_on()`: with deletes off it only reports (job
//! `build-free`). One log line with what was freed and how much (only the deleted folders are measured).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Map, Value, json};

use super::landing::Git;
use super::ops::{s, set, truthy};
use super::repo;
use super::trim::{git_in, remove_dirs};
use crate::dryrun;

/// Freed in every qualifying copy (unless git tracks a file in them).
pub const FIXED: &[&str] = &["rust/target", "target", ".next", "node_modules/.cache"];
/// Freed only when git ignores them (and tracks no file in them); never without git.
pub const IGNORED_ONLY: &[&str] = &["build", "dist"];
/// How long the look for processes working in the copy may take before the copy counts as in use.
const PROCESS_LOOK: Duration = Duration::from_secs(20);

/// Why a ticket's copy is left alone, or None when it qualifies. `main_of` is the first main ticket up its links
/// (itself included); `project` the board's folder.
pub fn skip_reason(t: &Value, main_of: Option<&Value>, project: &Path, slug: &str) -> Option<&'static str> {
    if set(t, "workdir").is_some() {
        return Some("runs in a linked folder");
    }
    let Some(wt) = set(t, "worktree") else { return Some("runs in the project folder") };
    let wt = Path::new(wt);
    let id = s(t, "id").unwrap_or("");
    if !ckanban_core::layout::is_ticket_id(id) || !is_board_copy(project, slug, id, wt) {
        return Some("not the board's own copy of the folder");
    }
    if truthy(t, "main") && s(t, "status") != Some("done") {
        return Some("feature copy while the feature is open");
    }
    if let Some(m) = main_of
        && s(m, "id") != Some(id)
        && set(m, "worktree").is_some_and(|mw| same_path(Path::new(mw), wt))
    {
        return Some("works in its feature's copy");
    }
    None
}

pub(super) fn same_path(a: &Path, b: &Path) -> bool {
    a == b || matches!((std::fs::canonicalize(a), std::fs::canonicalize(b)), (Ok(x), Ok(y)) if x == y)
}

/// `wt` is `<copies folder>/<id>` by the board's rule and not the project folder (git or plain copy alike).
pub(super) fn is_board_copy(project: &Path, slug: &str, id: &str, wt: &Path) -> bool {
    same_path(wt, &repo::worktree_dir(project, slug, id)) && !same_path(wt, project) && wt.is_dir()
}

/// The copy has its own version history (a `.git` file or folder) and git answers in it.
fn has_git(root: &Path) -> bool {
    std::fs::symlink_metadata(root.join(".git")).is_ok()
        && git_in(root, &["rev-parse", "--is-inside-work-tree", "--"], Path::new(".")).is_some_and(|o| o.status.success())
}

/// The build folders to free in `root` (relative paths, existing real folders only).
pub fn build_dirs(root: &Path) -> Vec<PathBuf> {
    let present = |rel: &str| std::fs::symlink_metadata(root.join(rel)).is_ok_and(|m| m.is_dir());
    if !has_git(root) {
        return FIXED.iter().filter(|r| present(r)).map(PathBuf::from).collect();
    }
    let tracked_free = |rel: &str| git_in(root, &["ls-files", "-z", "--"], Path::new(rel)).is_some_and(|o| o.status.success() && o.stdout.is_empty());
    // `check-ignore -q`: 0 ignored, 1 not ignored, anything else an error (then kept).
    let ignored = |rel: &str| git_in(root, &["check-ignore", "-q", "--"], Path::new(rel)).is_some_and(|o| o.status.code() == Some(0));
    let mut out: Vec<PathBuf> = FIXED.iter().filter(|r| present(r) && tracked_free(r)).map(PathBuf::from).collect();
    out.extend(IGNORED_ONLY.iter().filter(|r| present(r) && ignored(r) && tracked_free(r)).map(PathBuf::from));
    out
}

/// Some process works inside `dir` (its working folder is in it), e.g. a check still running. Unknown (the look
/// failed or took too long) counts as in use; no `lsof` on the machine counts as free.
pub(super) async fn process_in(dir: &Path) -> bool {
    let Ok(real) = std::fs::canonicalize(dir) else { return false };
    let mut cmd = tokio::process::Command::new("lsof");
    cmd.args(["-w", "-d", "cwd", "-Fn"]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).kill_on_drop(true);
    let out = match tokio::time::timeout(PROCESS_LOOK, cmd.output()).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => return false,
        _ => return true,
    };
    // lsof exits 1 when it couldn't read some processes; what it printed still counts.
    if out.stdout.is_empty() && !out.status.success() {
        return true;
    }
    String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.strip_prefix('n')).any(|p| Path::new(p).starts_with(&real))
}

/// One look for processes in a copy, shared by the run-end steps (`tidy_copy_after_run`): `lsof` goes over every
/// process on the Mac, so it runs at most once per copy there.
#[derive(Default)]
pub struct ProcLook(tokio::sync::OnceCell<(PathBuf, bool)>);

impl ProcLook {
    /// `process_in(dir)`, looked at once; a different folder is looked at on its own.
    pub(super) async fn busy(&self, dir: &Path) -> bool {
        let (d, busy) = self.0.get_or_init(|| async { (dir.to_path_buf(), process_in(dir).await) }).await;
        if d == dir { *busy } else { process_in(dir).await }
    }
}

/// Readable size for the log line.
pub fn size_words(b: u64) -> String {
    const GB: f64 = 1024.0 * 1024.0 * 1024.0;
    const MB: f64 = 1024.0 * 1024.0;
    let f = b as f64;
    if f >= GB {
        format!("{:.1} GB", f / GB)
    } else if f >= MB {
        format!("{:.0} MB", f / MB)
    } else {
        format!("{b} bytes")
    }
}

/// What one free did: the folders freed (or that would be, with deletes off) and the bytes.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Freed {
    pub dirs: Vec<PathBuf>,
    pub bytes: u64,
}

impl Git {
    /// Frees build output in the ticket's copy now that its run ended (on its own task; never fails, never waits).
    pub fn free_build_after_run(self: &Arc<Self>, slug: &str, id: &str) {
        let (me, slug, id) = (self.clone(), slug.to_string(), id.to_string());
        tokio::spawn(async move {
            me.free_build(&slug, &id, dryrun::deletes_on()).await;
        });
    }

    /// Frees the build output of one ticket's copy if it qualifies and nothing uses it. None: left alone.
    pub async fn free_build(self: &Arc<Self>, slug: &str, id: &str, deleting: bool) -> Option<Freed> {
        self.free_build_with(slug, id, deleting, &ProcLook::default()).await
    }

    /// `free_build` with the run end's shared process look.
    pub(super) async fn free_build_with(self: &Arc<Self>, slug: &str, id: &str, deleting: bool, look: &ProcLook) -> Option<Freed> {
        let lock = self.session_lock(slug, id);
        // A copy being made, the package trim or another free: skip this time.
        let held = lock.try_lock().ok();
        let out = match held {
            Some(_) => self.free_build_locked(slug, id, deleting, look).await,
            None => None,
        };
        drop(held);
        self.drop_session_lock(slug, id, &lock);
        out
    }

    fn in_use(&self, slug: &str, id: &str) -> bool {
        self.ops.is_running(slug, id) || self.ops.busy(slug, id) || self.setup_running(slug, id)
    }

    async fn free_build_locked(self: &Arc<Self>, slug: &str, id: &str, deleting: bool, look: &ProcLook) -> Option<Freed> {
        let (ops, sl, i) = (self.ops.clone(), slug.to_string(), id.to_string());
        let (t, main, profile) = tokio::task::spawn_blocking(move || (ops.ticket(&sl, &i), ops.main_of(&sl, &i), ops.profile(&sl))).await.ok()?;
        let (t, profile) = (t?, profile?);
        let project = PathBuf::from(set(&profile, "path")?);
        if skip_reason(&t, main.as_ref(), &project, slug).is_some() || self.in_use(slug, id) {
            return None;
        }
        let wt = PathBuf::from(set(&t, "worktree")?);
        if look.busy(&wt).await {
            return None;
        }
        let w = wt.clone();
        let dirs = tokio::task::spawn_blocking(move || build_dirs(&w)).await.ok()?;
        if dirs.is_empty() {
            return None;
        }
        let names = dirs.iter().map(|d| d.to_string_lossy().into_owned()).collect::<Vec<_>>();
        let mut d = Map::new();
        d.insert("board".into(), json!(slug));
        d.insert("ticket".into(), json!(id));
        d.insert("path".into(), json!(wt.to_string_lossy()));
        d.insert("action".into(), json!("free"));
        d.insert("dirs".into(), json!(names));
        if !deleting {
            dryrun::report(&self.root, "build-free", d);
            return Some(Freed { dirs, bytes: 0 });
        }
        // Last look right before deleting: still not running, still this copy.
        if self.in_use(slug, id) || self.ops.ticket(slug, id).as_ref().and_then(|t| set(t, "worktree").map(PathBuf::from)) != Some(wt.clone()) {
            return None;
        }
        let (w, ds) = (wt.clone(), dirs.clone());
        let bytes = tokio::task::spawn_blocking(move || remove_dirs(&w, &ds)).await.unwrap_or(0);
        eprintln!("ticket {slug}/{id}: freed build output in its copy ({}: {}); it builds again when it runs", names.join(", "), size_words(bytes));
        Some(Freed { dirs, bytes })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::ops::mem::MemBoard;
    use std::fs;
    use std::process::Command;

    fn sh(dir: &Path, args: &[&str]) {
        let o = Command::new("git").args(args).current_dir(dir).output().unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    }

    struct Fx {
        _t: tempfile::TempDir,
        data: PathBuf,
        project: PathBuf,
        board: Arc<MemBoard>,
        git: Arc<Git>,
    }

    /// A git project ignoring `target`, `rust/target`, `.next`, `node_modules` and `build` (not `dist`).
    fn fixture(git: bool) -> Fx {
        let t = tempfile::tempdir().unwrap();
        let data = t.path().join("data");
        fs::create_dir_all(&data).unwrap();
        let project = t.path().join("proj");
        fs::create_dir_all(project.join("src")).unwrap();
        fs::write(project.join("src/a.ts"), "a").unwrap();
        if git {
            fs::write(project.join(".gitignore"), "target\n.next\nnode_modules\nbuild\n").unwrap();
            sh(&project, &["init", "-q", "-b", "main"]);
            sh(&project, &["add", "."]);
            sh(&project, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "first"]);
        }
        let board = Arc::new(MemBoard::default());
        board.add_profile(json!({ "slug": "p", "path": project.to_string_lossy() }));
        let git = Git::new(&data, board.clone());
        Fx { _t: t, data, project, board, git }
    }

    fn fill(dir: &Path) {
        for (rel, n) in [("rust/target/debug/x", 1000), ("target/y", 100), (".next/z", 10), ("node_modules/.cache/c", 1), ("node_modules/pkg/i.js", 7), ("build/b", 20), ("dist/d", 30)] {
            let p = dir.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, "x".repeat(n)).unwrap();
        }
    }

    impl Fx {
        /// The board's copy for `id` (a linked worktree with git, a plain folder without), full of build output.
        fn copy(&self, id: &str, extra: Value) -> PathBuf {
            let wt = repo::worktree_dir(&self.project, "p", id);
            if self.project.join(".git").exists() {
                sh(&self.project, &["worktree", "add", "-q", "-b", &format!("ck/{id}"), &wt.to_string_lossy()]);
            } else {
                fs::create_dir_all(&wt).unwrap();
            }
            fill(&wt);
            let mut t = json!({ "id": id, "status": "in_progress", "worktree": wt.to_string_lossy() });
            for (k, v) in extra.as_object().unwrap() {
                t[k] = v.clone();
            }
            self.board.add("p", t);
            wt
        }
    }

    fn kept_basics(wt: &Path) {
        assert!(wt.join("src/a.ts").exists() || !wt.join(".git").exists());
        assert!(wt.join("node_modules/pkg/i.js").exists(), "installed packages stay");
    }

    #[tokio::test]
    async fn feature_copy_is_skipped_while_open() {
        let fx = fixture(true);
        let wt = fx.copy("t_20260101_main", json!({ "main": true }));
        assert_eq!(fx.git.free_build("p", "t_20260101_main", true).await, None);
        assert!(wt.join("rust/target/debug/x").exists() && wt.join(".next/z").exists());
    }

    #[tokio::test]
    async fn task_clone_is_freed_and_dist_kept_when_not_ignored() {
        let fx = fixture(true);
        let main_wt = fx.copy("t_20260101_main", json!({ "main": true }));
        let wt = fx.copy("t_20260101_task", json!({ "parentId": "t_20260101_main" }));
        let r = fx.git.free_build("p", "t_20260101_task", true).await.unwrap();
        let names: Vec<_> = r.dirs.iter().map(|d| d.to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["rust/target", "target", ".next", "node_modules/.cache", "build"]);
        assert_eq!(r.bytes, 1000 + 100 + 10 + 1 + 20);
        for rel in ["rust/target", "target", ".next", "node_modules/.cache", "build"] {
            assert!(!wt.join(rel).exists(), "{rel} freed");
        }
        assert!(wt.join("dist/d").exists(), "dist isn't ignored, so it stays");
        assert!(wt.join("rust").is_dir());
        kept_basics(&wt);
        assert!(main_wt.join("rust/target/debug/x").exists(), "the feature copy keeps its build");
    }

    #[tokio::test]
    async fn task_in_its_feature_copy_is_skipped() {
        let fx = fixture(true);
        let wt = fx.copy("t_20260101_main", json!({ "main": true }));
        fx.board.add("p", json!({ "id": "t_20260101_task", "status": "in_progress", "parentId": "t_20260101_main", "worktree": wt.to_string_lossy() }));
        assert_eq!(fx.git.free_build("p", "t_20260101_task", true).await, None);
        assert!(wt.join("target/y").exists());
    }

    #[tokio::test]
    async fn copy_outside_a_feature_is_freed_and_done_main_too() {
        let fx = fixture(true);
        let wt = fx.copy("t_20260101_solo", json!({}));
        assert!(fx.git.free_build("p", "t_20260101_solo", true).await.is_some());
        assert!(!wt.join("rust/target").exists() && !wt.join("target").exists());
        kept_basics(&wt);
        let m = fx.copy("t_20260101_mdon", json!({ "main": true, "status": "done" }));
        assert!(fx.git.free_build("p", "t_20260101_mdon", true).await.is_some());
        assert!(!m.join(".next").exists());
    }

    #[tokio::test]
    async fn project_folder_and_linked_folders_are_never_touched() {
        let fx = fixture(true);
        fill(&fx.project);
        fx.board.add("p", json!({ "id": "t_20260101_inpl", "status": "in_progress" }));
        fx.board.add("p", json!({ "id": "t_20260101_wtpj", "status": "in_progress", "worktree": fx.project.to_string_lossy() }));
        fx.board.add("p", json!({ "id": "t_20260101_link", "status": "in_progress", "workdir": fx.project.to_string_lossy() }));
        for id in ["t_20260101_inpl", "t_20260101_wtpj", "t_20260101_link"] {
            assert_eq!(fx.git.free_build("p", id, true).await, None, "{id}");
        }
        assert!(fx.project.join("rust/target/debug/x").exists() && fx.project.join("target/y").exists() && fx.project.join("build/b").exists());
    }

    #[tokio::test]
    async fn without_git_only_the_fixed_list_is_freed() {
        let fx = fixture(false);
        let wt = fx.copy("t_20260101_plan", json!({}));
        let r = fx.git.free_build("p", "t_20260101_plan", true).await.unwrap();
        assert_eq!(r.dirs.len(), FIXED.len());
        assert!(!wt.join("rust/target").exists() && !wt.join("node_modules/.cache").exists());
        assert!(wt.join("build/b").exists() && wt.join("dist/d").exists());
        kept_basics(&wt);
    }

    #[tokio::test]
    async fn tracked_build_folder_is_kept() {
        let fx = fixture(true);
        let wt = fx.copy("t_20260101_trak", json!({}));
        fs::write(wt.join("target/tracked.txt"), "mine").unwrap();
        sh(&wt, &["add", "-f", "target/tracked.txt"]);
        let r = fx.git.free_build("p", "t_20260101_trak", true).await.unwrap();
        assert!(!r.dirs.contains(&PathBuf::from("target")));
        assert!(wt.join("target/tracked.txt").exists());
    }

    #[tokio::test]
    async fn busy_copy_is_skipped() {
        let fx = fixture(true);
        let wt = fx.copy("t_20260101_busy", json!({}));
        fx.board.running.lock().push("t_20260101_busy".into());
        assert_eq!(fx.git.free_build("p", "t_20260101_busy", true).await, None);
        fx.board.running.lock().clear();
        // Its session lock taken (a copy being made, the package trim).
        let lock = fx.git.session_lock("p", "t_20260101_busy");
        let held = lock.lock().await;
        assert_eq!(fx.git.free_build("p", "t_20260101_busy", true).await, None);
        drop(held);
        // A process still working in the copy (a check left running).
        let mut child = Command::new("sleep").arg("30").current_dir(wt.join("src")).spawn().unwrap();
        let r = fx.git.free_build("p", "t_20260101_busy", true).await;
        child.kill().unwrap();
        let _ = child.wait();
        assert_eq!(r, None);
        assert!(wt.join("target/y").exists());
        // Free once nothing uses it.
        assert!(fx.git.free_build("p", "t_20260101_busy", true).await.is_some());
        assert!(!wt.join("target").exists());
    }

    #[tokio::test]
    async fn deletes_off_only_reports() {
        let fx = fixture(true);
        let wt = fx.copy("t_20260101_dry1", json!({}));
        let r = fx.git.free_build("p", "t_20260101_dry1", false).await.unwrap();
        assert_eq!(r.bytes, 0);
        assert!(wt.join("rust/target/debug/x").exists());
        let log = ckanban_core::jsonl::read_all(&dryrun::log_path(&fx.data)).unwrap_or_default();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0]["job"], "build-free");
        assert_eq!(log[0]["ticket"], "t_20260101_dry1");
    }

    #[test]
    fn sizes_read_plainly() {
        assert_eq!(size_words(512), "512 bytes");
        assert_eq!(size_words(5 * 1024 * 1024), "5 MB");
        assert_eq!(size_words(3 * 1024 * 1024 * 1024 + 300 * 1024 * 1024), "3.3 GB");
    }
}
