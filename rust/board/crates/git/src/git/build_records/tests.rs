use super::*;
use crate::git::ops::mem::MemBoard;
use crate::git::repo;
use std::process::Command;

const DAY: u64 = 86_400;

fn touch(p: &Path, at: SystemTime) {
    fs::File::open(p).unwrap().set_modified(at).unwrap();
}

/// The set names a tidy of `f` leaves, sorted.
fn left(root: &Path, rel: &str) -> Vec<String> {
    names(&root.join(rel).join("incremental"))
}

/// Every file and folder under `root`.
fn tree(root: &Path) -> BTreeSet<PathBuf> {
    let (mut out, mut stack) = (BTreeSet::new(), vec![root.to_path_buf()]);
    while let Some(d) = stack.pop() {
        for e in fs::read_dir(&d).unwrap().flatten() {
            if e.file_type().unwrap().is_dir() {
                stack.push(e.path());
            }
            out.insert(e.path().strip_prefix(root).unwrap().to_path_buf());
        }
    }
    out
}

/// A build record as cargo writes it. `deps`: package id, name and fingerprint of what it was built on.
struct Rec<'a> {
    package: &'a str,
    /// `lib-x`, `test-lib-x`...
    name: &'a str,
    hash: u64,
    fingerprint: u64,
    features: &'a str,
    deps: &'a [(u64, &'a str, u64)],
    /// The crate's id: its set, and the symbol in the built file (0: a built file that names none).
    id: u64,
    days_ago: u64,
}

fn base62_of(id: u64) -> String {
    const D: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let (mut n, mut s) = (id - 2, Vec::new());
    loop {
        s.push(D[(n % 62) as usize]);
        n /= 62;
        if n == 0 {
            break;
        }
    }
    s.reverse();
    String::from_utf8(s).unwrap()
}

fn base36(mut n: u64) -> String {
    let mut s = vec![b'0'; 13];
    for c in s.iter_mut().rev() {
        *c = b"0123456789abcdefghijklmnopqrstuvwxyz"[(n % 36) as usize];
        n /= 36;
    }
    String::from_utf8(s).unwrap()
}

fn crate_of(name: &str) -> String {
    name.trim_start_matches("test-").trim_start_matches("lib-").trim_start_matches("bin-").replace('-', "_")
}

/// Writes the record, its built file and its set in `<root>/<rel>`.
fn write(root: &Path, rel: &str, now: SystemTime, r: &Rec) -> String {
    let at = now - Duration::from_secs(r.days_ago * DAY);
    let krate = crate_of(r.name);
    let hash = format!("{:016x}", r.hash);
    let d = root.join(rel).join("build").join(r.package).join(&hash);
    let f = d.join("fingerprint");
    fs::create_dir_all(&f).unwrap();
    fs::create_dir_all(d.join("out")).unwrap();
    let j = json!({
        "rustc": 1, "features": r.features, "declared_features": "[]", "target": 5, "profile": if r.name.starts_with("test-") { 8 } else { 7 }, "path": 3,
        "deps": r.deps.iter().map(|(id, n, fp)| json!([id, n, false, fp])).collect::<Vec<_>>(),
        "local": [], "rustflags": [], "config": 1, "compile_kind": 0
    });
    fs::write(f.join(format!("{}.json", r.name)), j.to_string()).unwrap();
    fs::write(f.join(r.name), r.fingerprint.to_le_bytes().iter().map(|b| format!("{b:02x}")).collect::<String>()).unwrap();
    fs::write(f.join("invoked.timestamp"), "x").unwrap();
    touch(&f.join("invoked.timestamp"), at);
    fs::write(d.join("out").join(format!("{krate}-{hash}.d")), "").unwrap();
    let symbol = if r.id == 0 { "nothing".into() } else { format!("..._RNvCs{}_{}{krate}4main...", base62_of(r.id), krate.len()) };
    fs::write(d.join("out").join(format!("{krate}-{hash}")), symbol).unwrap();
    let set = format!("{krate}-{}", base36(if r.id == 0 { r.hash } else { r.id }));
    let s = root.join(rel).join("incremental").join(&set).join("s-1-2-3");
    fs::create_dir_all(&s).unwrap();
    fs::write(s.join("query-cache.bin"), "x".repeat(1000)).unwrap();
    touch(&s, at);
    touch(s.parent().unwrap(), at);
    set
}

const T: &str = "rust/target/local";

/// A Rust project's build folder with every case: which set is which, by what it is.
struct Sets {
    replaced: String,
    replaced_test: String,
    replaced_user: String,
    kept: Vec<String>,
}

/// A file put in place now counts as changed now, whatever its modified time says, so the tests' day is 4 days ahead and
/// today is "4 days ago".
fn test_day() -> SystemTime {
    SystemTime::now() + Duration::from_secs(4 * DAY)
}

/// `core` got another dependency 4 days ago; `app` is built on it. Builds: 10 days ago (before) and yesterday (after).
fn fill(root: &Path, now: SystemTime) -> Sets {
    let ago = |d: u64| now - Duration::from_secs(d * DAY);
    fs::create_dir_all(root.join(T)).unwrap();
    fs::create_dir_all(root.join("rust/core")).unwrap();
    for (f, text) in [("rust/Cargo.lock", ""), ("rust/Cargo.toml", "[package]\nname = \"app\"\n[workspace]\n"), ("rust/core/Cargo.toml", "[package]\nname = \"core\"\n")] {
        fs::write(root.join(f), text).unwrap();
        touch(&root.join(f), ago(4));
    }
    for l in LOCKS {
        fs::write(root.join(T).join(l), "").unwrap();
    }
    let w = |r: Rec| write(root, T, now, &r);
    let base = Rec { package: "core", name: "lib-core", hash: 1, fingerprint: 101, features: "[]", deps: &[(50, "serde", 500)], id: 1001, days_ago: 10 };
    let new = &[(50, "serde", 500), (51, "sha2", 510)][..];
    let replaced = w(Rec { ..base });
    let replaced_test = w(Rec { name: "test-lib-core", hash: 2, fingerprint: 102, id: 1002, ..base });
    let replaced_user = w(Rec { package: "app", name: "bin-app", hash: 3, fingerprint: 103, deps: &[(60, "core", 101)], id: 1003, ..base });
    let mut kept = vec![
        // Today's normal and test build. Core's own last compile is older than `UNUSED`: its user's isn't.
        w(Rec { hash: 11, fingerprint: 111, deps: new, id: 1011, days_ago: 3, ..base }),
        w(Rec { name: "test-lib-core", hash: 12, fingerprint: 112, deps: new, id: 1012, days_ago: 3, ..base }),
        w(Rec { package: "app", name: "bin-app", hash: 13, fingerprint: 113, deps: &[(60, "core", 111)], id: 1013, days_ago: 1, ..base }),
        // Another choice of packages: the same dependencies, one with other features.
        w(Rec { hash: 14, fingerprint: 114, deps: &[(50, "serde", 501), (51, "sha2", 510)], id: 1014, ..base }),
        // Other features of the crate itself, never built since.
        w(Rec { hash: 15, fingerprint: 115, features: "[\"x\"]", id: 1015, ..base }),
        // Out of date, but its built file doesn't say which set it has.
        w(Rec { hash: 16, fingerprint: 116, deps: &[(52, "old", 520)], id: 0, ..base }),
        // Out of date, but written yesterday.
        w(Rec { hash: 17, fingerprint: 117, deps: &[(53, "older", 530)], id: 1017, ..base }),
    ];
    touch(&root.join(T).join("incremental").join(&kept[6]), ago(1));
    // No record at all.
    let stray = format!("core-{}", base36(9999));
    fs::create_dir_all(root.join(T).join("incremental").join(&stray)).unwrap();
    touch(&root.join(T).join("incremental").join(&stray), ago(20));
    kept.push(stray);
    // The live board's folder looks the same and stays whole.
    for (hash, id, deps, days_ago) in [(1, 1001, base.deps, 10), (11, 1011, new, 1)] {
        write(root, "rust/target/release", now, &Rec { hash, fingerprint: 200 + hash, deps, id, days_ago, ..base });
    }
    fs::write(root.join("rust/target/release/.cargo-lock"), "").unwrap();
    kept.sort();
    Sets { replaced, replaced_test, replaced_user, kept }
}

impl Sets {
    fn gone(&self) -> Vec<String> {
        let mut v = vec![self.replaced.clone(), self.replaced_test.clone(), self.replaced_user.clone()];
        v.sort();
        v
    }
}

fn names_of(gone: &[Gone]) -> Vec<String> {
    let mut v: Vec<String> = gone.iter().map(|g| g.path.rsplit('/').next().unwrap().to_string()).collect();
    v.sort();
    v
}

struct Fx {
    _t: tempfile::TempDir,
    data: PathBuf,
    project: PathBuf,
    board: Arc<MemBoard>,
    git: Arc<Git>,
    now: SystemTime,
}

fn fixture() -> Fx {
    let t = tempfile::tempdir().unwrap();
    let data = t.path().join("data");
    let project = t.path().join("proj");
    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(&project).unwrap();
    let board = Arc::new(MemBoard::default());
    board.add_profile(json!({ "slug": "p", "path": project.to_string_lossy() }));
    let git = Git::new(&data, board.clone());
    Fx { _t: t, data, project, board, git, now: test_day() }
}

impl Fx {
    /// A main ticket with its own copy of the folder, full of builds.
    fn feature(&self, id: &str, status: &str) -> (PathBuf, Sets) {
        let wt = repo::worktree_dir(&self.project, "p", id);
        fs::create_dir_all(&wt).unwrap();
        let sets = fill(&wt, self.now);
        self.board.add("p", json!({ "id": id, "status": status, "main": true, "worktree": wt.to_string_lossy() }));
        (wt, sets)
    }
    async fn tidy(&self) -> Vec<Gone> {
        self.git.tidy_build_records(self.now, true).await
    }
}

#[tokio::test]
async fn replaced_sets_go_and_everything_else_stays() {
    let fx = fixture();
    let main = fill(&fx.project, fx.now);
    let (wt, copy) = fx.feature("t_20260101_feat", "in_progress");
    let (done, _) = fx.feature("t_20260101_done", "done");
    for (dir, sets) in [(&fx.project, &main), (&wt, &copy)] {
        let before = tree(dir);
        let gone = fx.tidy_one(dir).await;
        assert_eq!(names_of(&gone), sets.gone());
        assert!(gone.iter().all(|g| g.bytes == 1000 && g.why.contains("the dependencies of core changed")), "{gone:?}");
        assert_eq!(left(dir, T), sets.kept);
        // Nothing but those three folders went: records, built files, `release` and the project's files are all there.
        let went: BTreeSet<PathBuf> = before.difference(&tree(dir)).cloned().collect();
        assert!(went.iter().all(|p| sets.gone().iter().any(|s| p.starts_with(Path::new(T).join("incremental").join(s)))), "{went:?}");
        assert_eq!(left(dir, "rust/target/release").len(), 2);
    }
    assert_eq!(left(&done, T).len(), 11, "a Done feature's copy goes whole with the sweep");
    assert_eq!(fx.tidy().await, [], "nothing left to do");
}

impl Fx {
    /// One pass, and what it removed in `dir` (the first pass does every folder, so this undoes the others' part).
    async fn tidy_one(&self, dir: &Path) -> Vec<Gone> {
        let main_id = dir.file_name().and_then(|n| n.to_str()).filter(|n| n.starts_with("t_")).map(str::to_string);
        self.git.tidy_place(&Place { slug: "p".into(), dir: dir.to_path_buf(), main_id }, self.now, true).await
    }
}

#[tokio::test]
async fn a_folder_in_use_is_left_alone() {
    let fx = fixture();
    let id = "t_20260101_feat";
    let (wt, sets) = fx.feature(id, "in_progress");
    let busy = |what: &'static str| {
        let (fx, wt) = (&fx, &wt);
        async move {
            assert_eq!(fx.tidy().await, [], "{what}");
            assert_eq!(left(wt, T).len(), 11, "{what}");
        }
    };
    // A run of the feature's ticket, then of a task that works in the same copy.
    fx.board.running.lock().push(id.into());
    busy("its run").await;
    fx.board.running.lock().clear();
    fx.board.add("p", json!({ "id": "t_20260101_task", "status": "in_progress", "parentId": id, "worktree": wt.to_string_lossy() }));
    fx.board.running.lock().push("t_20260101_task".into());
    busy("a task's run in it").await;
    fx.board.running.lock().clear();
    // A run starting (session lock), a task's copy being made from it (merge lock).
    for lock in [fx.git.session_lock("p", id), fx.git.merge_lock("p", id)] {
        let _held = lock.lock().await;
        busy("a lock").await;
    }
    // A build holding any of cargo's locks.
    for l in LOCKS {
        let f = fs::File::open(wt.join(T).join(l)).unwrap();
        f.lock().unwrap();
        busy(l).await;
    }
    // A process working in it, and one running from it with its working folder elsewhere.
    let mut child = Command::new("sleep").arg("30").current_dir(wt.join("rust/core")).spawn().unwrap();
    busy("a process in it").await;
    child.kill().unwrap();
    child.wait().unwrap();
    let program = wt.join("rust/target/local/mine");
    fs::copy(std::env::current_exe().unwrap(), &program).unwrap();
    let mut child = Command::new(&program).args(["--ignored", "--exact", "git::build_records::tests::sleeps"]).current_dir("/").stdout(std::process::Stdio::null()).spawn().unwrap();
    busy("a program from it").await;
    child.kill().unwrap();
    child.wait().unwrap();
    assert_eq!(names_of(&fx.tidy().await), sets.gone(), "free again");
}

/// Only for the test above: a program that keeps running.
#[test]
#[ignore]
fn sleeps() {
    std::thread::sleep(Duration::from_secs(30));
}

#[test]
fn the_locks_are_held_until_it_is_done() {
    let fx = fixture();
    let id = "t_20260101_feat";
    let (wt, sets) = fx.feature(id, "in_progress");
    let held = wt.clone();
    let free = move || {
        for l in LOCKS {
            assert!(fs::File::open(held.join(T).join(l)).unwrap().try_lock().is_err(), "a build would wait");
        }
        true
    };
    assert_eq!(names_of(&clean(&wt, Path::new(T), fx.now, &mut Links::new(), &free)), sets.gone());
    // Asked before each set, so a run that starts meanwhile stops it.
    let (wt, sets) = fx.feature("t_20260101_two2", "in_progress");
    let n = std::cell::Cell::new(0);
    let gone = clean(&wt, Path::new(T), fx.now, &mut Links::new(), &|| n.replace(n.get() + 1) == 0);
    assert_eq!((gone.len(), left(&wt, T).len()), (1, sets.kept.len() + 2));
}

#[tokio::test]
async fn deletes_off_only_reports_and_once() {
    let fx = fixture();
    let sets = fill(&fx.project, fx.now);
    for _ in 0..2 {
        assert_eq!(names_of(&fx.git.tidy_build_records(fx.now, false).await), sets.gone());
    }
    assert_eq!(left(&fx.project, T).len(), 11);
    let log = ckanban_core::jsonl::read_all(&dryrun::log_path(&fx.data)).unwrap_or_default();
    assert_eq!(log.len(), 3);
    assert!(log.iter().all(|l| l["job"] == "build-records" && l["bytes"] == 1000 && l["reason"].as_str().unwrap().contains("replaced by")));
}

#[test]
fn nothing_goes_until_a_build_ran_after_the_cargo_files_changed() {
    let t = tempfile::tempdir().unwrap();
    let now = test_day();
    let sets = fill(t.path(), now);
    let dir = t.path().join(T);
    let goes = || plan(&dir, now, &mut Links::new()).into_iter().filter(|v| v.replaced_by.is_some()).count();
    assert_eq!(goes(), 3);
    // The dependency may have been taken out again an hour ago: the old build may be the current one again.
    touch(&t.path().join("rust/core/Cargo.toml"), now - Duration::from_secs(3600));
    assert_eq!(goes(), 0);
    touch(&t.path().join("rust/core/Cargo.toml"), now - Duration::from_secs(4 * DAY));
    // The newer set isn't there: nothing replaced it.
    fs::remove_dir_all(dir.join("incremental").join(&sets.kept.iter().find(|k| k.ends_with(&base36(1011))).unwrap())).unwrap();
    assert_eq!(goes(), 2);
    // A record of the package that can't be read may be the one in use; other packages aren't kept by it.
    let half = dir.join("build/core/00000000000000ff/fingerprint");
    fs::create_dir_all(&half).unwrap();
    assert_eq!(goes(), 2, "an empty record is no build");
    fs::write(half.join("invoked.timestamp"), "").unwrap();
    assert_eq!(goes(), 1);
    fs::remove_file(t.path().join("rust/Cargo.lock")).unwrap();
    assert_eq!(goes(), 0);
}

/// An old build that came back: its set was written long ago, but today's program is built on it.
#[test]
fn a_build_that_is_current_again_stays() {
    let t = tempfile::tempdir().unwrap();
    let now = test_day();
    let sets = fill(t.path(), now);
    // The change was undone 2 days ago (so the newer build is out of date now) and the program built since.
    for f in ["rust/Cargo.lock", "rust/Cargo.toml", "rust/core/Cargo.toml"] {
        touch(&t.path().join(f), now - Duration::from_secs(2 * DAY + 3600));
    }
    let r = Rec { package: "app", name: "bin-app", hash: 3, fingerprint: 103, features: "[]", deps: &[(60, "core", 101)], id: 1003, days_ago: 0 };
    write(t.path(), T, now, &r);
    fs::remove_dir_all(t.path().join(T).join("build/app").join(format!("{:016x}", 13))).unwrap();
    let vs = plan(&t.path().join(T), now, &mut Links::new());
    assert!(vs.iter().find(|v| v.set == sets.replaced).unwrap().replaced_by.is_none(), "{vs:?}");
    let undone = vs.iter().find(|v| v.set.ends_with(&base36(1011))).unwrap();
    assert_eq!(undone.replaced_by.as_ref(), Some(&sets.replaced), "{undone:?}");
}

#[cfg(unix)]
#[tokio::test]
async fn symlinks_are_never_followed_or_removed() {
    use std::os::unix::fs::symlink;
    let fx = fixture();
    let elsewhere = fx.data.join("elsewhere");
    let sets = fill(&elsewhere, fx.now);
    // The whole target folder linked, then only the sets folder, then one set.
    fs::create_dir_all(fx.project.join("rust")).unwrap();
    symlink(elsewhere.join("rust/target"), fx.project.join("rust/target")).unwrap();
    assert_eq!(fx.tidy().await, []);
    fs::remove_file(fx.project.join("rust/target")).unwrap();
    fill(&fx.project, fx.now);
    let inc = fx.project.join(T).join("incremental");
    fs::remove_dir_all(&inc).unwrap();
    symlink(elsewhere.join(T).join("incremental"), &inc).unwrap();
    assert_eq!(fx.tidy().await, []);
    fs::remove_file(&inc).unwrap();
    fill(&fx.project, fx.now);
    fs::remove_dir_all(inc.join(&sets.replaced)).unwrap();
    symlink(elsewhere.join(T).join("incremental").join(&sets.replaced), inc.join(&sets.replaced)).unwrap();
    assert!(!names_of(&fx.tidy().await).contains(&sets.replaced));
    assert!(inc.join(&sets.replaced).join("s-1-2-3").exists());
    assert_eq!(left(&elsewhere, T).len(), 11);
}

#[tokio::test]
async fn a_folder_without_rust_or_git_is_fine() {
    let fx = fixture();
    fs::write(fx.project.join("notes.txt"), "x").unwrap();
    fs::create_dir_all(fx.project.join("target/classes")).unwrap();
    assert_eq!(fx.tidy().await, []);
    assert_eq!(tree(&fx.project).len(), 3);
}

#[test]
fn a_program_running_from_release_does_not_count() {
    let l = |f: &str, p: &str| names_use_of(&format!("p1\nfcwd\nn/\nf{f}\nn{p}\n"), Path::new("/x/kanban"));
    assert!(!l("txt", "/x/kanban/rust/target/release/ckanban-rs"));
    assert!(l("txt", "/x/kanban/rust/target/local/ckanban-rs"));
    assert!(l("cwd", "/x/kanban/rust/target/release"));
    assert!(l("cwd", "/x/kanban"));
    assert!(!l("cwd", "/x/kanban-2"));
}

/// The doubts that keep a set although a newer build of the same kind has other dependencies.
#[test]
fn a_doubt_about_the_dependencies_keeps_it() {
    let t = tempfile::tempdir().unwrap();
    let now = test_day();
    let dir = t.path().join(T);
    let core = t.path().join("rust/core/Cargo.toml");
    let go = || {
        let vs = plan(&dir, now, &mut Links::new());
        vs.into_iter().filter(|v| v.replaced_by.is_some()).map(|v| v.set).collect::<Vec<_>>()
    };
    let again = || {
        let _ = fs::remove_dir_all(t.path().join("rust"));
        fill(t.path(), now)
    };
    // An optional dependency can be on without the record saying so.
    again();
    fs::write(&core, "[package]\nname = \"core\"\n[features]\nx = [\"dep:sha2\"]\n").unwrap();
    assert_eq!(go(), [] as [String; 0]);
    // Not one of the project's own packages, or two with its name.
    again();
    fs::write(&core, "[package]\nname = \"other\"\n").unwrap();
    assert_eq!(go(), [] as [String; 0]);
    again();
    fs::create_dir_all(t.path().join("rust/old")).unwrap();
    fs::write(t.path().join("rust/old/Cargo.toml"), "[package]\nname = \"core\"\n").unwrap();
    assert_eq!(go(), [] as [String; 0]);
    // Two current builds of the kind that disagree.
    again();
    let base = Rec { package: "core", name: "lib-core", hash: 21, fingerprint: 121, features: "[]", deps: &[(54, "third", 540)], id: 1021, days_ago: 1 };
    write(t.path(), T, now, &Rec { ..base });
    assert_eq!(go().len(), 1, "only the test build's, which has no second current one");
    // The newer build came right after the change: it may have read the file before it.
    let sets = again();
    for h in [11, 12, 14] {
        touch(&dir.join(format!("build/core/{h:016x}/fingerprint/invoked.timestamp")), now - Duration::from_secs(4 * DAY - 600));
    }
    fs::remove_dir_all(dir.join("build/app")).unwrap();
    assert_eq!(go(), [] as [String; 0]);
    // Its record was used yesterday, although the set wasn't written then.
    again();
    touch(&dir.join(format!("build/core/{:016x}/fingerprint/invoked.timestamp", 1)), now - Duration::from_secs(4 * DAY + 60));
    assert!(go().contains(&sets.replaced));
    let soon = now - Duration::from_secs(2 * DAY + 3600);
    let vs = plan(&dir, soon, &mut Links::new());
    assert!(vs.iter().find(|v| v.set == sets.replaced).unwrap().replaced_by.is_none(), "{vs:?}");
    // A build script's run.
    again();
    for (hash, id, dep, days_ago) in [(31, 1031, 1, 10), (32, 1032, 2, 1)] {
        write(t.path(), T, now, &Rec { package: "core", name: "run-build-script-build-script-build", hash, fingerprint: 130 + hash, features: "\"\"", deps: &[(dep, "build_script_build", 1)], id, days_ago });
    }
    assert!(go().iter().all(|s| !s.starts_with("run_build")));
}

#[tokio::test]
async fn work_anywhere_on_the_boards_counts() {
    let fx = fixture();
    let id = "t_20260101_feat";
    let (wt, sets) = fx.feature(id, "in_progress");
    fill(&fx.project, fx.now);
    // A Done ticket's chat in the project folder; another board's ticket linked to the feature's copy.
    fx.board.add_profile(json!({ "slug": "q", "path": fx.data.to_string_lossy() }));
    fx.board.add("p", json!({ "id": "t_20260101_old1", "status": "done" }));
    fx.board.add("q", json!({ "id": "t_20260101_link", "status": "in_progress", "workdir": wt.to_string_lossy() }));
    assert!(!fx.git.folder_in_use(&wt) && !fx.git.folder_in_use(&fx.project));
    fx.board.running.lock().push("t_20260101_old1".into());
    assert!(fx.git.folder_in_use(&fx.project) && !fx.git.folder_in_use(&wt));
    *fx.board.running.lock() = vec!["t_20260101_link".into()];
    assert!(fx.git.folder_in_use(&wt) && !fx.git.folder_in_use(&fx.project));
    assert_eq!(fx.tidy_one(&wt).await, []);
    fx.board.running.lock().clear();
    // Without version history a task's copy is made from the project folder, under its feature's merge lock.
    fx.board.add("p", json!({ "id": "t_20260101_infl", "status": "in_progress", "main": true }));
    let lock = fx.git.merge_lock("p", "t_20260101_infl");
    let held = lock.lock().await;
    assert_eq!(fx.tidy_one(&fx.project).await, []);
    drop(held);
    // Done between the list and the look: the sweep's now.
    fx.board.tickets.lock().get_mut(&("p".into(), id.into())).unwrap()["status"] = json!("done");
    assert_eq!(fx.tidy_one(&wt).await, []);
    fx.board.tickets.lock().get_mut(&("p".into(), id.into())).unwrap()["status"] = json!("in_progress");
    assert_eq!((names_of(&fx.tidy_one(&wt).await), names_of(&fx.tidy_one(&fx.project).await)), (sets.gone(), sets.gone()));
}

#[tokio::test]
async fn a_running_setup_counts() {
    let fx = fixture();
    let id = "t_20260101_feat";
    let (wt, _) = fx.feature(id, "in_progress");
    fx.board.profiles.lock()[0]["setupCommand"] = json!("sleep 2");
    fx.board.tickets.lock().get_mut(&("p".into(), id.into())).unwrap()["setupPending"] = json!(true);
    let git = fx.git.clone();
    let setup = tokio::spawn(async move { git.run_setup("p", id).await });
    let start = Instant::now();
    while !fx.git.folder_in_use(&wt) && start.elapsed() < Duration::from_secs(1) {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(fx.git.folder_in_use(&wt));
    let _ = setup.await;
    assert!(!fx.git.folder_in_use(&wt));
}

/// A small project built by the real cargo and rustc, so a change in how they write their files shows here: `tool` (a
/// program) on `lib`, and `extra`.
struct Real {
    _t: tempfile::TempDir,
    root: PathBuf,
}

fn manifest(name: &str, rest: &str) -> String {
    format!("[package]\nname = \"{name}\"\nversion = \"0.1.0\"\nedition = \"2021\"\n{rest}\n")
}

impl Real {
    fn new(lib: &str) -> Real {
        let t = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(t.path()).unwrap().join("proj");
        let r = Real { _t: t, root };
        r.put("Cargo.toml", &manifest("tool", "[dependencies]\nlib = { path = \"lib\" }\n[workspace]\nmembers = [\"lib\", \"extra\"]"));
        r.put("src/main.rs", "fn main() { println!(\"{}\", lib::one()) }");
        r.put("lib/Cargo.toml", &manifest("lib", lib));
        r.put("lib/src/lib.rs", "pub fn one() -> u32 { 1 }\n#[test]\nfn is_one() { assert_eq!(one(), 1) }\n");
        r.put("extra/Cargo.toml", &manifest("extra", "[features]\nstd = []"));
        r.put("extra/src/lib.rs", "pub fn two() -> u32 { 2 }\n");
        r
    }
    fn put(&self, rel: &str, text: &str) {
        fs::create_dir_all(self.root.join(rel).parent().unwrap()).unwrap();
        fs::write(self.root.join(rel), text).unwrap();
    }
    fn cargo(&self, args: &[&str]) -> String {
        let o = Command::new(std::env::var("CARGO").unwrap_or("cargo".into()))
            .args(args)
            .args(["--offline"])
            .current_dir(&self.root)
            .env("RUSTC_WRAPPER", "")
            .env("CARGO_INCREMENTAL", "1")
            .env_remove("CARGO_TARGET_DIR")
            .output()
            .unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stderr).into_owned()
    }
    /// As if what was compiled since `since` had been compiled two hours later than it was.
    fn settle(&self, since: SystemTime) {
        for f in tree(&self.root).into_iter().filter(|p| p.ends_with("invoked.timestamp")).map(|p| self.root.join(p)) {
            let at = fs::metadata(&f).unwrap().modified().unwrap();
            if at > since {
                touch(&f, at + Duration::from_secs(7200));
            }
        }
    }
    /// The sets that would go in 3 days, when every set is old: only what is replaced decides.
    fn goes(&self) -> Vec<String> {
        let later = SystemTime::now() + Duration::from_secs(3 * DAY);
        plan(&self.root.join("target/debug"), later, &mut Links::new()).into_iter().filter(|v| v.replaced_by.is_some()).map(|v| v.set).collect()
    }
    fn sets(&self) -> Vec<String> {
        left(&self.root, "target/debug")
    }
}

const EXTRA: &str = "[dependencies]\nextra = { path = \"../extra\" }";

#[test]
fn real_cargo_builds() {
    let r = Real::new("");
    let build = || (r.cargo(&["build"]), r.cargo(&["test", "--workspace", "--no-run"]));
    build();
    let first = r.sets();
    let since = SystemTime::now();
    r.put("lib/Cargo.toml", &manifest("lib", EXTRA));
    build();
    let count = |k: &str| r.sets().iter().filter(|n| n.starts_with(k)).count();
    assert_eq!((count("lib-"), count("tool-")), (4, 4), "{:?}", r.sets());
    assert_eq!(r.goes(), [] as [String; 0], "a build right after the change doesn't count yet");
    r.settle(since);
    // The library's, its test's, the program's and its test's.
    let want: Vec<String> = first.into_iter().filter(|n| !n.starts_with("extra-")).collect();
    assert_eq!((r.goes(), want.len()), (want, 4));
    let dir = Path::new("target/debug");
    assert!(plan(&r.root.join(dir), SystemTime::now(), &mut Links::new()).iter().all(|v| v.replaced_by.is_none()), "not old yet");
    assert_eq!(clean(&r.root, dir, SystemTime::now() + Duration::from_secs(3 * DAY), &mut Links::new(), &|| true).len(), 4);
    assert!(!r.cargo(&["build"]).contains("Compiling"), "today's build is untouched");
}

/// Two choices of features the record doesn't tell apart: both stay, although only one was built since a change.
#[test]
fn real_cargo_choices_of_features_stay() {
    let r = Real::new("[dependencies]\nextra = { path = \"../extra\", optional = true }\n[features]\nx = [\"dep:extra\"]");
    r.cargo(&["build"]);
    r.cargo(&["build", "-p", "lib", "--features", "extra/std"]);
    let since = SystemTime::now();
    let was = fs::read_to_string(r.root.join("extra/Cargo.toml")).unwrap();
    r.put("extra/Cargo.toml", &format!("{was}\n# changed\n"));
    r.put("lib/src/lib.rs", "pub fn one() -> u32 { 3 }\n");
    r.cargo(&["build"]);
    r.settle(since);
    assert_eq!(r.goes(), [] as [String; 0]);
}

/// The old Cargo file put back with its old date: cargo compiles nothing, and the old build is the current one.
#[test]
fn real_cargo_file_put_back_stays() {
    let r = Real::new("");
    r.cargo(&["build"]);
    let (file, aside) = (r.root.join("lib/Cargo.toml"), r.root.join("aside"));
    fs::rename(&file, &aside).unwrap();
    let since = SystemTime::now();
    r.put("lib/Cargo.toml", &manifest("lib", EXTRA));
    r.cargo(&["build"]);
    r.settle(since);
    assert_eq!(r.goes().len(), 2, "replaced while the change is there");
    // The clock can't be moved for a file put in place, so the builds are moved back: 5 hours ago, the first a week.
    let ago = SystemTime::now() - Duration::from_secs(5 * 3600);
    for f in tree(&r.root).into_iter().filter(|p| p.ends_with("invoked.timestamp")).map(|p| r.root.join(p)) {
        let first = fs::metadata(&f).unwrap().modified().unwrap() < since;
        touch(&f, if first { ago - Duration::from_secs(7 * DAY) } else { ago });
    }
    // Every Cargo file with an old date: only when this one was put there gives it away.
    let lock = r.root.join("Cargo.lock");
    fs::rename(&aside, &file).unwrap();
    for f in ["Cargo.toml", "lib/Cargo.toml", "extra/Cargo.toml"].map(|f| r.root.join(f)).into_iter().chain([lock]) {
        touch(&f, ago - Duration::from_secs(DAY));
    }
    assert_eq!(r.goes(), [] as [String; 0]);
    assert!(!r.cargo(&["build"]).contains("Compiling"), "the old build is current again");
}

/// A package outside the project: its Cargo file isn't watched, so a change there proves nothing.
#[test]
fn real_cargo_package_outside_stays() {
    let r = Real::new("[dependencies]\nshared = { path = \"../../shared\" }");
    r.put("../shared/src/lib.rs", "");
    r.put("../shared/Cargo.toml", &manifest("shared", ""));
    r.cargo(&["build"]);
    let since = SystemTime::now();
    r.put("../shared/Cargo.toml", &manifest("shared", "[dependencies]\nextra = { path = \"../proj/extra\" }"));
    r.cargo(&["build"]);
    r.settle(since);
    assert_eq!(r.goes(), [] as [String; 0]);
}

/// Not a check: prints what the clean-up knows of a real folder's sets (`CKANBAN_RECORDS_DIR`) and removes nothing.
/// `CKANBAN_RECORDS_DAYS=3` looks as if it were 3 days later.
#[test]
#[ignore]
fn list_build_records() {
    let root = PathBuf::from(std::env::var("CKANBAN_RECORDS_DIR").expect("CKANBAN_RECORDS_DIR=<folder>"));
    let days: u64 = std::env::var("CKANBAN_RECORDS_DAYS").ok().and_then(|d| d.parse().ok()).unwrap_or(0);
    let now = SystemTime::now() + Duration::from_secs(days * DAY);
    for rel in profiles(&root) {
        let dir = root.join(&rel);
        let start = Instant::now();
        let vs = plan(&dir, now, &mut Links::new());
        println!("\n{} ({} sets, looked at in {:?})", dir.display(), vs.len(), start.elapsed());
        let mut goes = 0;
        for v in &vs {
            let bytes = crate::git::trim::tree_size(&dir.join("incremental").join(&v.set));
            goes += if v.replaced_by.is_some() { bytes } else { 0 };
            println!("{:6}  {:>8}  {:45} {:32} {}", if v.replaced_by.is_some() { "REMOVE" } else { "keep" }, size_words(bytes), v.set, v.build, v.why);
        }
        println!("to remove: {} sets, {}", vs.iter().filter(|v| v.replaced_by.is_some()).count(), size_words(goes));
    }
}
