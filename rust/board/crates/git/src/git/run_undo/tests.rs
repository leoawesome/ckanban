use super::*;
use std::time::Duration;
use crate::git::folder_copy::now_iso;

fn project(t: &Path) -> PathBuf {
    let p = t.join("proj");
    fs::create_dir_all(p.join("src")).unwrap();
    fs::create_dir_all(p.join("node_modules/pkg")).unwrap();
    fs::write(p.join("a.txt"), "a\n").unwrap();
    fs::write(p.join("b.txt"), "b\n").unwrap();
    fs::write(p.join("c.txt"), "c\n").unwrap();
    fs::write(p.join("src/gone.txt"), "bye\n").unwrap();
    fs::write(p.join("node_modules/pkg/i.js"), "x\n").unwrap();
    p
}

fn rec(id: &str, made_ms: f64) -> Record {
    Record { v: 1, id: id.into(), board: "p".into(), ticket: "t1".into(), run: 1.0, project: String::new(), made_at: now_iso(), made_ms, ..Default::default() }
}

fn read(p: &Path) -> String {
    fs::read_to_string(p).unwrap_or_else(|_| "<missing>".into())
}

/// Every file under the folder with its bytes (packages skipped as the board does).
fn tree(p: &Path) -> BTreeMap<String, Vec<u8>> {
    walk(p).0.into_keys().map(|k| (k.clone(), fs::read(p.join(&k)).unwrap())).collect()
}

fn snap(p: &Path, dir: &Path) {
    let mut r = rec("s1", 1.0);
    r.project = p.to_string_lossy().into_owned();
    take(p, dir, r, Instant::now() + Duration::from_secs(30)).unwrap();
}

/// The run: edits 3 files, adds 1 in a new folder, deletes 1.
fn run(p: &Path) {
    std::thread::sleep(Duration::from_millis(5));
    fs::write(p.join("a.txt"), "A changed\n").unwrap();
    fs::write(p.join("b.txt"), "B changed\n").unwrap();
    fs::write(p.join("c.txt"), "C changed\n").unwrap();
    fs::create_dir_all(p.join("img")).unwrap();
    fs::write(p.join("img/new.png"), "png").unwrap();
    fs::remove_file(p.join("src/gone.txt")).unwrap();
    fs::write(p.join("node_modules/pkg/i.js"), "y\n").unwrap();
}

#[test]
#[cfg(target_os = "macos")]
fn undo_puts_the_folder_back_byte_for_byte_and_redo_brings_the_run_back() {
    let t = tempfile::tempdir().unwrap();
    let p = project(t.path());
    let dir = snapshots_dir(&p, "p").join("s1");
    let start = tree(&p);
    snap(&p, &dir);
    assert!(is_snapshot(&dir) && !dir.join("before/node_modules").exists());
    run(&p);
    let after = tree(&p);
    let r = finish(&p, &dir, false).unwrap();
    let list: Vec<(&str, &str)> = r.changes.iter().map(|c| (c.path.as_str(), c.change.as_str())).collect();
    assert_eq!(list, [("a.txt", "changed"), ("b.txt", "changed"), ("c.txt", "changed"), ("img/new.png", "added"), ("src/gone.txt", "deleted")]);
    assert!(r.before.is_empty() && r.state == "ready");

    let out = undo(&p, &dir).unwrap();
    assert!(out.kept.is_empty());
    assert_eq!(out.done.len(), 5);
    assert_eq!(tree(&p), start);
    // The folder the run added went with its file; packages were never touched.
    assert!(!p.join("img").exists());
    assert_eq!(read(&p.join("node_modules/pkg/i.js")), "y\n");
    assert!(undo(&p, &dir).is_err());

    let out = redo(&p, &dir).unwrap();
    assert!(out.kept.is_empty());
    assert_eq!(tree(&p), after);
    assert!(redo(&p, &dir).is_err() && undo(&p, &dir).is_err());
}

#[test]
#[cfg(target_os = "macos")]
fn a_file_edited_after_the_run_is_kept_and_named() {
    let t = tempfile::tempdir().unwrap();
    let p = project(t.path());
    let dir = snapshots_dir(&p, "p").join("s1");
    snap(&p, &dir);
    run(&p);
    finish(&p, &dir, true).unwrap();
    std::thread::sleep(Duration::from_millis(5));
    fs::write(p.join("b.txt"), "my own edit\n").unwrap();
    // A touch that keeps the content still counts as the run's version.
    let a = fs::read(p.join("a.txt")).unwrap();
    std::thread::sleep(Duration::from_millis(5));
    fs::write(p.join("a.txt"), &a).unwrap();
    let out = undo(&p, &dir).unwrap();
    assert_eq!(out.kept, [Kept { path: "b.txt".into(), why: CHANGED_SINCE.into() }]);
    assert_eq!(read(&p.join("b.txt")), "my own edit\n");
    assert_eq!((read(&p.join("a.txt")), read(&p.join("c.txt"))), ("a\n".into(), "c\n".into()));
    assert!(load(&dir).unwrap().overlapped);
    // Redo: a file edited after the undo stays too.
    fs::write(p.join("c.txt"), "edited after undo\n").unwrap();
    let out = redo(&p, &dir).unwrap();
    assert_eq!(out.kept, [Kept { path: "c.txt".into(), why: CHANGED_SINCE_UNDO.into() }]);
    assert_eq!(read(&p.join("a.txt")), "A changed\n");
    assert_eq!(read(&p.join("c.txt")), "edited after undo\n");
    assert_eq!(read(&p.join("b.txt")), "my own edit\n");
}

#[test]
#[cfg(target_os = "macos")]
fn a_run_that_changed_nothing_has_no_changes() {
    let t = tempfile::tempdir().unwrap();
    let p = project(t.path());
    let dir = snapshots_dir(&p, "p").join("s1");
    snap(&p, &dir);
    let a = fs::read(p.join("a.txt")).unwrap();
    std::thread::sleep(Duration::from_millis(5));
    fs::write(p.join("a.txt"), a).unwrap();
    assert!(finish(&p, &dir, false).unwrap().changes.is_empty());
}

#[test]
fn a_snapshot_past_its_deadline_leaves_nothing() {
    let t = tempfile::tempdir().unwrap();
    let p = project(t.path());
    let dir = snapshots_dir(&p, "p").join("s1");
    let mut r = rec("s1", 1.0);
    r.project = p.to_string_lossy().into_owned();
    assert!(take(&p, &dir, r, Instant::now() - Duration::from_secs(1)).is_err());
    assert!(!dir.exists());
}

#[test]
fn pruning_keeps_the_newest_ten_and_nothing_older_than_14_days() {
    let t = tempfile::tempdir().unwrap();
    let root = t.path().join("snaps");
    let now = 100.0 * 24.0 * 3600.0 * 1000.0;
    for i in 0..12 {
        let d = root.join(format!("s{i:02}"));
        fs::create_dir_all(&d).unwrap();
        save(&d, &rec(&format!("s{i:02}"), now - (12 - i) as f64 * 1000.0)).unwrap();
    }
    // Not the board's: never removed.
    fs::create_dir_all(root.join("other")).unwrap();
    let old = root.join("s99-old");
    fs::create_dir_all(&old).unwrap();
    save(&old, &rec("s99-old", now - MAX_AGE_MS - 1.0)).unwrap();
    let busy: HashSet<String> = ["s00".to_string()].into();
    let mut gone: Vec<String> = to_prune(&root, now, &busy).iter().map(|p| p.file_name().unwrap().to_string_lossy().into_owned()).collect();
    gone.sort();
    assert_eq!(gone, ["s01", "s99-old"]);
}

#[test]
fn ids_are_plain_folder_names() {
    assert!(valid_id("t_20261208_3c9j-r3-1765000000000"));
    assert!(!valid_id("../x") && !valid_id("a/b") && !valid_id("") && !valid_id("-x"));
}

#[test]
#[cfg(target_os = "macos")]
fn a_folder_turned_into_a_link_is_never_written_through() {
    let t = tempfile::tempdir().unwrap();
    let p = project(t.path());
    let outside = t.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    let dir = snapshots_dir(&p, "p").join("s1");
    snap(&p, &dir);
    fs::write(p.join("src/gone.txt"), "changed\n").unwrap();
    finish(&p, &dir, false).unwrap();
    fs::remove_dir_all(p.join("src")).unwrap();
    std::os::unix::fs::symlink(&outside, p.join("src")).unwrap();
    let out = undo(&p, &dir).unwrap();
    assert_eq!(out.kept, [Kept { path: "src/gone.txt".into(), why: LINKED.into() }]);
    assert!(fs::read_dir(&outside).unwrap().next().is_none());
}

#[test]
#[cfg(target_os = "macos")]
fn a_case_only_rename_is_put_back() {
    let t = tempfile::tempdir().unwrap();
    let p = project(t.path());
    fs::write(p.join("Foo.txt"), "orig\n").unwrap();
    let dir = snapshots_dir(&p, "p").join("s1");
    let start = tree(&p);
    snap(&p, &dir);
    std::thread::sleep(Duration::from_millis(5));
    fs::rename(p.join("Foo.txt"), p.join("foo.txt")).unwrap();
    let r = finish(&p, &dir, false).unwrap();
    eprintln!("changes {:?}", r.changes.iter().map(|c| (&c.path, &c.change)).collect::<Vec<_>>());
    let out = undo(&p, &dir).unwrap();
    eprintln!("undo {:?}", out);
    eprintln!("exists Foo={} entries={:?}", p.join("Foo.txt").exists(), fs::read_dir(&p).unwrap().map(|e| e.unwrap().file_name()).collect::<Vec<_>>());
    assert_eq!(tree(&p), start, "undo lost the renamed file");
}

#[test]
#[cfg(target_os = "macos")]
fn a_folder_the_run_turned_into_a_file_comes_back() {
    let t = tempfile::tempdir().unwrap();
    let p = project(t.path());
    let dir = snapshots_dir(&p, "p").join("s1");
    let start = tree(&p);
    snap(&p, &dir);
    std::thread::sleep(Duration::from_millis(5));
    // src/gone.txt folder -> file "src"
    fs::remove_dir_all(p.join("src")).unwrap();
    fs::write(p.join("src"), "now a file").unwrap();
    finish(&p, &dir, false).unwrap();
    let out = undo(&p, &dir).unwrap();
    eprintln!("undo {:?}", out);
    assert_eq!(tree(&p), start, "src/gone.txt not restored");
}

#[test]
#[cfg(target_os = "macos")]
fn a_cut_off_undo_finishes_on_retry_and_redo_still_works() {
    let t = tempfile::tempdir().unwrap();
    let p = project(t.path());
    let dir = snapshots_dir(&p, "p").join("s1");
    snap(&p, &dir);
    run(&p);
    let after = tree(&p);
    finish(&p, &dir, false).unwrap();
    undo(&p, &dir).unwrap();
    // The daemon was cut off after the files went back, before the record said so: it still says "undoing".
    let mut cut = load(&dir).unwrap();
    cut.state = "undoing".into();
    for c in cut.changes.iter_mut() {
        c.restored = false;
        c.undone = None;
    }
    save(&dir, &cut).unwrap();
    let o2 = undo(&p, &dir).unwrap();
    assert!(o2.kept.is_empty(), "{o2:?}");
    eprintln!("second undo {:?}", o2);
    let o3 = redo(&p, &dir).unwrap();
    eprintln!("redo {:?}", o3);
    assert_eq!(tree(&p), after, "redo can't bring the run back after a cut-off undo");
}

#[test]
#[cfg(target_os = "macos")]
fn a_case_only_rename_comes_back_on_redo_too() {
    let t = tempfile::tempdir().unwrap();
    let p = project(t.path());
    fs::write(p.join("Foo.txt"), "orig\n").unwrap();
    let dir = snapshots_dir(&p, "p").join("s1");
    snap(&p, &dir);
    std::thread::sleep(Duration::from_millis(5));
    fs::rename(p.join("Foo.txt"), p.join("foo.txt")).unwrap();
    let after = tree(&p);
    finish(&p, &dir, false).unwrap();
    undo(&p, &dir).unwrap();
    let out = redo(&p, &dir).unwrap();
    assert!(out.kept.is_empty(), "{out:?}");
    assert_eq!(tree(&p), after);
}

// ---- a task's work copied into the folder (`finish_files`) ----

/// A project with a copy of it whose task changed a.txt, added new.txt and deleted b.txt; the snapshot, then the copy
/// back. `between`: what happens in the folder right after the files went in.
#[cfg(target_os = "macos")]
fn handed_in(t: &Path, between: impl Fn(&Path)) -> (PathBuf, PathBuf, Result<Record, String>) {
    use crate::git::folder_copy::{copy_back_into, make_folder_copy};
    let p = project(t);
    let copy = t.join("copies/w");
    make_folder_copy(&p, &copy, "w").unwrap();
    std::thread::sleep(Duration::from_millis(5));
    fs::write(copy.join("a.txt"), "task\n").unwrap();
    fs::write(copy.join("new.txt"), "task new\n").unwrap();
    fs::remove_file(copy.join("b.txt")).unwrap();
    let dir = snapshots_dir(&p, "p").join("s1");
    snap(&p, &dir);
    let mut handed = Vec::new();
    copy_back_into(&copy, &p, &mut handed).unwrap();
    between(&p);
    let r = finish_files(&p, &dir, &copy, &handed, false);
    (p, dir, r)
}

#[test]
#[cfg(target_os = "macos")]
fn a_hand_in_keeps_only_its_own_files() {
    let t = tempfile::tempdir().unwrap();
    // The user saves another file while the work goes in.
    let (p, dir, r) = handed_in(t.path(), |p| fs::write(p.join("c.txt"), "the user's\n").unwrap());
    let list: Vec<(String, String)> = r.unwrap().changes.into_iter().map(|c| (c.path, c.change)).collect();
    let want = [("a.txt", "changed"), ("b.txt", "deleted"), ("new.txt", "added")];
    assert_eq!(list, want.map(|(a, b)| (a.to_string(), b.to_string())));
    assert!(undo(&p, &dir).unwrap().kept.is_empty());
    assert_eq!((read(&p.join("a.txt")), read(&p.join("b.txt")), read(&p.join("new.txt"))), ("a\n".into(), "b\n".into(), "<missing>".into()));
    assert_eq!(read(&p.join("c.txt")), "the user's\n");
    assert!(redo(&p, &dir).unwrap().kept.is_empty());
    assert_eq!((read(&p.join("a.txt")), read(&p.join("b.txt")), read(&p.join("new.txt"))), ("task\n".into(), "<missing>".into(), "task new\n".into()));
}

#[test]
#[cfg(target_os = "macos")]
fn a_file_saved_right_after_the_hand_in_is_never_undone() {
    let t = tempfile::tempdir().unwrap();
    let (p, dir, r) = handed_in(t.path(), |p| {
        fs::write(p.join("a.txt"), "the user's\n").unwrap();
        fs::write(p.join("b.txt"), "the user's new b\n").unwrap();
        fs::remove_file(p.join("new.txt")).unwrap();
    });
    r.unwrap();
    let out = undo(&p, &dir).unwrap();
    assert_eq!(out.done, Vec::<String>::new());
    assert_eq!(out.kept.len(), 3);
    assert_eq!((read(&p.join("a.txt")), read(&p.join("b.txt")), read(&p.join("new.txt"))), ("the user's\n".into(), "the user's new b\n".into(), "<missing>".into()));
}

#[test]
#[cfg(target_os = "macos")]
fn a_hand_in_whose_copy_misses_a_file_has_no_undo() {
    let t = tempfile::tempdir().unwrap();
    let p = project(t.path());
    let dir = snapshots_dir(&p, "p").join("s1");
    snap(&p, &dir);
    let was = stat(&p.join("a.txt"));
    // The file differs from what the snapshot holds: putting that back would bring something else.
    let other = was.map(|s| St(s.0 + 1, s.1, s.2, s.3));
    let handed = [crate::git::ops::Handed { rel: "a.txt".into(), before: other, there: true }];
    assert!(finish_files(&p, &dir, &p, &handed, false).unwrap_err().contains("changed while"));
}

#[test]
#[cfg(target_os = "macos")]
fn a_case_only_rename_by_a_task_goes_back() {
    use crate::git::folder_copy::{copy_back_into, make_folder_copy};
    let t = tempfile::tempdir().unwrap();
    let p = project(t.path());
    if !p.join("A.TXT").exists() {
        return; // a disk that tells the names apart
    }
    let copy = t.path().join("copies/w");
    make_folder_copy(&p, &copy, "w").unwrap();
    fs::rename(copy.join("a.txt"), copy.join("A.txt")).unwrap();
    let start = tree(&p);
    let dir = snapshots_dir(&p, "p").join("s1");
    snap(&p, &dir);
    let mut handed = Vec::new();
    copy_back_into(&copy, &p, &mut handed).unwrap();
    let after = tree(&p);
    assert!(after.contains_key("A.txt") && !after.contains_key("a.txt"));
    finish_files(&p, &dir, &copy, &handed, false).unwrap();
    assert_eq!(undo(&p, &dir).unwrap().kept, vec![]);
    assert_eq!(tree(&p), start);
    assert_eq!(redo(&p, &dir).unwrap().kept, vec![]);
    assert_eq!(tree(&p), after);
}

#[test]
#[cfg(target_os = "macos")]
fn a_file_the_run_turned_into_a_folder_comes_back() {
    let t = tempfile::tempdir().unwrap();
    let p = project(t.path());
    let dir = snapshots_dir(&p, "p").join("s1");
    let start = tree(&p);
    snap(&p, &dir);
    fs::remove_file(p.join("a.txt")).unwrap();
    fs::create_dir_all(p.join("a.txt/deep")).unwrap();
    fs::write(p.join("a.txt/deep/one.txt"), "one\n").unwrap();
    finish(&p, &dir, false).unwrap();
    let out = undo(&p, &dir).unwrap();
    assert_eq!(out.kept, []);
    assert_eq!(tree(&p), start);
}

#[test]
#[cfg(target_os = "macos")]
fn a_task_cut_off_while_its_files_went_in_is_found_again() {
    let t = tempfile::tempdir().unwrap();
    let p = project(t.path());
    let root = snapshots_dir(&p, "p");
    assert!(!cut_off(&root, "t9"));
    let mut r = rec("s1", 1.0);
    r.project = p.to_string_lossy().into_owned();
    r.task = "t9".into();
    take(&p, &root.join("s1"), r, Instant::now() + Duration::from_secs(30)).unwrap();
    assert!(cut_off(&root, "t9") && !cut_off(&root, "t8") && !cut_off(&root, ""));
    finish_files(&p, &root.join("s1"), &p, &[], false).unwrap();
    assert!(!cut_off(&root, "t9"));
}
