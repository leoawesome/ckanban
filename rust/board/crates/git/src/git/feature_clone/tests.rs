use super::*;
use crate::git::ops::BoardOps;
use crate::git::ops::mem::MemBoard;
use crate::git::repo::tests::{make_repo, sh};
use std::fs;

/// The install the board's setup command does: counts its runs in `<t>/count.txt`, makes a package folder.
fn setup_command(t: &Path) -> String {
    format!("echo run >> '{}'; sleep 0.5; mkdir -p node_modules/pkg; echo x > node_modules/pkg/i.txt", t.join("count.txt").display())
}

fn runs(t: &Path) -> usize {
    fs::read_to_string(t.join("count.txt")).unwrap_or_default().lines().count()
}

/// A repo whose packages are git-ignored, a board with a setup command, and a main ticket `m` with its copy.
async fn feature(t: &Path) -> (PathBuf, Arc<MemBoard>, Arc<Git>, PathBuf) {
    let repo = make_repo(t, "repo").await;
    fs::write(repo.join(".gitignore"), "node_modules\n.env\n").unwrap();
    fs::write(repo.join("package-lock.json"), "{\"v\":1}\n").unwrap();
    fs::write(repo.join(".env"), "K=1\n").unwrap();
    sh(&repo, &["add", "."]).await;
    sh(&repo, &["commit", "-qm", "lock"]).await;
    let b = Arc::new(MemBoard::default());
    b.add_profile(json!({ "slug": "p", "path": repo, "baseBranch": "main", "copyFiles": [".env"], "setupCommand": setup_command(t) }));
    b.add("p", json!({ "id": "m", "title": "Feature", "main": true, "status": "in_progress" }));
    let data = t.join("data");
    fs::create_dir_all(&data).unwrap();
    let g = Git::new(&data, b.clone());
    let fdir = g.ensure_session("p", "m").await.unwrap().dir;
    (repo, b, g, fdir)
}

fn task(b: &MemBoard, id: &str) {
    b.add("p", json!({ "id": id, "title": format!("Task {id}"), "tool": true, "parentId": "m", "startFrom": "ck/m-feature", "status": "in_progress" }));
}

fn wt(b: &MemBoard, id: &str) -> PathBuf {
    PathBuf::from(b.get("p", id)["worktree"].as_str().unwrap())
}

async fn commit(dir: &Path, file: &str) {
    fs::write(dir.join(file), "x\n").unwrap();
    sh(dir, &["add", "."]).await;
    sh(dir, &["commit", "-qm", file]).await;
}

#[tokio::test]
async fn a_task_gets_a_clone_with_setup_done_merges_and_its_clone_goes_after() {
    let t = tempfile::tempdir().unwrap();
    let (repo, b, g, fdir) = feature(t.path()).await;
    assert_eq!(g.run_setup("p", "m").await.unwrap()["result"]["ok"], true);
    assert_eq!(b.get("p", "m")["setupPending"], false);
    task(&b, "w");
    let s = g.ensure_session("p", "w").await.unwrap();
    let w = b.get("p", "w");
    assert_eq!((w["clonedFrom"].clone(), w["setupPending"].clone(), w["branch"].clone(), w["startFrom"].clone()), (json!("m"), json!(false), json!("ck/w-task-w"), Value::Null));
    assert_eq!(s.dir, wt(&b, "w"));
    // Packages and the .env came with the clone; nothing installed again.
    assert!(s.dir.join("node_modules/pkg/i.txt").exists() && s.dir.join(".env").exists());
    assert_eq!(g.run_setup("p", "w").await.unwrap(), json!({ "status": "already-done" }));
    assert_eq!(runs(t.path()), 1);
    assert!(sh(&repo, &["worktree", "list"]).await.contains(&*s.dir.to_string_lossy()));
    assert_eq!(sh(&s.dir, &["status", "--porcelain"]).await, "");

    // Not merged yet: the clone stays.
    commit(&s.dir, "step.txt").await;
    assert!(!g.remove_merged_clone("p", "w", true).await);
    assert_eq!(g.merge_into_main("p", "w").await.unwrap(), "Merged 1 commit into the main ticket's copy (ck/m-feature).");
    assert!(fdir.join("step.txt").exists());
    // Still running: stays. Deletes off: only reported.
    b.running.lock().push("w".into());
    assert!(!g.remove_merged_clone("p", "w", true).await);
    b.running.lock().clear();
    assert!(!g.remove_merged_clone("p", "w", false).await);
    assert!(s.dir.exists());
    // Unsaved changes after the merge: kept.
    fs::write(s.dir.join("wip.txt"), "w").unwrap();
    assert!(!g.remove_merged_clone("p", "w", true).await);
    assert!(s.dir.join("wip.txt").exists());
    fs::remove_file(s.dir.join("wip.txt")).unwrap();
    // Merged, clean, not running: removed; the branch and the feature copy stay.
    assert!(g.remove_merged_clone("p", "w", true).await);
    assert!(!s.dir.exists() && b.get("p", "w")["worktree"].is_null());
    assert!(repo::branch_exists(&repo, "ck/w-task-w").await && fdir.join("node_modules/pkg/i.txt").exists());
    // The feature moves on meanwhile.
    commit(&fdir, "later.txt").await;
    let feature_head = sh(&fdir, &["rev-parse", "HEAD"]).await;
    // Resumed: a new clone of the feature copy, its branch moved to the feature's commit, packages already there.
    let again = g.ensure_session("p", "w").await.unwrap();
    assert_eq!(again.dir, s.dir);
    assert!(again.dir.join("step.txt").exists() && again.dir.join("later.txt").exists());
    assert_eq!(sh(&again.dir, &["rev-parse", "HEAD"]).await, feature_head);
    assert_eq!(sh(&again.dir, &["rev-parse", "--abbrev-ref", "HEAD"]).await, "ck/w-task-w");
    let w = b.get("p", "w");
    assert_eq!((w["clonedFrom"].clone(), w["setupPending"].clone()), (json!("m"), json!(false)));
    assert!(again.dir.join("node_modules/pkg/i.txt").exists());
    assert_eq!(g.run_setup("p", "w").await.unwrap(), json!({ "status": "already-done" }));
    assert_eq!(runs(t.path()), 1);
    // Its next merge goes straight in (its branch isn't behind the feature's).
    commit(&again.dir, "step2.txt").await;
    assert_eq!(g.merge_into_main("p", "w").await.unwrap(), "Merged 1 commit into the main ticket's copy (ck/m-feature).");
}

#[tokio::test]
async fn a_resumed_task_with_unmerged_commits_keeps_its_own_branch() {
    let t = tempfile::tempdir().unwrap();
    let (repo, b, g, _fdir) = feature(t.path()).await;
    task(&b, "w");
    let s = g.ensure_session("p", "w").await.unwrap();
    commit(&s.dir, "mine.txt").await;
    // Its copy went some other way (removed by hand), with a commit the feature lacks.
    sh(&repo, &["worktree", "remove", "--force", &s.dir.to_string_lossy()]).await;
    b.patch("p", "w", crate::git::ops::patch1("worktree", Value::Null)).unwrap();
    let again = g.ensure_session("p", "w").await.unwrap();
    assert!(again.dir.join("mine.txt").exists());
    assert_eq!(sh(&again.dir, &["rev-parse", "--abbrev-ref", "HEAD"]).await, "ck/w-task-w");
}

#[tokio::test]
async fn a_package_added_by_a_merged_task_makes_the_next_clone_install_once_in_the_feature_copy() {
    let t = tempfile::tempdir().unwrap();
    let (_repo, b, g, fdir) = feature(t.path()).await;
    assert_eq!(g.run_setup("p", "m").await.unwrap()["result"]["ok"], true);
    assert!(b.get("p", "m")["setupLocks"]["files"]["package-lock.json"].is_object());
    // Task a adds a package (its own install) and merges.
    task(&b, "a");
    let sa = g.ensure_session("p", "a").await.unwrap();
    fs::write(sa.dir.join("package-lock.json"), "{\"v\":2,\"zod\":1}\n").unwrap();
    fs::create_dir_all(sa.dir.join("node_modules/zod")).unwrap();
    sh(&sa.dir, &["commit", "-qam", "add zod"]).await;
    g.merge_into_main("p", "a").await.unwrap();
    assert_eq!(b.get("p", "m")["setupPending"], true);
    // A merge that touches no package list leaves it alone.
    b.patch("p", "m", crate::git::ops::patch1("setupPending", json!(false))).unwrap();
    commit(&sa.dir, "plain.txt").await;
    g.merge_into_main("p", "a").await.unwrap();
    assert_eq!(b.get("p", "m")["setupPending"], false);
    b.patch("p", "m", crate::git::ops::patch1("setupPending", json!(true))).unwrap();
    // Task b's clone is setup pending; its setup installs once in the feature copy, then copies the packages in.
    task(&b, "b");
    let sb = g.ensure_session("p", "b").await.unwrap();
    assert_eq!(b.get("p", "b")["setupPending"], true);
    assert_eq!(g.run_setup("p", "b").await.unwrap()["result"]["ok"], true);
    assert_eq!(runs(t.path()), 2);
    assert_eq!(b.get("p", "m")["setupPending"], false);
    assert!(sb.dir.join("node_modules/pkg/i.txt").exists());
    // Task c: nothing changed since, nothing to install.
    task(&b, "c");
    g.ensure_session("p", "c").await.unwrap();
    assert_eq!(b.get("p", "c")["setupPending"], false);
    // A package list changed in the feature copy some other way (its own commit): the next clone and the feature
    // copy are setup pending again (compared with what was installed).
    fs::write(fdir.join("package-lock.json"), "{\"v\":3}\n").unwrap();
    sh(&fdir, &["commit", "-qam", "bump"]).await;
    task(&b, "d");
    g.ensure_session("p", "d").await.unwrap();
    assert_eq!((b.get("p", "d")["setupPending"].clone(), b.get("p", "m")["setupPending"].clone()), (json!(true), json!(true)));
    assert_eq!(g.run_setup("p", "d").await.unwrap()["result"]["ok"], true);
    assert_eq!(runs(t.path()), 3);
}

#[tokio::test]
async fn a_python_environment_is_never_cloned_into_a_task() {
    let t = tempfile::tempdir().unwrap();
    let (repo, b, g, fdir) = feature(t.path()).await;
    fs::write(fdir.join(".gitignore"), "node_modules\n.env\n.venv\nenv\n").unwrap();
    sh(&fdir, &["commit", "-qam", "ignore venvs"]).await;
    assert_eq!(g.run_setup("p", "m").await.unwrap()["result"]["ok"], true);
    for v in [".venv", "env"] {
        fs::create_dir_all(fdir.join(v).join("bin")).unwrap();
        fs::write(fdir.join(v).join("pyvenv.cfg"), format!("home = {}\n", fdir.display())).unwrap();
    }
    task(&b, "w");
    let s = g.ensure_session("p", "w").await.unwrap();
    assert!(!s.dir.join(".venv").exists() && !s.dir.join("env").exists());
    assert!(fdir.join(".venv/pyvenv.cfg").exists() && fdir.join("env/pyvenv.cfg").exists());
    assert!(s.dir.join("node_modules/pkg/i.txt").exists());
    assert_eq!(b.get("p", "w")["setupPending"], true);
    assert_eq!(sh(&s.dir, &["status", "--porcelain"]).await, "");
    // Its setup builds its own environment: the command runs in its own copy (never the feature's venv copied in).
    let r = g.run_setup("p", "w").await.unwrap();
    assert_eq!(r["result"]["ok"], true, "{r}");
    assert_eq!(runs(t.path()), 2);
    assert!(!s.dir.join(".venv").exists());
    let _ = repo;
}

#[tokio::test]
async fn a_clone_is_setup_pending_when_the_feature_is_or_the_lockfile_changed() {
    let t = tempfile::tempdir().unwrap();
    let (_repo, b, g, _fdir) = feature(t.path()).await;
    // The feature copy isn't set up yet.
    task(&b, "a");
    g.ensure_session("p", "a").await.unwrap();
    assert_eq!((b.get("p", "a")["setupPending"].clone(), b.get("p", "a")["clonedFrom"].clone()), (json!(true), json!("m")));
    assert_eq!(g.run_setup("p", "m").await.unwrap()["result"]["ok"], true);
    // The clone's package list differs from the feature's (here: changed while it was made).
    g.set_cloner(Arc::new(|r: &Path, f: &Path, d: &Path, br: &str| {
        clone::clone_worktree(r, f, d, br)?;
        fs::write(d.join("package-lock.json"), "{\"v\":2}\n").map_err(|e| e.to_string())
    }));
    task(&b, "c");
    let sc = g.ensure_session("p", "c").await.unwrap();
    assert_eq!(b.get("p", "c")["setupPending"], true);
    // Its setup runs in its own copy, not in the feature's.
    assert_eq!(g.run_setup("p", "c").await.unwrap()["result"]["ok"], true);
    assert_eq!(runs(t.path()), 2);
    assert_eq!(b.get("p", "c")["setupPending"], false);
    assert!(sc.dir.join("node_modules/pkg/i.txt").exists());
}

#[test]
fn four_tasks_at_once_get_four_clones_and_one_install() {
    let t = tempfile::tempdir().unwrap();
    let tp = t.path().to_path_buf();
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().unwrap();
    rt.block_on(async move {
        let (repo, b, g, fdir) = feature(&tp).await;
        let ids = ["t1", "t2", "t3", "t4"];
        for id in ids {
            task(&b, id);
        }
        let made: Vec<_> = ids.iter().map(|id| {
            let (g, id) = (g.clone(), id.to_string());
            tokio::spawn(async move { g.ensure_session("p", &id).await })
        }).collect();
        let mut dirs = Vec::new();
        for h in made {
            dirs.push(h.await.unwrap().unwrap().dir);
        }
        let mut uniq = dirs.clone();
        uniq.sort();
        uniq.dedup();
        assert_eq!(uniq.len(), 4);
        let list = sh(&repo, &["worktree", "list", "--porcelain"]).await;
        for (id, d) in ids.iter().zip(&dirs) {
            assert_eq!(b.get("p", id)["clonedFrom"], "m");
            assert_eq!(b.get("p", id)["setupPending"], true);
            assert!(list.contains(&format!("worktree {}", fs::canonicalize(d).unwrap().display())) || list.contains(&format!("worktree {}", d.display())));
            assert_eq!(sh(d, &["rev-parse", "--abbrev-ref", "HEAD"]).await, format!("ck/{id}-task-{id}"));
        }
        // All four ask for setup together: one install in the feature copy, then each gets its packages.
        let asks: Vec<_> = ids.iter().map(|id| {
            let (g, id) = (g.clone(), id.to_string());
            tokio::spawn(async move { g.run_setup("p", &id).await })
        }).collect();
        for h in asks {
            let r = h.await.unwrap().unwrap();
            assert_eq!(r["result"]["ok"], true, "{r}");
        }
        assert_eq!(runs(&tp), 1);
        assert_eq!(b.get("p", "m")["setupPending"], false);
        assert!(fdir.join("node_modules/pkg/i.txt").exists());
        for (id, d) in ids.iter().zip(&dirs) {
            assert_eq!(b.get("p", id)["setupPending"], false);
            assert!(d.join("node_modules/pkg/i.txt").exists());
            assert_eq!(sh(d, &["status", "--porcelain"]).await, "");
        }
    });
}

#[tokio::test]
async fn a_failed_clone_falls_back_to_a_fresh_copy() {
    let t = tempfile::tempdir().unwrap();
    let (repo, b, g, _fdir) = feature(t.path()).await;
    g.set_cloner(Arc::new(|_: &Path, _: &Path, _: &Path, _: &str| Err("this disk does not support instant copies (not APFS)".into())));
    task(&b, "w");
    let s = g.ensure_session("p", "w").await.unwrap();
    let w = b.get("p", "w");
    assert_eq!((w["setupPending"].clone(), w.get("clonedFrom").cloned()), (json!(true), None));
    assert_eq!(w["branch"], "ck/w-task-w");
    assert!(s.dir.join("package-lock.json").exists() && s.dir.join(".env").exists() && !s.dir.join("node_modules").exists());
    assert!(sh(&repo, &["worktree", "list"]).await.contains(&*s.dir.to_string_lossy()));
    // A dirty feature copy isn't cloned either (its unsaved work would land in the task's copy).
    g.set_cloner(default_cloner());
    fs::write(PathBuf::from(b.get("p", "m")["worktree"].as_str().unwrap()).join("half.txt"), "h").unwrap();
    task(&b, "v");
    let sv = g.ensure_session("p", "v").await.unwrap();
    assert!(b.get("p", "v").get("clonedFrom").is_none() && !sv.dir.join("half.txt").exists());
}

#[tokio::test]
async fn feature_done_removes_its_copy_and_clean_clones_but_keeps_a_dirty_one() {
    let t = tempfile::tempdir().unwrap();
    let (_repo, b, g, fdir) = feature(t.path()).await;
    for id in ["a", "d", "r"] {
        task(&b, id);
        g.ensure_session("p", id).await.unwrap();
    }
    let (a, d, r) = (wt(&b, "a"), wt(&b, "d"), wt(&b, "r"));
    fs::write(d.join("unsaved.txt"), "u").unwrap();
    b.running.lock().push("r".into());
    // While the feature is open the sweep leaves the feature copy and every clone alone.
    let swept = g.sweep_worktrees_with(true, false).await;
    assert_eq!(swept.removed, 0);
    assert!(fdir.exists() && a.exists() && d.exists() && r.exists());
    // Deletes off: reported only.
    b.patch("p", "m", crate::git::ops::patch1("status", json!("done"))).unwrap();
    g.cleanup_worktree_with("p", "m", false).await.unwrap();
    assert!(fdir.exists() && a.exists());
    let log = ckanban_core::jsonl::read_all(&dryrun::log_path(&t.path().join("data"))).unwrap();
    assert!(log.iter().any(|l| l["job"] == "feature-cleanup" && l["ticket"] == "a"));
    // Deletes on: the feature copy and the clean clone go; the dirty one stays with a comment; the running one too.
    g.cleanup_worktree_with("p", "m", true).await.unwrap();
    assert!(!fdir.exists() && !a.exists());
    assert!(b.get("p", "m")["worktree"].is_null() && b.get("p", "a")["worktree"].is_null());
    assert!(d.join("unsaved.txt").exists() && r.exists());
    assert_eq!(b.comment_texts("d"), [format!("Worktree kept at {}: worktree has uncommitted changes", d.display())]);
    // Once it stops, the sweep finds the running one's clone of a Done feature; the dirty one is still kept.
    b.running.lock().clear();
    let swept = g.sweep_worktrees_with(true, false).await;
    assert_eq!(swept.removed, 1);
    assert!(!r.exists() && d.exists() && b.get("p", "r")["worktree"].is_null());
}

#[tokio::test]
async fn the_sweep_removes_clones_of_a_deleted_feature() {
    let t = tempfile::tempdir().unwrap();
    let (_repo, b, g, _fdir) = feature(t.path()).await;
    task(&b, "a");
    g.ensure_session("p", "a").await.unwrap();
    let a = wt(&b, "a");
    b.tickets.lock().remove(&("p".to_string(), "m".to_string()));
    assert!(g.feature_over("p", &b.get("p", "a")));
    // The clone goes (the feature's own copy here is named "m", not like a ticket id, so the sweep keeps it).
    assert_eq!(g.sweep_worktrees_with(true, false).await.removed, 1);
    assert!(!a.exists() && b.get("p", "a")["worktree"].is_null());
}

#[tokio::test]
async fn an_old_ticket_without_the_new_fields_keeps_todays_path() {
    let t = tempfile::tempdir().unwrap();
    let (repo, b, g, fdir) = feature(t.path()).await;
    // A task copy made before feature copies: worktree, branch and setupPending only.
    let old = repo::worktree_dir(&repo, "p", "o");
    repo::add_worktree(&repo, &old, "ck/o-old", "ck/m-feature").await.unwrap();
    b.add("p", json!({ "id": "o", "title": "Old", "tool": true, "parentId": "m", "status": "review", "worktree": old, "branch": "ck/o-old", "setupPending": true }));
    assert_eq!(g.ensure_session("p", "o").await.unwrap().dir, old);
    // Its setup runs in its own copy, as before.
    assert_eq!(g.run_setup("p", "o").await.unwrap()["result"]["ok"], true);
    assert!(old.join("node_modules/pkg/i.txt").exists() && !fdir.join("node_modules").exists());
    // Merged: still not removed after its run (not a clone); the feature closing leaves it to its own Done.
    commit(&old, "o.txt").await;
    g.merge_into_main("p", "o").await.unwrap();
    assert!(!g.remove_merged_clone("p", "o", true).await);
    b.patch("p", "m", crate::git::ops::patch1("status", json!("done"))).unwrap();
    g.cleanup_worktree_with("p", "m", true).await.unwrap();
    assert!(old.exists() && !g.feature_over("p", &b.get("p", "o")));
    // A ticket outside a feature (no startFrom, not a tool) gets a fresh copy, never a clone.
    b.add("p", json!({ "id": "x", "title": "Solo" }));
    g.ensure_session("p", "x").await.unwrap();
    assert!(b.get("p", "x").get("clonedFrom").is_none());
}

#[tokio::test]
async fn a_clone_cut_off_by_a_stopped_daemon_is_cleared_and_made_again() {
    let t = tempfile::tempdir().unwrap();
    let (repo, b, g, fdir) = feature(t.path()).await;
    let feature_head = sh(&fdir, &["rev-parse", "HEAD"]).await;
    // Stopped after `worktree add --no-checkout`: the branch is checked out in a scratch folder.
    task(&b, "w");
    let dst = repo::worktree_dir(&repo, "p", "w");
    let scratch = dst.parent().unwrap().join(".ckclone-1-1");
    sh(&repo, &["worktree", "add", "--no-checkout", "-q", "-b", "ck/w-task-w", &scratch.join("w").to_string_lossy(), &feature_head]).await;
    let s = g.ensure_session("p", "w").await.unwrap();
    assert_eq!(b.get("p", "w")["clonedFrom"], "m");
    assert!(!scratch.exists());
    assert_eq!(sh(&s.dir, &["rev-parse", "--abbrev-ref", "HEAD"]).await, "ck/w-task-w");

    // Stopped after the folder clone, before its `.git` was pointed at its own entry: it still points at the feature's.
    task(&b, "v");
    let dv = repo::worktree_dir(&repo, "p", "v");
    let scratch = dv.parent().unwrap().join(".ckclone-1-2");
    sh(&repo, &["worktree", "add", "--no-checkout", "-q", "-b", "ck/v-task-v", &scratch.join("v").to_string_lossy(), &feature_head]).await;
    clone::clone_dir(&fdir, &dv).unwrap();
    let sv = g.ensure_session("p", "v").await.unwrap();
    assert_eq!(b.get("p", "v")["clonedFrom"], "m");
    assert_eq!(sh(&sv.dir, &["rev-parse", "--abbrev-ref", "HEAD"]).await, "ck/v-task-v");
    commit(&sv.dir, "v.txt").await;
    // The feature's branch didn't move.
    assert_eq!(sh(&fdir, &["rev-parse", "HEAD"]).await, feature_head);
    assert_eq!(sh(&fdir, &["rev-parse", "--abbrev-ref", "HEAD"]).await, "ck/m-feature");
}

#[tokio::test]
async fn a_feature_copy_edited_during_the_clone_gives_a_fresh_copy() {
    let t = tempfile::tempdir().unwrap();
    let (repo, b, g, _fdir) = feature(t.path()).await;
    g.set_cloner(Arc::new(|r: &Path, f: &Path, d: &Path, br: &str| {
        clone::clone_worktree(r, f, d, br)?;
        fs::write(d.join("half.txt"), "h").map_err(|e| e.to_string())
    }));
    task(&b, "w");
    let s = g.ensure_session("p", "w").await.unwrap();
    assert!(b.get("p", "w").get("clonedFrom").is_none() && !s.dir.join("half.txt").exists());
    assert_eq!(sh(&s.dir, &["rev-parse", "--abbrev-ref", "HEAD"]).await, "ck/w-task-w");
    assert!(!sh(&repo, &["worktree", "list"]).await.contains(".ckclone"));
}
