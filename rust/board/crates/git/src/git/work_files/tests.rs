use super::*;
use crate::git::ops::mem::MemBoard;
use crate::git::ops::{BoardOps, patch1};
use parking_lot::Mutex;

const DAY: f64 = 86_400_000.0;
const DASHED: &str = "-Users-x-dev-app";

fn sid(n: u32) -> String {
    format!("{n:08x}-0000-4000-8000-000000000000")
}

fn sh(dir: &Path, args: &[&str]) -> String {
    let o = std::process::Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "protocol.file.allow=always"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    String::from_utf8_lossy(&o.stdout).trim().to_string()
}

fn write(p: PathBuf, text: &str) {
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, text).unwrap();
}

fn days_ago(n: f64) -> String {
    ckanban_core::time::iso(ckanban_core::time::now_ms() - n * DAY)
}

/// A project in version history, a board, and a Claude temp folder of its own.
struct Fx {
    t: tempfile::TempDir,
    data: PathBuf,
    project: PathBuf,
    root: PathBuf,
    board: Arc<MemBoard>,
    git: Arc<Git>,
    /// What the look at the processes says; None: it fails.
    used: Arc<Mutex<Option<HashSet<String>>>>,
    looks: Arc<Mutex<usize>>,
}

fn fixture() -> Fx {
    let t = tempfile::tempdir().unwrap();
    let (data, project, root) = (t.path().join("data"), t.path().join("proj"), t.path().join("claude-501"));
    for d in [&data, &project, &root] {
        fs::create_dir_all(d).unwrap();
    }
    write(project.join("src/a.ts"), "a");
    write(project.join(".gitignore"), "node_modules\ntarget\n.env\n");
    sh(&project, &["init", "-q", "-b", "main"]);
    sh(&project, &["add", "."]);
    sh(&project, &["commit", "-qm", "first"]);
    let board = Arc::new(MemBoard::default());
    board.add_profile(json!({ "slug": "p", "path": project.to_string_lossy() }));
    let git = Git::new(&data, board.clone());
    let used = Arc::new(Mutex::new(Some(HashSet::new())));
    let looks = Arc::new(Mutex::new(0));
    let (u, l) = (used.clone(), looks.clone());
    {
        let mut w = git.work_files.lock();
        w.root = Some(root.clone());
        // The project stands for one outside the temp folders, though this test keeps it in one.
        w.temps = vec![root.clone()];
        w.look = Some(Arc::new(move || {
            *l.lock() += 1;
            u.lock().clone()
        }));
    }
    Fx { t, data, project, root, board, git, used, looks }
}

impl Fx {
    fn ticket(&self, n: u32, status: &str, done_days: f64) -> String {
        let id = format!("t_20260101_{n:04}");
        self.board.add("p", json!({ "id": id, "status": status, "sessionId": sid(n), "doneAt": days_ago(done_days) }));
        id
    }
    /// The scratchpad of session `n`, with packages and a possible result.
    fn session(&self, n: u32) -> PathBuf {
        let s = self.root.join(DASHED).join(sid(n)).join("scratchpad");
        write(s.join("node_modules/pkg/i.js"), "x");
        write(s.join("node_modules/.package-lock.json"), "");
        write(s.join("report.md"), "a result");
        s
    }
    async fn hourly(&self) -> Trimmed {
        self.git.clear_work_files(BULKY_AFTER_MS, Some(HOURLY_TICKETS), true).await
    }
    async fn button(&self) -> u64 {
        self.git.free_up(true).await.0
    }
    fn clone_in(&self, s: &Path, name: &str) -> PathBuf {
        sh(s, &["clone", "-q", &self.project.to_string_lossy(), name]);
        s.join(name)
    }
}

fn bulky_gone(s: &Path) -> bool {
    !s.join("node_modules").exists() && s.join("report.md").exists()
}

fn untouched(s: &Path) -> bool {
    s.join("node_modules/pkg/i.js").exists() && s.join("report.md").exists()
}

fn cargo_target(d: &Path) {
    write(d.join("CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n# made by cargo\n");
    write(d.join("debug/app"), "binary");
}

/// Some projects keep code of their own in a folder named `node_modules` (a Lambda layer). In a copy without version
/// history the name alone doesn't tell, so only one a package manager left its mark in goes.
#[tokio::test]
async fn own_code_in_a_folder_named_node_modules_stays() {
    let fx = fixture();
    fx.ticket(1, "done", 2.0);
    let s = fx.session(1);
    let layer = s.join("copy/layers/app/nodejs/node_modules");
    write(layer.join("app/index.js"), "mine");
    write(layer.join("app/node_modules/.package-lock.json"), "{}");
    write(layer.join("app/node_modules/pkg/i.js"), "x");
    let installed: Vec<PathBuf> = [".package-lock.json", ".yarn-integrity", ".modules.yaml", ".bin/tool"].iter().enumerate().map(|(i, mark)| {
        let d = s.join(format!("app{i}/node_modules"));
        write(d.join(mark), "x");
        write(d.join("pkg/i.js"), "x");
        d
    }).collect();
    fx.hourly().await;
    fx.button().await;
    assert!(layer.join("app/index.js").exists());
    assert!(!layer.join("app/node_modules").exists());
    assert!(installed.iter().all(|d| !d.exists()));
    assert!(s.join("report.md").exists());
}

#[tokio::test]
async fn bulky_files_go_after_a_day_and_the_rest_after_fourteen() {
    let fx = fixture();
    let s: Vec<PathBuf> = [(1, 0.9), (2, 1.1), (3, 13.9), (4, 14.1)].map(|(n, d)| {
        fx.ticket(n, "done", d);
        fx.session(n)
    }).to_vec();
    let r = fx.hourly().await;
    assert!(untouched(&s[0]));
    assert!(bulky_gone(&s[1]) && bulky_gone(&s[2]));
    assert!(!s[3].parent().unwrap().exists());
    assert_eq!(r.tickets, ["t_20260101_0004", "t_20260101_0003", "t_20260101_0002"]);
    assert_eq!(r.bytes, 1 + 1 + 9);
    // One look at the processes for the whole pass.
    assert_eq!(*fx.looks.lock(), 1);
}

#[tokio::test]
async fn free_up_space_removes_bulky_files_at_once_and_counts_them_but_keeps_the_rest() {
    let fx = fixture();
    fx.ticket(1, "done", 0.0);
    fx.ticket(2, "done", 15.0);
    let (new, old) = (fx.session(1), fx.session(2));
    assert_eq!(fx.button().await, 1 + 9);
    assert!(bulky_gone(&new));
    assert!(!old.exists());
}

#[tokio::test]
async fn tickets_that_are_not_finished_keep_everything() {
    let fx = fixture();
    let mut kept = Vec::new();
    for (n, status) in [(1, "review"), (2, "in_progress"), (3, "planning"), (4, "backlog"), (5, "ready")] {
        fx.ticket(n, status, 30.0);
        kept.push(fx.session(n));
    }
    // Done, but running, or waiting for a follow-up, or on Tracking only.
    let run = fx.ticket(6, "done", 30.0);
    fx.board.running.lock().push(run);
    for (n, k, v) in [(7, "followUp", json!({ "dueAt": "2027-01-01T00:00:00.000Z" })), (8, "tracking", json!({ "on": true }))] {
        let id = fx.ticket(n, "done", 30.0);
        fx.board.patch("p", &id, patch1(k, v)).unwrap();
    }
    // A step of it still works.
    let main = fx.ticket(9, "done", 30.0);
    fx.board.add("p", json!({ "id": "t_20260101_step", "status": "in_progress", "parentId": main }));
    kept.extend((6..=9).map(|n| fx.session(n)));
    fx.hourly().await;
    fx.button().await;
    assert!(kept.iter().all(|s| untouched(s)));
}

#[tokio::test]
async fn reopening_starts_the_wait_again() {
    let fx = fixture();
    let id = fx.ticket(1, "done", 30.0);
    let s = fx.session(1);
    fx.board.patch("p", &id, patch1("status", json!("in_progress"))).unwrap();
    fx.hourly().await;
    assert!(untouched(&s));
    let again = Map::from_iter([("status".to_string(), json!("done")), ("doneAt".to_string(), json!(days_ago(0.5)))]);
    fx.board.patch("p", &id, again).unwrap();
    fx.hourly().await;
    assert!(untouched(&s));
    fx.board.patch("p", &id, patch1("doneAt", json!(days_ago(2.0)))).unwrap();
    fx.hourly().await;
    assert!(bulky_gone(&s));
    // Packages put back by a new run go again only after that run's own Done.
    write(s.join("node_modules/pkg/i.js"), "x");
    write(s.join("node_modules/.package-lock.json"), "");
    fx.hourly().await;
    assert!(untouched(&s));
    fx.board.patch("p", &id, patch1("doneAt", json!(days_ago(1.5)))).unwrap();
    fx.hourly().await;
    assert!(bulky_gone(&s));
}

#[tokio::test]
async fn only_a_session_of_finished_tickets_alone_counts() {
    let fx = fixture();
    // Not recorded by any ticket, though the folder's name is the same.
    let unknown = fx.session(1);
    // Also a ticket's that isn't Done.
    fx.ticket(2, "done", 30.0);
    fx.board.add("p", json!({ "id": "t_20260101_brch", "status": "review", "sessionId": sid(90), "earlierSessions": [{ "sessionId": sid(2) }] }));
    // Also a chat's.
    fx.ticket(3, "done", 30.0);
    fx.board.add("p", json!({ "id": "c1", "chat": true, "sessionId": sid(3) }));
    let shared = [fx.session(2), fx.session(3)];
    // Two finished tickets: the later one counts.
    fx.ticket(4, "done", 30.0);
    fx.board.add("p", json!({ "id": "t_20260101_two2", "status": "done", "doneAt": days_ago(2.0), "sessionId": sid(91), "earlierSessions": [{ "sessionId": sid(4) }] }));
    let both = fx.session(4);
    // A session a ticket had before.
    fx.board.add("p", json!({ "id": "t_20260101_earl", "status": "done", "doneAt": days_ago(20.0), "sessionId": sid(92), "earlierSessions": [{ "sessionId": sid(5) }] }));
    let earlier = fx.session(5);
    // Names that are no session ids, and loose files.
    write(fx.root.join(DASHED).join("notes/node_modules/x.js"), "x");
    write(fx.root.join(DASHED).join("notes/node_modules/.package-lock.json"), "");
    write(fx.root.join("loose.py"), "x");
    fx.hourly().await;
    fx.button().await;
    assert!(untouched(&unknown) && shared.iter().all(|s| untouched(s)));
    assert!(bulky_gone(&both));
    assert!(!earlier.exists());
    assert!(fx.root.join(DASHED).join("notes/node_modules/x.js").exists() && fx.root.join("loose.py").exists());
}

#[tokio::test]
async fn a_folder_a_program_uses_stays_until_it_ends() {
    let fx = fixture();
    fx.ticket(1, "done", 30.0);
    fx.ticket(2, "done", 2.0);
    let (a, b) = (fx.session(1), fx.session(2));
    *fx.used.lock() = Some([sid(1), sid(2)].into());
    fx.hourly().await;
    fx.button().await;
    assert!(untouched(&a) && untouched(&b));
    // The look fails: nothing goes.
    *fx.used.lock() = None;
    fx.hourly().await;
    fx.button().await;
    assert!(untouched(&a) && untouched(&b));
    *fx.used.lock() = Some(HashSet::new());
    fx.hourly().await;
    assert!(!a.exists() && bulky_gone(&b));
}

#[tokio::test]
async fn a_run_that_starts_meanwhile_is_left_alone() {
    let fx = fixture();
    let id = fx.ticket(1, "done", 30.0);
    let s = fx.session(1);
    let lock = fx.git.session_lock("p", &id);
    let held = lock.lock().await;
    fx.button().await;
    assert!(untouched(&s));
    drop(held);
    // Reopened between the look at the board and the removal (the look at the processes comes in between).
    let (board, tid) = (fx.board.clone(), id.clone());
    fx.git.work_files.lock().look = Some(Arc::new(move || {
        board.patch("p", &tid, patch1("status", json!("in_progress"))).unwrap();
        Some(HashSet::new())
    }));
    fx.button().await;
    assert!(untouched(&s));
}

#[tokio::test]
async fn links_are_never_followed() {
    let fx = fixture();
    let out = fx.t.path().join("outside");
    write(out.join("node_modules/pkg/i.js"), "mine");
    write(out.join("node_modules/.package-lock.json"), "");
    write(out.join("scratchpad/node_modules/pkg/i.js"), "mine");
    write(out.join("scratchpad/node_modules/.package-lock.json"), "");
    let link = |a: &Path, b: PathBuf| std::os::unix::fs::symlink(a, b).unwrap();
    // Links inside a session's folder.
    fx.ticket(1, "done", 2.0);
    let s = fx.session(1);
    link(&out, s.join("linked"));
    write(s.join("app/package.json"), "{}");
    link(&out.join("node_modules"), s.join("app/node_modules"));
    // The session's folder itself, and the one above it, are links.
    fx.ticket(2, "done", 30.0);
    link(&out, fx.root.join(DASHED).join(sid(2)));
    fx.ticket(3, "done", 30.0);
    fs::create_dir_all(out.join("d").join(sid(3))).unwrap();
    link(&out.join("d"), fx.root.join("-linked"));
    fx.hourly().await;
    assert!(bulky_gone(&s) && s.join("app/node_modules").is_symlink());
    fx.board.patch("p", "t_20260101_0001", patch1("doneAt", json!(days_ago(15.0)))).unwrap();
    fx.button().await;
    assert!(!s.exists());
    assert!(out.join("node_modules/pkg/i.js").exists() && out.join("scratchpad/node_modules/pkg/i.js").exists() && out.join("d").join(sid(3)).is_dir());
    // Claude's folder itself a link: nothing is looked at.
    let real = fx.t.path().join("real");
    fs::rename(&fx.root, &real).unwrap();
    link(&real, fx.root.clone());
    fx.ticket(5, "done", 30.0);
    write(real.join(DASHED).join(sid(5)).join("a.md"), "x");
    fx.button().await;
    assert!(real.join(DASHED).join(sid(5)).join("a.md").exists());
}

#[tokio::test]
async fn build_output_goes_by_its_marker_and_never_by_name_or_size() {
    let fx = fixture();
    fx.ticket(1, "done", 2.0);
    let s = fx.session(1);
    cargo_target(&s.join("built-here"));
    write(s.join("target/debug/big.bin"), &"x".repeat(100_000));
    write(s.join("dist/site.html"), "x");
    write(s.join("venv/settings.py"), "mine");
    write(s.join("env2/CACHEDIR.TAG"), "not a signature");
    write(s.join("py/.venv/pyvenv.cfg"), "home = /usr");
    fx.hourly().await;
    assert!(!s.join("built-here").exists() && !s.join("py/.venv").exists());
    assert!(s.join("target/debug/big.bin").exists() && s.join("dist/site.html").exists());
    assert!(s.join("venv/settings.py").exists() && s.join("env2").exists());
}

#[tokio::test]
async fn clean_code_copies_go_and_ones_with_unsaved_work_stay() {
    let fx = fixture();
    fx.ticket(1, "done", 2.0);
    let s = fx.session(1);
    let copy = |name: &str| {
        let d = fx.clone_in(&s, name);
        write(d.join("node_modules/pkg/i.js"), "x");
        write(d.join("node_modules/.package-lock.json"), "");
        cargo_target(&d.join("target"));
        d
    };
    let clean = copy("clean");
    let changed = copy("changed");
    write(changed.join("src/a.ts"), "changed");
    let new = copy("new");
    write(new.join("notes.md"), "new");
    let hidden = copy("ignored-file");
    write(hidden.join(".env"), "KEY=1");
    let staged = copy("staged");
    write(staged.join("b.ts"), "b");
    sh(&staged, &["add", "b.ts"]);
    let stash = copy("stash");
    write(stash.join("src/a.ts"), "stashed");
    sh(&stash, &["stash"]);
    let commit = copy("commit");
    write(commit.join("src/a.ts"), "committed");
    sh(&commit, &["commit", "-qam", "only here"]);
    // Committed, then taken back: only the copy's own history has it.
    let lost = copy("lost");
    write(lost.join("src/a.ts"), "committed");
    sh(&lost, &["commit", "-qam", "only here"]);
    sh(&lost, &["reset", "-q", "--hard", "HEAD~1"]);
    let flagged = copy("flagged");
    sh(&flagged, &["update-index", "--assume-unchanged", "src/a.ts"]);
    write(flagged.join("src/a.ts"), "changed, git told not to look");
    let nested = copy("nested");
    fs::create_dir_all(nested.join("lib")).unwrap();
    sh(&nested.join("lib"), &["init", "-q"]);
    // The copy's own other copies would lose their repo.
    let base = copy("base");
    sh(&base, &["worktree", "add", "-q", "--detach", &s.join("of-base").to_string_lossy()]);
    // No repo elsewhere at all.
    let alone = s.join("alone");
    write(alone.join("a.txt"), "a");
    sh(&alone, &["init", "-q"]);
    sh(&alone, &["add", "."]);
    sh(&alone, &["commit", "-qm", "only here"]);
    // Cloned from a repo that is in the temp folder too.
    sh(&s, &["clone", "-q", &alone.to_string_lossy(), "of-alone"]);
    fx.hourly().await;
    assert!(!clean.exists());
    for d in [&changed, &new, &hidden, &staged, &stash, &commit, &lost, &flagged, &nested, &base] {
        assert!(d.join("src/a.ts").exists(), "{}", d.display());
        assert!(!d.join("node_modules").exists() && !d.join("target").exists(), "{}", d.display());
    }
    assert_eq!(fs::read_to_string(changed.join("src/a.ts")).unwrap(), "changed");
    assert!(hidden.join(".env").exists() && nested.join("lib/.git").exists());
    assert!(alone.join("a.txt").exists() && s.join("of-alone/a.txt").exists() && s.join("of-base/src/a.ts").exists());
}

#[tokio::test]
async fn a_copy_of_a_repo_on_a_server_is_clean_once_its_commits_are_there() {
    let fx = fixture();
    fx.ticket(1, "done", 2.0);
    let s = fx.session(1);
    // The network can't be used here: these look as if cloned from the server.
    let from_server = |name: &str| {
        let d = fx.clone_in(&s, name);
        let log = d.join(".git/logs/HEAD");
        let text = fs::read_to_string(&log).unwrap().replace(&*fx.project.to_string_lossy(), "https://example.com/app.git");
        fs::write(&log, text).unwrap();
        d
    };
    let (pushed, ahead) = (from_server("pushed"), from_server("ahead"));
    // Cloned from a folder and only then pointed at a server: the server may not have it.
    let moved = fx.clone_in(&s, "moved");
    write(ahead.join("src/a.ts"), "not pushed");
    sh(&ahead, &["commit", "-qam", "not pushed"]);
    for d in [&pushed, &ahead, &moved] {
        sh(d, &["remote", "set-url", "origin", "https://example.com/app.git"]);
    }
    fx.hourly().await;
    assert!(!pushed.exists() && ahead.exists() && moved.exists());
}

#[tokio::test]
async fn a_linked_copy_goes_with_its_entry_when_its_commits_are_in_the_repo() {
    let fx = fixture();
    fx.ticket(1, "done", 2.0);
    let s = fx.session(1);
    let add = |name: &str, args: &[&str]| {
        let d = s.join(name);
        sh(&fx.project, &[&["worktree", "add", "-q"], args, &[d.to_str().unwrap()]].concat());
        d
    };
    let branch = add("branch", &["-b", "try"]);
    write(branch.join("src/a.ts"), "on a branch");
    sh(&branch, &["commit", "-qam", "on a branch"]);
    let loose = add("loose", &["--detach"]);
    write(loose.join("src/a.ts"), "on no branch");
    sh(&loose, &["commit", "-qam", "on no branch"]);
    let dirty = add("dirty", &["--detach"]);
    write(dirty.join("src/a.ts"), "changed");
    fx.hourly().await;
    assert!(!branch.exists() && loose.exists() && dirty.exists());
    let list = sh(&fx.project, &["worktree", "list"]);
    assert!(!list.contains("/branch") && list.contains("/loose") && list.contains("/dirty"), "{list}");
    assert_eq!(sh(&fx.project, &["show", "try:src/a.ts"]), "on a branch");
    // After 14 days they all go, and the project doesn't keep listing them.
    fx.board.patch("p", "t_20260101_0001", patch1("doneAt", json!(days_ago(15.0)))).unwrap();
    fx.hourly().await;
    assert!(!s.exists());
    assert_eq!(sh(&fx.project, &["worktree", "list"]).lines().count(), 1);
    assert!(fx.project.join("src/a.ts").exists());
}

#[tokio::test]
async fn in_a_copy_only_ignored_and_untracked_packages_go() {
    let fx = fixture();
    fx.ticket(1, "done", 2.0);
    let s = fx.session(1);
    let d = fx.clone_in(&s, "copy");
    write(d.join("notes.md"), "unsaved");
    // Not ignored, and in the version history.
    cargo_target(&d.join("out"));
    write(d.join("lib/node_modules/mine.js"), "tracked");
    write(d.join("lib/node_modules/.package-lock.json"), "");
    sh(&d, &["add", "-f", "lib/node_modules/mine.js"]);
    write(d.join("node_modules/pkg/i.js"), "x");
    write(d.join("node_modules/.package-lock.json"), "");
    // A ticket's folder copied with `cp`, the ticket's folder gone since: its .gitignore still counts.
    let orphan = s.join("orphan");
    write(orphan.join(".git"), "gitdir: /nonexistent/ckanban-work-files-test\n");
    write(orphan.join(".gitignore"), "target\n");
    write(orphan.join("src/a.ts"), "a");
    cargo_target(&orphan.join("target"));
    write(orphan.join("node_modules/pkg/i.js"), "x");
    write(orphan.join("node_modules/.package-lock.json"), "");
    // What it tracked can't be known, so a folder that often is someone's own stays.
    write(orphan.join(".cache/keep.txt"), "maybe tracked");
    write(orphan.join(".gitignore"), "target\n.cache\n");
    // A repo git can't read for another reason: nothing in it goes.
    let broken = s.join("broken");
    write(broken.join(".git/HEAD"), "nonsense");
    write(broken.join(".gitignore"), "node_modules\n");
    write(broken.join("node_modules/pkg/i.js"), "x");
    write(broken.join("node_modules/.package-lock.json"), "");
    fx.hourly().await;
    assert!(d.join("notes.md").exists() && d.join("out/debug/app").exists() && d.join("lib/node_modules/mine.js").exists());
    assert!(!d.join("node_modules").exists());
    assert!(!orphan.join("target").exists() && orphan.join("src/a.ts").exists() && orphan.join("node_modules/pkg/i.js").exists());
    assert!(orphan.join(".cache/keep.txt").exists());
    assert!(broken.join("node_modules/pkg/i.js").exists());
}

#[tokio::test]
async fn unsaved_work_inside_packages_and_caches_stays() {
    let fx = fixture();
    fx.ticket(1, "done", 2.0);
    let s = fx.session(1);
    let work = |at: PathBuf| {
        fs::create_dir_all(&at).unwrap();
        let d = fx.clone_in(&at, "repo");
        write(d.join("mine.txt"), "unsaved");
        d.join("mine.txt")
    };
    let in_cache = work(s.join(".cache/x"));
    cargo_target(&s.join("built"));
    let in_build = work(s.join("built/tmp"));
    // In the packages of a code copy, where git only says that they are ignored.
    let copy = fx.clone_in(&s, "copy");
    write(copy.join("node_modules/.package-lock.json"), "");
    let in_packages = work(copy.join("node_modules/@s"));
    // A repo without files of its own (a stand-in for a server).
    sh(&s, &["init", "-q", "--bare", "venv/origin.git"]);
    write(s.join("venv/pyvenv.cfg"), "home = /usr");
    // A clean one in there is no reason to stay.
    fs::create_dir_all(s.join("lib/.cache")).unwrap();
    fx.clone_in(&s.join("lib/.cache"), "clean");
    fx.hourly().await;
    assert!(in_cache.exists() && in_build.exists() && in_packages.exists() && s.join("venv/origin.git").exists());
    assert!(!s.join("lib/.cache").exists() && !s.join("node_modules").exists());
}

#[tokio::test]
async fn work_that_git_status_does_not_show_keeps_a_code_copy() {
    let fx = fixture();
    fx.ticket(1, "done", 2.0);
    let s = fx.session(1);
    // The project has two commits, so there is something to rebase.
    write(fx.project.join("b.ts"), "b");
    sh(&fx.project, &["add", "."]);
    sh(&fx.project, &["commit", "-qm", "second"]);
    // An unsaved change put aside by a rebase that is paused.
    let paused = fx.clone_in(&s, "paused");
    let linked = s.join("linked");
    sh(&fx.project, &["worktree", "add", "-q", "-b", "side", linked.to_str().unwrap()]);
    for d in [&paused, &linked] {
        write(d.join("src/a.ts"), "unsaved");
        sh(d, &["-c", "sequence.editor=echo break >", "rebase", "-q", "-i", "--autostash", "HEAD~1"]);
        assert_eq!(sh(d, &["status", "--porcelain"]), "");
    }
    // A commit made in a side copy that is gone since: on no branch and in no history.
    let dangling = fx.clone_in(&s, "dangling");
    let side = s.join("side");
    sh(&dangling, &["worktree", "add", "-q", "--detach", side.to_str().unwrap()]);
    write(side.join("src/a.ts"), "only here");
    sh(&side, &["commit", "-qam", "only here"]);
    sh(&dangling, &["worktree", "remove", side.to_str().unwrap()]);
    // A folder git can't read: it only warns.
    let closed = fx.clone_in(&s, "closed");
    write(closed.join("private/mine.txt"), "mine");
    fs::set_permissions(closed.join("private"), fs::Permissions::from_mode(0o000)).unwrap();
    // A linked copy the user locked.
    let locked = s.join("locked");
    sh(&fx.project, &["worktree", "add", "-q", "--detach", "--lock", locked.to_str().unwrap()]);
    let r = fx.hourly().await;
    for d in [&paused, &linked, &dangling, &closed, &locked] {
        assert!(d.join("src/a.ts").exists(), "{}", d.display());
    }
    assert_eq!(r.decisions[0]["dirs"], json!(["scratchpad/node_modules"]));
    fs::set_permissions(closed.join("private"), fs::Permissions::from_mode(0o700)).unwrap();
}

#[tokio::test]
async fn a_repo_in_a_temp_folder_is_not_somewhere_else() {
    let fx = fixture();
    fx.ticket(1, "done", 2.0);
    let s = fx.session(1);
    let copy = fx.clone_in(&s, "copy");
    fx.git.work_files.lock().temps.push(fx.t.path().to_path_buf());
    fx.hourly().await;
    assert!(copy.join("src/a.ts").exists());
}

#[tokio::test]
async fn tickets_with_nothing_to_remove_do_not_hold_up_the_others() {
    let fx = fixture();
    for n in 1..=3 {
        fx.ticket(n, "done", 10.0);
        write(fx.root.join(DASHED).join(sid(n)).join("scratchpad/report.md"), "a result");
    }
    fx.ticket(4, "done", 2.0);
    let s = fx.session(4);
    fx.git.clear_work_files(BULKY_AFTER_MS, Some(1), true).await;
    assert!(bulky_gone(&s));
}

#[tokio::test]
async fn read_only_folders_go_too() {
    let fx = fixture();
    fx.ticket(1, "done", 15.0);
    let s = fx.session(1);
    write(s.join("go/mod/pkg/a.go"), "a");
    fs::set_permissions(s.join("go/mod/pkg"), fs::Permissions::from_mode(0o555)).unwrap();
    fx.hourly().await;
    assert!(!s.exists());
}

#[tokio::test]
async fn deletes_off_only_reports() {
    let fx = fixture();
    fx.ticket(1, "done", 2.0);
    fx.ticket(2, "done", 15.0);
    let (a, b) = (fx.session(1), fx.session(2));
    let pass = || fx.git.clear_work_files(BULKY_AFTER_MS, None, false);
    let r = pass().await;
    assert!(untouched(&a) && untouched(&b));
    assert_eq!((r.bytes, r.tickets.len()), (0, 2));
    let log = || ckanban_core::jsonl::read_all(&dryrun::log_path(&fx.data)).unwrap_or_default();
    assert_eq!(log().len(), 2);
    assert_eq!((&log()[1]["job"], &log()[1]["dirs"], &log()[1]["bytes"]), (&json!("work-files"), &json!(["scratchpad/node_modules"]), &json!(1)));
    // Logged once, not every hour.
    pass().await;
    assert_eq!(log().len(), 2);
}

#[tokio::test]
async fn an_hourly_pass_works_on_a_few_tickets_and_goes_on_the_next_time() {
    let fx = fixture();
    let s: Vec<PathBuf> = (1..=3).map(|n| {
        fx.ticket(n, "done", 10.0 - n as f64);
        fx.session(n)
    }).collect();
    for left in [1, 0] {
        fx.git.clear_work_files(BULKY_AFTER_MS, Some(2), true).await;
        assert_eq!(s.iter().filter(|s| untouched(s)).count(), left);
    }
}

#[test]
fn a_trial_server_leaves_the_real_folder_alone() {
    let t = tempfile::tempdir().unwrap();
    assert_eq!(default_root(t.path()), None);
    let real = default_root(Path::new("/Users/x/.claude-kanban")).unwrap();
    assert!(real.ends_with(format!("claude-{}", unsafe { libc::geteuid() })), "{real:?}");
}

/// The real look: a program is found by its working folder, an open file, an argument or a setting.
#[tokio::test]
async fn the_look_finds_programs_by_folder_file_argument_and_setting() {
    let t = tempfile::tempdir().unwrap();
    let dir = |n: u32| {
        let d = t.path().join(sid(n));
        fs::create_dir_all(&d).unwrap();
        d
    };
    let sleep = || {
        let mut c = tokio::process::Command::new("/bin/sleep");
        c.arg("60").kill_on_drop(true);
        c
    };
    let _cwd = sleep().current_dir(dir(0xa1)).spawn().unwrap();
    let _file = sleep().stdin(fs::File::create(dir(0xa2).join("log")).unwrap()).spawn().unwrap();
    // Programs of the system hide their settings, so this test's own program is the one that shows them.
    let mut me = tokio::process::Command::new(std::env::current_exe().unwrap());
    me.args(["--ignored", "--exact", "git::work_files::tests::sleeps", &sid(0xa3)]).env("SOME_FOLDER", dir(0xa4)).stdout(Stdio::null()).kill_on_drop(true);
    let _me = me.spawn().unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let got = sessions_in_use().await.expect("the processes can be listed");
    let found: Vec<bool> = [0xa1, 0xa2, 0xa3, 0xa4, 0xa5].map(|n| got.contains(&sid(n))).to_vec();
    assert_eq!(found, [true, true, true, true, false]);
}

#[test]
#[ignore = "started by the test above"]
fn sleeps() {
    std::thread::sleep(Duration::from_secs(30));
}
