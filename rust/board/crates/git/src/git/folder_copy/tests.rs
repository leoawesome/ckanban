use super::*;
use crate::git::ops::BoardOps;
use crate::git::ops::mem::MemBoard;
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;

/// A plain project folder (no git) with a few files and packages, a board, a main ticket `m` running in place.
fn plain(t: &Path) -> (PathBuf, Arc<MemBoard>, Arc<Git>) {
    let project = t.join("proj");
    fs::create_dir_all(project.join("src/deep")).unwrap();
    fs::create_dir_all(project.join("node_modules/pkg")).unwrap();
    fs::write(project.join("a.txt"), "a\n").unwrap();
    fs::write(project.join("b.txt"), "b\n").unwrap();
    fs::write(project.join("src/deep/gone.txt"), "bye\n").unwrap();
    fs::write(project.join("node_modules/pkg/i.js"), "x\n").unwrap();
    let b = Arc::new(MemBoard::default());
    b.add_profile(json!({ "slug": "p", "path": project }));
    b.add("p", json!({ "id": "m", "title": "Feature", "main": true, "status": "in_progress" }));
    let data = t.join("data");
    fs::create_dir_all(&data).unwrap();
    let g = Git::new(&data, b.clone());
    (project, b, g)
}

fn task(b: &MemBoard, id: &str) {
    b.add("p", json!({ "id": id, "title": format!("Task {id}"), "tool": true, "parentId": "m", "status": "in_progress" }));
}

fn read(p: &Path) -> String {
    fs::read_to_string(p).unwrap_or_else(|_| "<missing>".into())
}

#[tokio::test]
async fn a_plain_task_gets_a_copy_of_the_folder() {
    let t = tempfile::tempdir().unwrap();
    let (project, b, g) = plain(t.path());
    // The main ticket keeps working in the project folder.
    let m = g.ensure_session("p", "m").await.unwrap();
    assert!(m.in_place && m.dir == project);
    task(&b, "w");
    let s = g.ensure_session("p", "w").await.unwrap();
    let w = b.get("p", "w");
    assert!(!s.in_place && !s.is_git);
    assert_eq!(s.dir, repo::worktree_dir(&project, "p", "w"));
    assert_eq!((w["folderClone"].clone(), w["clonedFrom"].clone(), w["setupPending"].clone()), (json!(true), json!("m"), json!(false)));
    assert_eq!(w["worktree"], json!(s.dir.to_string_lossy()));
    // Files and packages came with the copy; the snapshot skips packages.
    assert_eq!(read(&s.dir.join("a.txt")), "a\n");
    assert!(s.dir.join("node_modules/pkg/i.js").exists());
    let snap = load_snapshot(&s.dir).unwrap();
    assert!(snap.files.contains_key("a.txt") && snap.files.contains_key("src/deep/gone.txt"));
    assert!(!snap.files.keys().any(|k| k.starts_with("node_modules") || k.starts_with(".ckanban")));
    // A clone keeps size and modification time, so the project side starts equal to the copy's.
    assert_eq!(snap.files["a.txt"].c, stat(&project.join("a.txt")));
    assert!(is_copy_of(&project, &s.dir) && !is_copy_of(&project, &project));
    assert!(pending(&s.dir).unwrap().is_empty());
    // The same session again: the same copy.
    assert_eq!(g.ensure_session("p", "w").await.unwrap().dir, s.dir);
    // A ticket outside a feature still runs in the folder.
    b.add("p", json!({ "id": "x", "title": "Lone" }));
    assert!(g.ensure_session("p", "x").await.unwrap().in_place);
}

#[test]
fn skipped_folders_cover_what_the_board_frees_in_a_copy() {
    for rel in crate::git::build_free::FIXED {
        let parts: Vec<&str> = rel.split('/').collect();
        let covered = (1..=parts.len()).any(|n| skipped_dir(&parts[..n].join("/"), parts[n - 1]));
        assert!(covered, "{rel} would be copied back after the board freed it");
    }
    // A source folder called target deeper down is not build output.
    assert!(!skipped_dir("src/target", "target") && skipped_dir("target", "target") && skipped_dir("a/node_modules", "node_modules"));
}

#[tokio::test]
async fn copy_back_applies_added_changed_and_deleted_files() {
    let t = tempfile::tempdir().unwrap();
    let (project, b, g) = plain(t.path());
    task(&b, "w");
    let c = g.ensure_session("p", "w").await.unwrap().dir;
    fs::write(c.join("a.txt"), "a2\n").unwrap();
    fs::create_dir_all(c.join("new/dir")).unwrap();
    fs::write(c.join("new/dir/run.sh"), "#!/bin/sh\n").unwrap();
    fs::set_permissions(c.join("new/dir/run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
    fs::remove_dir_all(c.join("src/deep")).unwrap();
    fs::write(c.join("node_modules/pkg/i.js"), "changed\n").unwrap();
    // The user adds a file of their own meanwhile: untouched.
    fs::write(project.join("mine.txt"), "mine\n").unwrap();
    assert_eq!(pending(&c).unwrap(), ["a.txt", "new/dir/run.sh", "src/deep/gone.txt"]);
    let msg = g.merge_into_main("p", "w").await.unwrap();
    assert_eq!(msg, "Copied 3 files back into the project folder (added `new/dir/run.sh`; changed `a.txt`; deleted `src/deep/gone.txt`).");
    assert_eq!(read(&project.join("a.txt")), "a2\n");
    assert_eq!(fs::metadata(project.join("new/dir/run.sh")).unwrap().permissions().mode() & 0o777, 0o755);
    assert!(!project.join("src/deep/gone.txt").exists() && !project.join("src/deep").exists() && project.join("src").exists());
    assert_eq!(read(&project.join("node_modules/pkg/i.js")), "x\n");
    assert_eq!(read(&project.join("mine.txt")), "mine\n");
    // No temporary files left in the project folder.
    assert!(!fs::read_dir(&project).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with(".ckanban")));
    assert!(b.comment_texts("m").iter().any(|c| c.starts_with("Copied 3 files of w")));
    assert!(pending(&c).unwrap().is_empty());
    assert_eq!(g.merge_into_main("p", "w").await.unwrap(), "Nothing new to copy back: the project folder already has your work.");
    // More work later goes back too.
    fs::write(c.join("b.txt"), "b2\n").unwrap();
    assert!(g.merge_into_main("p", "w").await.unwrap().starts_with("Copied 1 file back"));
    assert_eq!(read(&project.join("b.txt")), "b2\n");
}

#[tokio::test]
async fn a_clash_keeps_both_versions_until_the_task_merges_by_hand() {
    let t = tempfile::tempdir().unwrap();
    let (project, b, g) = plain(t.path());
    task(&b, "w");
    let c = g.ensure_session("p", "w").await.unwrap().dir;
    fs::write(c.join("a.txt"), "task\n").unwrap();
    fs::write(c.join("b.txt"), "task b\n").unwrap();
    fs::write(project.join("a.txt"), "user\n").unwrap();
    let e = g.merge_into_main("p", "w").await.unwrap_err();
    assert!(e.starts_with("Nothing was copied back yet: these files also changed in the project folder since your copy was made: `a.txt`."), "{e}");
    assert!(e.ends_with("(try 1 of 3)"), "{e}");
    // Nothing copied, the user's file kept; their version is next to the task's.
    assert_eq!((read(&project.join("a.txt")), read(&project.join("b.txt"))), ("user\n".into(), "b\n".into()));
    assert_eq!(read(&c.join("a.txt.from-project-folder")), "user\n");
    assert_eq!(read(&c.join("a.txt")), "task\n");
    // The helper file must go first, then the file must be merged.
    let e = g.merge_into_main("p", "w").await.unwrap_err();
    assert!(e.contains("still in your copy: `a.txt.from-project-folder`"), "{e}");
    fs::remove_file(c.join("a.txt.from-project-folder")).unwrap();
    b.patch("p", "w", crate::git::ops::patch1("mergeFails", json!(0))).unwrap();
    let e = g.merge_into_main("p", "w").await.unwrap_err();
    assert!(e.contains("still are your version from before the clash") && e.contains("`a.txt`"), "{e}");
    assert_eq!(read(&project.join("a.txt")), "user\n");
    // A helper file is never copied back, and a pending one keeps the copy.
    fs::write(c.join("a.txt"), "user\ntask\n").unwrap();
    assert_eq!(g.merge_into_main("p", "w").await.unwrap(), "Copied 2 files back into the project folder (changed `a.txt`, `b.txt`).");
    assert_eq!((read(&project.join("a.txt")), read(&project.join("b.txt"))), ("user\ntask\n".into(), "task b\n".into()));
    assert!(!project.join("a.txt.from-project-folder").exists());
    assert_eq!(b.get("p", "w")["mergeFails"], 0);
}

#[tokio::test]
async fn clashes_over_deleted_files_never_lose_the_users_file() {
    let t = tempfile::tempdir().unwrap();
    let (project, b, g) = plain(t.path());
    task(&b, "w");
    let c = g.ensure_session("p", "w").await.unwrap().dir;
    // The task deletes a file the user changed; the task changes a file the user deleted; both add the same name.
    fs::remove_file(c.join("a.txt")).unwrap();
    fs::write(project.join("a.txt"), "user a\n").unwrap();
    fs::write(c.join("b.txt"), "task b\n").unwrap();
    fs::remove_file(project.join("b.txt")).unwrap();
    fs::write(c.join("same.txt"), "task\n").unwrap();
    fs::write(project.join("same.txt"), "user\n").unwrap();
    // And one file both changed the same way: no clash.
    fs::write(c.join("src/deep/gone.txt"), "same\n").unwrap();
    fs::write(project.join("src/deep/gone.txt"), "same\n").unwrap();
    let e = g.merge_into_main("p", "w").await.unwrap_err();
    assert!(e.contains("`a.txt`, `b.txt`, `same.txt`"), "{e}");
    assert_eq!(read(&project.join("a.txt")), "user a\n");
    assert_eq!(read(&project.join("same.txt")), "user\n");
    assert!(!project.join("b.txt").exists());
    assert_eq!(read(&c.join("a.txt.from-project-folder")), "user a\n");
    assert!(!c.join("b.txt.from-project-folder").exists());
}

#[tokio::test]
async fn an_edit_keeping_size_and_time_still_counts_as_a_change() {
    let t = tempfile::tempdir().unwrap();
    let (project, b, g) = plain(t.path());
    task(&b, "w");
    let c = g.ensure_session("p", "w").await.unwrap().dir;
    fs::write(c.join("a.txt"), "task\n").unwrap();
    let before = fs::metadata(project.join("a.txt")).unwrap().modified().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    fs::write(project.join("a.txt"), "b\n").unwrap();
    fs::File::options().write(true).open(project.join("a.txt")).unwrap().set_modified(before).unwrap();
    assert!(g.merge_into_main("p", "w").await.unwrap_err().contains("`a.txt`"));
    assert_eq!(read(&project.join("a.txt")), "b\n");
}

#[tokio::test]
async fn a_copy_with_work_not_copied_back_is_never_deleted() {
    let t = tempfile::tempdir().unwrap();
    let (project, b, g) = plain(t.path());
    task(&b, "w");
    let c = g.ensure_session("p", "w").await.unwrap().dir;
    fs::write(c.join("a.txt"), "work\n").unwrap();
    assert!(!g.remove_copied_folder_copy("p", "w", true).await);
    // Done with work not copied back: kept, with a note on the ticket.
    b.patch("p", "w", crate::git::ops::patch1("status", json!("done"))).unwrap();
    g.cleanup_worktree_with("p", "w", true).await.unwrap();
    assert!(c.join("a.txt").exists());
    assert!(b.comment_texts("w").iter().any(|t| t.starts_with("Copy of the folder kept at") && t.contains("not copied back") && t.contains("`a.txt`")), "{:?}", b.comment_texts("w"));
    // The sweep keeps it too.
    g.sweep_leftovers(true, false, None).await;
    assert!(c.join("a.txt").exists());
    // Never anything but the board's copy: the project folder isn't removed even if asked.
    let profile = b.profile("p").unwrap();
    assert!(!g.remove_folder_copy(&profile, &project, None::<std::future::Ready<()>>).await.removed);
    assert!(project.join("a.txt").exists());
    // Copied back: a run ending removes it (not while it runs, not with deletes off).
    b.patch("p", "w", crate::git::ops::patch1("status", json!("in_progress"))).unwrap();
    g.merge_into_main("p", "w").await.unwrap();
    b.running.lock().push("w".into());
    assert!(!g.remove_copied_folder_copy("p", "w", true).await);
    b.running.lock().clear();
    assert!(!g.remove_copied_folder_copy("p", "w", false).await);
    assert!(c.exists());
    assert!(g.remove_copied_folder_copy("p", "w", true).await);
    assert!(!c.exists() && b.get("p", "w")["worktree"].is_null());
    assert_eq!(read(&project.join("a.txt")), "work\n");
    // Its next run gets a fresh copy at the same place, with its own earlier work in it.
    b.patch("p", "w", crate::git::ops::patch1("runCount", json!(1))).unwrap();
    let again = g.ensure_session("p", "w").await.unwrap();
    assert!(!again.in_place && again.dir == c && read(&c.join("a.txt")) == "work\n");
}

#[tokio::test]
async fn feature_done_removes_clean_copies_and_keeps_one_with_work() {
    let t = tempfile::tempdir().unwrap();
    let (_project, b, g) = plain(t.path());
    task(&b, "w1");
    task(&b, "w2");
    let c1 = g.ensure_session("p", "w1").await.unwrap().dir;
    let c2 = g.ensure_session("p", "w2").await.unwrap().dir;
    fs::write(c2.join("new.txt"), "wip\n").unwrap();
    b.patch("p", "m", crate::git::ops::patch1("status", json!("done"))).unwrap();
    g.cleanup_worktree_with("p", "m", true).await.unwrap();
    assert!(!c1.exists() && b.get("p", "w1")["worktree"].is_null());
    assert!(c2.join("new.txt").exists() && b.get("p", "w2")["worktree"].is_string());
    assert!(b.comment_texts("w2").iter().any(|t| t.starts_with("Copy of the folder kept at") && t.contains("`new.txt`")));
}

#[tokio::test]
async fn the_sweep_removes_clean_copies_of_closed_features() {
    let t = tempfile::tempdir().unwrap();
    let (_project, b, g) = plain(t.path());
    task(&b, "t_20261205_aaaa");
    let c = g.ensure_session("p", "t_20261205_aaaa").await.unwrap().dir;
    // Open feature: kept. Deletes off: only reported.
    assert_eq!(g.sweep_leftovers(true, false, None).await.removed, 0);
    b.patch("p", "m", crate::git::ops::patch1("status", json!("done"))).unwrap();
    let r = g.sweep_leftovers(false, false, None).await;
    assert!(c.exists() && r.decisions.len() == 1);
    assert_eq!(g.sweep_leftovers(true, false, None).await.removed, 1);
    assert!(!c.exists() && b.get("p", "t_20261205_aaaa")["worktree"].is_null());
}

#[tokio::test]
async fn when_no_copy_can_be_made_the_task_runs_in_the_folder() {
    let t = tempfile::tempdir().unwrap();
    let (project, b, g) = plain(t.path());
    // Something that isn't a folder where the board's copies would go.
    fs::write(t.path().join(".ckanban-worktrees"), "x").unwrap();
    task(&b, "w");
    let s = g.ensure_session("p", "w").await.unwrap();
    assert!(s.in_place && s.dir == project);
    let w = b.get("p", "w");
    assert!(w.get("folderClone").is_none_or(Value::is_null) && w.get("worktree").is_none_or(Value::is_null));
    assert!(g.merge_into_main("p", "w").await.unwrap().starts_with("Nothing to merge"));
    // A ticket that had a copy before falls back the same way and forgets it.
    b.patch("p", "w", crate::git::ops::patch1("folderClone", json!(true))).unwrap();
    assert!(g.ensure_session("p", "w").await.unwrap().in_place);
    assert!(b.get("p", "w")["folderClone"].is_null());
}

#[test]
fn a_cut_off_copy_back_finishes_on_the_next_call() {
    let t = tempfile::tempdir().unwrap();
    let project = t.path().join("proj");
    fs::create_dir_all(&project).unwrap();
    fs::write(project.join("a.txt"), "a\n").unwrap();
    let copy = t.path().join(".ckanban-worktrees/p/w");
    make_folder_copy(&project, &copy, "w").unwrap();
    fs::write(copy.join("a.txt"), "new\n").unwrap();
    // As if the daemon stopped after writing the file but before saving the snapshot.
    fs::write(project.join("a.txt"), "new\n").unwrap();
    assert_eq!(copy_back_blocking(&copy, &project).unwrap(), CopyBack::Copied { added: vec![], changed: vec![], deleted: vec![], moved: vec![] });
    assert!(pending(&copy).unwrap().is_empty());
    // A copy is never made over an existing folder, and a scratch folder left behind goes.
    assert!(make_folder_copy(&project, &copy, "w").is_err());
    fs::create_dir_all(t.path().join(".ckanban-worktrees/p/.ckclone-plain-w2-1")).unwrap();
    make_folder_copy(&project, &t.path().join(".ckanban-worktrees/p/w2"), "w2").unwrap();
    assert!(!t.path().join(".ckanban-worktrees/p/.ckclone-plain-w2-1").exists());
}

/// A plain project folder and a copy of it, without a board (the copy-back itself).
fn bare(t: &Path) -> (PathBuf, PathBuf) {
    let project = t.join("proj");
    fs::create_dir_all(project.join("src")).unwrap();
    fs::write(project.join("Readme.md"), "hello\n").unwrap();
    fs::write(project.join("notes.txt"), "user v1\n").unwrap();
    fs::write(project.join("src/x.rs"), "x\n").unwrap();
    let copy = t.join(".ckanban-worktrees/p/w");
    make_folder_copy(&project, &copy, "w").unwrap();
    (project, copy)
}

fn names(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = fs::read_dir(dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    v.sort();
    v
}

#[test]
fn a_case_only_rename_renames_the_file_and_never_deletes_it() {
    let t = tempfile::tempdir().unwrap();
    let (project, copy) = bare(t.path());
    fs::rename(copy.join("Readme.md"), copy.join("README.md")).unwrap();
    copy_back_blocking(&copy, &project).unwrap();
    assert_eq!(read(&project.join("README.md")), "hello\n");
    assert!(names(&project).iter().any(|n| n.eq_ignore_ascii_case("readme.md")));
    assert!(pending(&copy).unwrap().is_empty());
    // On a disk that ignores case the stored name follows the copy's.
    if project.join("readme.MD").exists() {
        assert!(names(&project).contains(&"README.md".to_string()), "{:?}", names(&project));
    }
    // Renamed and edited at once: the same.
    fs::rename(copy.join("README.md"), copy.join("ReadMe.md")).unwrap();
    fs::write(copy.join("ReadMe.md"), "hello again\n").unwrap();
    copy_back_blocking(&copy, &project).unwrap();
    assert_eq!(read(&project.join("ReadMe.md")), "hello again\n");
    assert!(pending(&copy).unwrap().is_empty());
}

#[test]
fn a_file_the_task_deleted_and_the_user_changed_is_never_deleted() {
    let t = tempfile::tempdir().unwrap();
    let (project, copy) = bare(t.path());
    fs::remove_file(copy.join("notes.txt")).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    fs::write(project.join("notes.txt"), "user v2 important\n").unwrap();
    assert_eq!(copy_back_blocking(&copy, &project).unwrap(), CopyBack::Clash(vec!["notes.txt".into()]));
    // The task deletes the helper and calls again: refused, the user's file stays.
    fs::remove_file(copy.join("notes.txt.from-project-folder")).unwrap();
    assert_eq!(copy_back_blocking(&copy, &project).unwrap(), CopyBack::Unmerged { kept: vec![], deleted: vec!["notes.txt".into()] });
    assert_eq!(read(&project.join("notes.txt")), "user v2 important\n");
    // Taking the user's version back into the copy settles it.
    fs::copy(project.join("notes.txt"), copy.join("notes.txt")).unwrap();
    assert!(matches!(copy_back_blocking(&copy, &project).unwrap(), CopyBack::Copied { .. }));
    assert_eq!(read(&project.join("notes.txt")), "user v2 important\n");
    assert!(pending(&copy).unwrap().is_empty());
}

#[test]
fn a_file_the_user_deleted_goes_back_as_the_task_has_it_or_is_dropped() {
    let t = tempfile::tempdir().unwrap();
    let (project, copy) = bare(t.path());
    fs::write(copy.join("notes.txt"), "task edit\n").unwrap();
    fs::write(copy.join("Readme.md"), "task readme\n").unwrap();
    fs::remove_file(project.join("notes.txt")).unwrap();
    fs::remove_file(project.join("Readme.md")).unwrap();
    assert_eq!(copy_back_blocking(&copy, &project).unwrap(), CopyBack::Clash(vec!["Readme.md".into(), "notes.txt".into()]));
    // The task keeps one as it is and drops the other.
    fs::remove_file(copy.join("notes.txt")).unwrap();
    assert!(matches!(copy_back_blocking(&copy, &project).unwrap(), CopyBack::Copied { .. }));
    assert_eq!(read(&project.join("Readme.md")), "task readme\n");
    assert!(!project.join("notes.txt").exists());
    assert!(pending(&copy).unwrap().is_empty());
}

#[test]
fn a_file_turned_into_a_folder_and_a_permission_change_go_back() {
    let t = tempfile::tempdir().unwrap();
    let (project, copy) = bare(t.path());
    fs::remove_file(copy.join("notes.txt")).unwrap();
    fs::create_dir(copy.join("notes.txt")).unwrap();
    fs::write(copy.join("notes.txt/a.md"), "x").unwrap();
    fs::set_permissions(copy.join("src/x.rs"), fs::Permissions::from_mode(0o755)).unwrap();
    assert!(matches!(copy_back_blocking(&copy, &project).unwrap(), CopyBack::Copied { .. }));
    assert_eq!(read(&project.join("notes.txt/a.md")), "x");
    assert_eq!(fs::metadata(project.join("src/x.rs")).unwrap().permissions().mode() & 0o777, 0o755);
    assert!(pending(&copy).unwrap().is_empty());
}

#[test]
fn symlinks_the_task_adds_go_back_as_links() {
    let t = tempfile::tempdir().unwrap();
    let (project, copy) = bare(t.path());
    std::os::unix::fs::symlink("Readme.md", copy.join("link.md")).unwrap();
    std::os::unix::fs::symlink("missing-target", copy.join("dangling")).unwrap();
    assert!(matches!(copy_back_blocking(&copy, &project).unwrap(), CopyBack::Copied { .. }));
    for n in ["link.md", "dangling"] {
        assert!(fs::symlink_metadata(project.join(n)).unwrap().file_type().is_symlink(), "{n}");
    }
    assert!(pending(&copy).unwrap().is_empty());
}

/// `plain` with a setup command that counts its runs in `<t>/count.txt` and installs `node_modules/zod`.
fn plain_with_setup(t: &Path) -> (PathBuf, Arc<MemBoard>, Arc<Git>) {
    let (project, b, g) = plain(t);
    fs::write(project.join("package-lock.json"), "{\"v\":1}\n").unwrap();
    let cmd = format!("echo run >> '{}'; sleep 0.5; mkdir -p node_modules/zod; echo z > node_modules/zod/i.js", t.join("count.txt").display());
    b.profiles.lock()[0]["setupCommand"] = json!(cmd);
    (project, b, g)
}

fn runs(t: &Path) -> usize {
    fs::read_to_string(t.join("count.txt")).unwrap_or_default().lines().count()
}

async fn wait_setup(g: &Git, id: &str) {
    for _ in 0..200 {
        if !g.setup_running("p", id) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the setup of {id} never ended");
}

#[tokio::test]
async fn a_package_list_copied_back_installs_once_in_the_project_folder() {
    let t = tempfile::tempdir().unwrap();
    let (project, b, g) = plain_with_setup(t.path());
    task(&b, "a");
    let ca = g.ensure_session("p", "a").await.unwrap().dir;
    // Task a adds a package in its copy (its own install) and copies its work back.
    fs::write(ca.join("package-lock.json"), "{\"v\":2,\"zod\":1}\n").unwrap();
    fs::create_dir_all(ca.join("node_modules/zod")).unwrap();
    let msg = g.merge_into_main("p", "a").await.unwrap();
    assert!(msg.contains("the board is now installing the packages in the project folder"), "{msg}");
    // A copy made while it installs is setup pending.
    task(&b, "b");
    g.ensure_session("p", "b").await.unwrap();
    assert_eq!(b.get("p", "b")["setupPending"], true);
    // A second package list change while the first install runs joins it.
    wait_setup(&g, "m").await;
    assert_eq!(runs(t.path()), 1);
    assert_eq!(read(&project.join("node_modules/zod/i.js")), "z\n");
    let m = b.get("p", "m");
    assert_eq!(m["setupPending"], false);
    assert!(m["setupLocks"]["files"]["package-lock.json"].is_object());
    // The user's other files are untouched; a copy made now has the new packages and nothing to install.
    assert_eq!(read(&project.join("a.txt")), "a\n");
    task(&b, "c");
    let cc = g.ensure_session("p", "c").await.unwrap().dir;
    assert_eq!(b.get("p", "c")["setupPending"], false);
    assert!(cc.join("node_modules/zod/i.js").exists());
    // The user changes the package list by hand: later copies install on their own.
    fs::write(project.join("package-lock.json"), "{\"v\":3}\n").unwrap();
    task(&b, "d");
    g.ensure_session("p", "d").await.unwrap();
    assert_eq!(b.get("p", "d")["setupPending"], true);
    // A copy back with no package list change installs nothing.
    fs::write(cc.join("a.txt"), "c\n").unwrap();
    assert!(!g.merge_into_main("p", "c").await.unwrap().contains("installing"));
    wait_setup(&g, "m").await;
    assert_eq!(runs(t.path()), 1);
}

#[tokio::test]
async fn a_failed_install_in_the_project_folder_is_told_to_the_main_ticket() {
    let t = tempfile::tempdir().unwrap();
    let (_project, b, g) = plain(t.path());
    b.profiles.lock()[0]["setupCommand"] = json!("echo no network; exit 3");
    task(&b, "a");
    let ca = g.ensure_session("p", "a").await.unwrap().dir;
    fs::write(ca.join("yarn.lock"), "x\n").unwrap();
    g.merge_into_main("p", "a").await.unwrap();
    wait_setup(&g, "m").await;
    for _ in 0..100 {
        if !b.comment_texts("m").iter().any(|c| c.starts_with("Installing the packages")) {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }
    assert!(b.comment_texts("m").iter().any(|c| c.starts_with("Installing the packages in the project folder") && c.contains("no network")), "{:?}", b.comment_texts("m"));
    assert_eq!(b.get("p", "m")["setupPending"], true);
    task(&b, "b");
    g.ensure_session("p", "b").await.unwrap();
    assert_eq!(b.get("p", "b")["setupPending"], true);
}

#[tokio::test]
async fn python_environments_stay_out_of_copies_and_are_never_copied_back() {
    let t = tempfile::tempdir().unwrap();
    let (project, b, g) = plain(t.path());
    for v in [".venv", "env", "api/venv"] {
        fs::create_dir_all(project.join(v).join("bin")).unwrap();
        fs::write(project.join(v).join("pyvenv.cfg"), format!("home = {}\n", project.display())).unwrap();
        fs::write(project.join(v).join("bin/activate"), "VIRTUAL_ENV=proj\n").unwrap();
    }
    // A source folder called env (no pyvenv.cfg) is copied as usual.
    fs::create_dir_all(project.join("src/env")).unwrap();
    fs::write(project.join("src/env/config.py"), "x = 1\n").unwrap();
    task(&b, "w");
    let c = g.ensure_session("p", "w").await.unwrap().dir;
    assert!(!c.join(".venv").exists() && !c.join("env").exists() && !c.join("api/venv").exists());
    assert!(c.join("src/env/config.py").exists());
    assert_eq!(b.get("p", "w")["setupPending"], true);
    let snap = load_snapshot(&c).unwrap();
    assert!(!snap.files.keys().any(|k| k.starts_with(".venv") || k.starts_with("env/") || k.starts_with("api/venv")));
    assert!(pending(&c).unwrap().is_empty());
    // The task builds its own environment: never copied back over the project's.
    fs::create_dir_all(c.join(".venv/bin")).unwrap();
    fs::write(c.join(".venv/pyvenv.cfg"), format!("home = {}\n", c.display())).unwrap();
    fs::write(c.join(".venv/bin/activate"), "VIRTUAL_ENV=copy\n").unwrap();
    fs::write(c.join("a.txt"), "a2\n").unwrap();
    assert_eq!(g.merge_into_main("p", "w").await.unwrap(), "Copied 1 file back into the project folder (changed `a.txt`).");
    assert_eq!(read(&project.join(".venv/bin/activate")), "VIRTUAL_ENV=proj\n");
    assert!(project.join("env/pyvenv.cfg").exists() && project.join("api/venv/bin/activate").exists());
}

#[tokio::test]
async fn a_task_of_a_folder_that_got_a_version_history_no_longer_counts_as_a_copys_task() {
    let t = tempfile::tempdir().unwrap();
    let (project, b, g) = plain(t.path());
    task(&b, "w");
    let c = g.ensure_session("p", "w").await.unwrap().dir;
    assert!(g.remove_copied_folder_copy("p", "w", true).await && !c.exists());
    b.patch("p", "w", crate::git::ops::patch1("runCount", json!(1))).unwrap();
    for args in [&["init", "-q"][..], &["-c", "user.email=t@e", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x"]] {
        assert!(std::process::Command::new("git").args(args).current_dir(&project).status().unwrap().success());
    }
    let s = g.ensure_session("p", "w").await.unwrap();
    let w = b.get("p", "w");
    assert!(s.in_place && w.get("folderClone").is_none_or(Value::is_null));
    assert_eq!(crate::git::landing::runs_in_folder(&w, b.profile("p").as_ref(), None), Some(true));
}
