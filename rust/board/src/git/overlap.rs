//! "Same files as N tickets": cards whose copies of the folder change the same files. When two tickets running side
//! by side change one file, the second to land has to fit its change around the first; the card warns early.
//!
//! Which copies count: tickets in In Progress or Review with their own copy (`worktree`, never the project folder
//! itself), and only the top of a feature: a task under a main ticket is part of its main ticket's copy (the main
//! copy holds its merged tasks), so the main ticket is the one card. Pairs in one family are skipped (they merge into
//! each other anyway). Boards without version history or working in the folder have no copies, so no warning.
//!
//! How: a background task (`start`) looks at each board's active copies once a minute and a few seconds after a run
//! ends (`kick`), at most one pass every `MIN_GAP`. Per copy it keeps the changed-file list keyed on `change_key`
//! (HEAD, the base branch, the working tree's changed paths): an unchanged copy costs three short git calls, a
//! changed one the comparison of `diff::changed_files` (names only). Only active copies are looked at, from the board
//! index; never every ticket. The result is kept in memory (`same_files`, read by every ticket view as `sameFiles`);
//! a card whose value changed gets a `ticket.updated`. No lock is held across git.
//!
//! Shared folders (no version history, or a board that works in the folder): runs editing the board's folder in place
//! at the same time (`RunControl::folder_editors`) are compared too, by the files each one's current run has edited so
//! far (its run log's Edit/Write calls, `ActivityDigest::current_run_edits`, read only from where the last pass
//! stopped). Every such run counts on its own, tasks of one feature included: they all write into one folder. Their
//! entries carry `inFolder: true` so the card says why it matters there. Only while both runs are going: when a run
//! ends, the next pass drops it.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use parking_lot::RwLock;
use serde_json::{Value, json};
use tokio::sync::Notify;

use super::{diff, repo};
use crate::api::RunControl;
use crate::runs::activity_digest::ActivityDigests;
use crate::index::family::{family_root, main_of};
use crate::index::store::BoardList;

/// How often the copies are looked at.
pub const EVERY: Duration = Duration::from_secs(60);
/// The shortest time between two passes (run ends can come in bursts).
pub const MIN_GAP: Duration = Duration::from_secs(10);
/// How long after a run ends the pass starts (its last commit and the card's move settle).
const AFTER_RUN: Duration = Duration::from_secs(3);
/// Shared files named per other ticket; the rest is counted (`moreFiles`).
pub const SHOWN_FILES: usize = 8;

/// One active copy: its card, its family's top and the files it changes.
#[derive(Debug, Clone)]
pub struct CopyFiles {
    pub id: String,
    pub title: String,
    pub status: String,
    pub family: String,
    pub files: Vec<String>,
    /// A run editing the shared folder (not a copy).
    pub in_folder: bool,
}

/// Each card that shares a file with a card of another family: `{others: [{id, title, status, files, moreFiles}]}`,
/// the others in the order given, their shared files sorted (the first `SHOWN_FILES`). Cards sharing nothing are left
/// out.
pub fn overlaps(copies: &[CopyFiles]) -> HashMap<String, Value> {
    let sets: Vec<HashSet<&str>> = copies.iter().map(|c| c.files.iter().map(String::as_str).collect()).collect();
    let mut out: HashMap<String, Vec<Value>> = HashMap::new();
    for (i, a) in copies.iter().enumerate() {
        for (j, b) in copies.iter().enumerate() {
            if i == j || a.family == b.family || a.id == b.id {
                continue;
            }
            let mut shared: Vec<&str> = sets[i].intersection(&sets[j]).copied().collect();
            if shared.is_empty() {
                continue;
            }
            shared.sort_unstable();
            let more = shared.len().saturating_sub(SHOWN_FILES);
            shared.truncate(SHOWN_FILES);
            let mut o = json!({ "id": b.id, "title": b.title, "status": b.status, "files": shared, "moreFiles": more });
            if b.in_folder {
                o["inFolder"] = true.into();
            }
            out.entry(a.id.clone()).or_default().push(o);
        }
    }
    out.into_iter().map(|(id, others)| (id, json!({ "others": others }))).collect()
}

/// A board's active copies: (id, title, status, family top, copy folder, PR base), from its index listing.
pub fn active_copies(list: &BoardList, project: &Path) -> Vec<(String, String, String, String, PathBuf, Option<String>)> {
    list.open()
        .iter()
        .filter_map(|&i| {
            let t = list.at(i);
            if t.status != "in_progress" && t.status != "review" {
                return None;
            }
            let wt = t.s("worktree").filter(|w| !w.is_empty()).map(PathBuf::from)?;
            if t.s("workdir").is_some_and(|w| !w.is_empty()) || wt == project {
                return None;
            }
            // A task under a main ticket: its main ticket's copy is the card.
            if main_of(list, t).is_some_and(|m| m != i) {
                return None;
            }
            let family = family_root(list, &t.id).map(|r| list.at(r).id.clone()).unwrap_or_else(|| t.id.clone());
            let pr_base = t.get("pr").and_then(|p| p.get("base")).and_then(Value::as_str).map(str::to_string);
            Some((t.id.clone(), t.title.clone(), t.status.clone(), family, wt, pr_base))
        })
        .collect()
}

/// Board slug -> ticket id -> its `sameFiles`. Read by every view, written by the pass; never held across git.
static STORE: LazyLock<RwLock<HashMap<String, HashMap<String, Value>>>> = LazyLock::new(Default::default);
static KICK: LazyLock<Notify> = LazyLock::new(Notify::new);

/// The ticket's `sameFiles` now (null when it shares no file).
pub fn same_files(slug: &str, id: &str) -> Value {
    STORE.read().get(slug).and_then(|b| b.get(id)).cloned().unwrap_or(Value::Null)
}

/// A run ended: look again soon.
pub fn kick() {
    KICK.notify_one();
}

fn active(status: &str) -> bool {
    status == "in_progress" || status == "review"
}

/// A ticket was written (`Tickets::emit`): if it shares files with another card and left In Progress and Review, the
/// other card's warning is out of date, so look again soon. Overlaps are mutual, so a card listed as another's is a key
/// of the store too. Only reads the in-memory store; cheap on every write.
pub fn ticket_written(slug: &str, id: &str, status: &str) {
    if !active(status) && STORE.read().get(slug).is_some_and(|b| b.contains_key(id)) {
        kick();
    }
}

/// A card's `sameFiles` as the view shows it: the others no longer In Progress or Review (moved since the last pass,
/// `status_of` reads the board's in-memory list, no file) are left out and the others' statuses are the current ones;
/// null when none is left.
pub fn still_active<'a>(same: Value, status_of: impl Fn(&str) -> Option<&'a str>) -> Value {
    let Some(others) = same.get("others").and_then(Value::as_array) else { return Value::Null };
    let kept: Vec<Value> = others
        .iter()
        .filter_map(|o| {
            let status = status_of(o.get("id").and_then(Value::as_str)?).filter(|s| active(s))?;
            let mut o = o.clone();
            o["status"] = status.into();
            Some(o)
        })
        .collect();
    if kept.is_empty() { Value::Null } else { json!({ "others": kept }) }
}

/// A copy's changed files, kept until its `change_key` moves.
struct Cached {
    key: String,
    base: String,
    files: Vec<String>,
}

/// The background pass, stopped with the core.
pub fn start(core: &Arc<crate::core::Core>) {
    let (tickets, root, runs) = (core.tickets.clone(), core.root.clone(), core.services.runs.clone());
    let task = tokio::spawn(async move {
        let mut cache: HashMap<PathBuf, Cached> = HashMap::new();
        let digests = ActivityDigests::new();
        loop {
            pass(&tickets, &root, &runs, &digests, &mut cache).await;
            let done = Instant::now();
            tokio::select! {
                _ = tokio::time::sleep(EVERY) => {}
                _ = KICK.notified() => {
                    tokio::time::sleep(AFTER_RUN.max(MIN_GAP.saturating_sub(done.elapsed()))).await;
                }
            }
        }
    });
    core.on_stop("same-files", move || task.abort());
}

async fn pass(
    tickets: &Arc<crate::tickets::writer::Tickets>,
    root: &Path,
    runs: &Arc<dyn RunControl>,
    digests: &Arc<ActivityDigests>,
    cache: &mut HashMap<PathBuf, Cached>,
) {
    let r = root.to_path_buf();
    let profiles = tokio::task::spawn_blocking(move || ckanban_core::DataDir::new(r).list_profiles().unwrap_or_default())
        .await
        .unwrap_or_default();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut boards: HashSet<String> = HashSet::new();
    for p in profiles {
        let rec = &p.record.0;
        let Some(slug) = rec.get("slug").and_then(Value::as_str).map(str::to_string) else { continue };
        let project = rec.get("path").and_then(Value::as_str).map(PathBuf::from).unwrap_or_default();
        let base_set = rec.get("baseBranch").and_then(Value::as_str).filter(|b| !b.is_empty()).map(str::to_string);
        boards.insert(slug.clone());
        let (t, sl, pj) = (tickets.clone(), slug.clone(), project.clone());
        let copies = tokio::task::spawn_blocking(move || active_copies(&t.list(&sl), &pj)).await.unwrap_or_default();
        let families: HashSet<&str> = copies.iter().map(|c| c.3.as_str()).collect();
        let mut found = Vec::new();
        // One family alone can't overlap with another: no git at all.
        if families.len() >= 2 {
            for (id, title, status, family, wt, pr_base) in &copies {
                seen.insert(wt.clone());
                let Some(files) = files_of(wt, base_set.as_deref(), pr_base.as_deref(), cache).await else { continue };
                found.push(CopyFiles { id: id.clone(), title: title.clone(), status: status.clone(), family: family.clone(), files, in_folder: false });
            }
        }
        let mut next = overlaps(&found);
        let (t, r, d, sl) = (tickets.clone(), runs.clone(), digests.clone(), slug.clone());
        let in_folder = tokio::task::spawn_blocking(move || folder_runs(&t, r.as_ref(), &d, &sl, &project)).await.unwrap_or_default();
        merge(&mut next, overlaps(&in_folder));
        publish(tickets, &slug, next).await;
    }
    // Copies no longer active (or boards gone) leave the cache and the store.
    cache.retain(|k, _| seen.contains(k));
    let gone: Vec<String> = STORE.read().keys().filter(|k| !boards.contains(*k)).cloned().collect();
    for slug in gone {
        publish(tickets, &slug, HashMap::new()).await;
        STORE.write().remove(&slug);
    }
}

/// The runs editing the board's folder in place now, each with the files its current run has edited (relative to the
/// folder; files outside it left out). Blocking: reads the new part of each run's log. Fewer than two runs: none.
fn folder_runs(tickets: &crate::tickets::writer::Tickets, runs: &dyn RunControl, digests: &ActivityDigests, slug: &str, project: &Path) -> Vec<CopyFiles> {
    let Some(path) = project.to_str().filter(|p| !p.is_empty()) else { return Vec::new() };
    let editors: Vec<String> = runs.folder_editors(path).into_iter().filter(|(s, _)| s == slug).map(|(_, id)| id).collect();
    if editors.len() < 2 {
        return Vec::new();
    }
    let real = std::fs::canonicalize(project).ok();
    editors
        .into_iter()
        .filter_map(|id| {
            let t = tickets.get(slug, &id)?;
            let d = digests.get_now(&tickets.ticket_dir(slug, &id).join("activity.jsonl"));
            let files = relative_files(d.current_run_edits(), project, real.as_deref());
            Some(CopyFiles { id: id.clone(), title: t.title.clone(), status: t.status.clone(), family: id, files, in_folder: true })
        })
        .collect()
}

/// Claude's absolute file paths as paths inside the folder (the folder may be named through a link, as `/tmp` is).
pub fn relative_files(files: &[String], project: &Path, real: Option<&Path>) -> Vec<String> {
    let mut out: Vec<String> = files
        .iter()
        .filter_map(|f| {
            let f = Path::new(f);
            let rel = f.strip_prefix(project).ok().or_else(|| real.and_then(|r| f.strip_prefix(r).ok()))?;
            let s = rel.to_string_lossy().into_owned();
            (!s.is_empty()).then_some(s)
        })
        .collect();
    out.sort();
    out.dedup();
    out
}

/// Adds `more`'s other cards to `into`'s (a card can share files with copies and with runs in the folder).
fn merge(into: &mut HashMap<String, Value>, more: HashMap<String, Value>) {
    for (id, v) in more {
        match into.get_mut(&id).and_then(|e| e.get_mut("others")).and_then(Value::as_array_mut) {
            Some(list) => list.extend(v["others"].as_array().cloned().unwrap_or_default()),
            None => {
                into.insert(id, v);
            }
        }
    }
}

async fn files_of(wt: &Path, base_set: Option<&str>, pr_base: Option<&str>, cache: &mut HashMap<PathBuf, Cached>) -> Option<Vec<String>> {
    let base = match (base_set, cache.get(wt)) {
        (Some(b), _) => b.to_string(),
        (None, Some(c)) => c.base.clone(),
        (None, None) => repo::detect_base_branch(wt).await,
    };
    let key = diff::change_key(wt, &base, pr_base).await?;
    if let Some(c) = cache.get(wt).filter(|c| c.key == key && c.base == base) {
        return Some(c.files.clone());
    }
    let files = diff::changed_files(wt, &base, pr_base).await?;
    cache.insert(wt.to_path_buf(), Cached { key, base, files: files.clone() });
    Some(files)
}

/// Saves a board's overlaps and sends the cards whose warning changed. On the blocking pool: reading a card
/// (`Index::ticket`) stats its file and may read it or list the board again. The store's lock is let go before.
async fn publish(tickets: &Arc<crate::tickets::writer::Tickets>, slug: &str, next: HashMap<String, Value>) {
    let (tickets, slug) = (tickets.clone(), slug.to_string());
    let _ = tokio::task::spawn_blocking(move || publish_now(&tickets, &slug, next)).await;
}

fn publish_now(tickets: &Arc<crate::tickets::writer::Tickets>, slug: &str, next: HashMap<String, Value>) {
    let changed: Vec<String> = {
        let mut store = STORE.write();
        let board = store.entry(slug.to_string()).or_default();
        let mut ids: Vec<String> = next.iter().filter(|(id, v)| board.get(*id) != Some(*v)).map(|(id, _)| id.clone()).collect();
        ids.extend(board.keys().filter(|id| !next.contains_key(*id)).cloned());
        *board = next;
        ids
    };
    for id in changed {
        if let Some(t) = tickets.get(slug, &id) {
            tickets.bus.emit_json(json!({ "type": "ticket.updated", "profile": slug, "ticket": Value::Object(t.json.clone()) }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::family::tests::board;

    fn copy(id: &str, family: &str, files: &[&str]) -> CopyFiles {
        CopyFiles { id: id.into(), title: id.to_uppercase(), status: "in_progress".into(), family: family.into(), files: files.iter().map(|f| f.to_string()).collect(), in_folder: false }
    }

    #[test]
    fn shared_files_across_families_only() {
        let out = overlaps(&[
            copy("a", "a", &["src/x.rs", "src/y.rs", "README.md"]),
            copy("b", "b", &["src/y.rs", "src/x.rs"]),
            copy("c", "c", &["docs/z.md"]),
            // Same family as a: merges into it anyway.
            copy("a2", "a", &["src/x.rs"]),
        ]);
        assert!(!out.contains_key("c"));
        assert_eq!(out["a"], json!({ "others": [{ "id": "b", "title": "B", "status": "in_progress", "files": ["src/x.rs", "src/y.rs"], "moreFiles": 0 }] }));
        let b: Vec<&str> = out["b"]["others"].as_array().unwrap().iter().map(|o| o["id"].as_str().unwrap()).collect();
        assert_eq!(b, ["a", "a2"]);
        assert_eq!(out["a2"]["others"][0]["files"], json!(["src/x.rs"]));
    }

    #[test]
    fn runs_in_one_folder_are_marked_and_merged() {
        let mut a = copy("a", "a", &["src/x.rs"]);
        let mut b = copy("b", "a", &["src/x.rs", "y.md"]);
        a.in_folder = true;
        b.in_folder = true;
        // Same feature, one folder: each run counts on its own (folder_runs gives each its own id as family).
        let (a, b) = (CopyFiles { family: "a".into(), ..a }, CopyFiles { family: "b".into(), ..b });
        let folder = overlaps(&[a, b]);
        assert_eq!(folder["a"], json!({ "others": [{ "id": "b", "title": "B", "status": "in_progress", "files": ["src/x.rs"], "moreFiles": 0, "inFolder": true }] }));
        let mut all = overlaps(&[copy("a", "a", &["z"]), copy("c", "c", &["z"])]);
        merge(&mut all, folder);
        let ids: Vec<&str> = all["a"]["others"].as_array().unwrap().iter().map(|o| o["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["c", "b"]);
        assert_eq!(all["b"]["others"][0]["id"], json!("a"));
    }

    #[test]
    fn edited_paths_inside_the_folder_only() {
        let files: Vec<String> = ["/p/src/a.ts", "/private/p/b.ts", "/elsewhere/c.ts", "/p/src/a.ts", "/p"].iter().map(|s| s.to_string()).collect();
        assert_eq!(relative_files(&files, Path::new("/p"), Some(Path::new("/private/p"))), ["b.ts", "src/a.ts"]);
    }

    #[test]
    fn others_that_left_the_active_columns_are_dropped() {
        let same = json!({ "others": [
            { "id": "b", "title": "B", "status": "review", "files": ["x"], "moreFiles": 0 },
            { "id": "c", "title": "C", "status": "review", "files": ["y"], "moreFiles": 0 },
        ] });
        let status = |id: &str| match id { "b" => Some("done"), "c" => Some("in_progress"), _ => None };
        assert_eq!(still_active(same.clone(), status), json!({ "others": [{ "id": "c", "title": "C", "status": "in_progress", "files": ["y"], "moreFiles": 0 }] }));
        // B moved to Backlog and C is gone: nothing left, no chip.
        let none = |id: &str| if id == "b" { Some("backlog") } else { None };
        assert_eq!(still_active(same, none), Value::Null);
        assert_eq!(still_active(Value::Null, |_| Some("review")), Value::Null);
    }

    #[test]
    fn first_eight_files_then_a_count() {
        let many: Vec<String> = (0..11).map(|i| format!("f{i:02}")).collect();
        let refs: Vec<&str> = many.iter().map(String::as_str).collect();
        let out = overlaps(&[copy("a", "a", &refs), copy("b", "b", &refs)]);
        assert_eq!(out["a"]["others"][0]["files"].as_array().unwrap().len(), SHOWN_FILES);
        assert_eq!(out["a"]["others"][0]["moreFiles"], json!(3));
    }

    #[test]
    fn only_active_copies_and_main_tickets_count() {
        let l = board(vec![
            json!({"id": "m", "title": "Main", "status": "in_progress", "createdAt": "1", "main": true, "worktree": "/w/m"}),
            json!({"id": "t", "title": "Task", "status": "in_progress", "createdAt": "2", "parentId": "m", "tool": true, "worktree": "/w/t"}),
            json!({"id": "x", "title": "X", "status": "review", "createdAt": "3", "worktree": "/w/x"}),
            json!({"id": "d", "title": "Done", "status": "done", "createdAt": "4", "worktree": "/w/d"}),
            json!({"id": "r", "title": "Ready", "status": "ready", "createdAt": "5", "worktree": "/w/r"}),
            json!({"id": "f", "title": "Folder", "status": "in_progress", "createdAt": "6", "worktree": "/proj"}),
            json!({"id": "n", "title": "No copy", "status": "in_progress", "createdAt": "7"}),
            json!({"id": "k", "title": "Kid", "status": "in_progress", "createdAt": "8", "partOf": "x", "worktree": "/w/k"}),
        ]);
        let got: Vec<(String, String)> = active_copies(&l, Path::new("/proj")).into_iter().map(|c| (c.0, c.3)).collect();
        let mut got = got;
        got.sort();
        assert_eq!(got, [("k".into(), "x".into()), ("m".into(), "m".into()), ("x".into(), "x".into())]);
    }

    /// Two copies of one repo changing one file, end to end through git: the changed-file lists overlap.
    #[tokio::test]
    async fn changed_files_from_real_copies() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let g = |dir: &Path, args: &[&str]| {
            let ok = std::process::Command::new("git").args(args).current_dir(dir).output().unwrap().status.success();
            assert!(ok, "git {args:?}");
        };
        std::fs::create_dir_all(&repo).unwrap();
        g(&repo, &["init", "-q", "-b", "main"]);
        g(&repo, &["config", "user.email", "t@t"]);
        g(&repo, &["config", "user.name", "t"]);
        std::fs::write(repo.join("shared.txt"), "one\n").unwrap();
        std::fs::write(repo.join("other.txt"), "one\n").unwrap();
        g(&repo, &["add", "."]);
        g(&repo, &["commit", "-qm", "start"]);
        let (a, b) = (tmp.path().join("a"), tmp.path().join("b"));
        g(&repo, &["worktree", "add", "-q", "-b", "ta", a.to_str().unwrap()]);
        g(&repo, &["worktree", "add", "-q", "-b", "tb", b.to_str().unwrap()]);
        std::fs::write(a.join("shared.txt"), "a\n").unwrap();
        g(&a, &["commit", "-qam", "a"]);
        std::fs::write(b.join("shared.txt"), "b\n").unwrap();
        std::fs::write(b.join("new.txt"), "new\n").unwrap();
        let fa = diff::changed_files(&a, "main", None).await.unwrap();
        let fb = diff::changed_files(&b, "main", None).await.unwrap();
        assert_eq!(fa, ["shared.txt"]);
        assert_eq!(fb, ["new.txt", "shared.txt"]);
        let out = overlaps(&[CopyFiles { id: "a".into(), title: "A".into(), status: "in_progress".into(), family: "a".into(), files: fa, in_folder: false }, CopyFiles {
            id: "b".into(),
            title: "B".into(),
            status: "review".into(),
            family: "b".into(),
            files: fb,
            in_folder: false,
        }]);
        assert_eq!(out["a"]["others"][0]["files"], json!(["shared.txt"]));
        // The key moves with the working tree, not with edits to an already changed file's contents only.
        let k1 = diff::change_key(&b, "main", None).await.unwrap();
        std::fs::write(b.join("shared.txt"), "b2\n").unwrap();
        assert_eq!(diff::change_key(&b, "main", None).await.unwrap(), k1);
        std::fs::write(b.join("other.txt"), "b\n").unwrap();
        assert_ne!(diff::change_key(&b, "main", None).await.unwrap(), k1);
    }
}
