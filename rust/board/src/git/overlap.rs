//! "Same files as N tickets", for boards that edit one shared folder (no version history, or tickets working in the
//! project folder): two runs editing the board's folder in place at the same time (`RunControl::folder_editors`) can
//! write over each other's change, so each card warns when another such run has edited the same files. Copies of the
//! folder are left out: the AI fits overlapping changes together when it lands them, so no git runs here.
//!
//! How: a background task (`start`) looks once a minute and a few seconds after a run ends (`kick`), at most one pass
//! every `MIN_GAP`. Each run is compared by the files its current run has edited so far (its run log's Edit/Write
//! calls, `ActivityDigest::current_run_edits`, read only from where the last pass stopped). Every such run counts on
//! its own, tasks of one feature included: they all write into one folder. Entries carry `inFolder: true`. Only while
//! both runs are going: when a run ends, the next pass drops it. The result is kept in memory (`same_files`, read by
//! every ticket view as `sameFiles`); a card whose value changed gets a `ticket.updated`. No lock is held across a
//! file read.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use parking_lot::RwLock;
use serde_json::{Value, json};
use tokio::sync::Notify;

use crate::api::RunControl;
use crate::runs::activity_digest::ActivityDigests;

/// How often the runs in a shared folder are looked at.
pub const EVERY: Duration = Duration::from_secs(60);
/// The shortest time between two passes (run ends can come in bursts).
pub const MIN_GAP: Duration = Duration::from_secs(10);
/// How long after a run ends the pass starts (the card's move settles).
const AFTER_RUN: Duration = Duration::from_secs(3);
/// Shared files named per other ticket; the rest is counted (`moreFiles`).
pub const SHOWN_FILES: usize = 8;

/// A run editing the shared folder now: its card and the files it has edited.
#[derive(Debug, Clone)]
pub struct RunFiles {
    pub id: String,
    pub title: String,
    pub status: String,
    pub files: Vec<String>,
}

/// Each run that shares a file with another run: `{others: [{id, title, status, files, moreFiles, inFolder: true}]}`,
/// the others in the order given, their shared files sorted (the first `SHOWN_FILES`). Runs sharing nothing are left
/// out.
pub fn overlaps(runs: &[RunFiles]) -> HashMap<String, Value> {
    let sets: Vec<HashSet<&str>> = runs.iter().map(|c| c.files.iter().map(String::as_str).collect()).collect();
    let mut out: HashMap<String, Vec<Value>> = HashMap::new();
    for (i, a) in runs.iter().enumerate() {
        for (j, b) in runs.iter().enumerate() {
            if i == j || a.id == b.id {
                continue;
            }
            let mut shared: Vec<&str> = sets[i].intersection(&sets[j]).copied().collect();
            if shared.is_empty() {
                continue;
            }
            shared.sort_unstable();
            let more = shared.len().saturating_sub(SHOWN_FILES);
            shared.truncate(SHOWN_FILES);
            out.entry(a.id.clone()).or_default().push(json!({ "id": b.id, "title": b.title, "status": b.status, "files": shared, "moreFiles": more, "inFolder": true }));
        }
    }
    out.into_iter().map(|(id, others)| (id, json!({ "others": others }))).collect()
}

/// Board slug -> ticket id -> its `sameFiles`. Read by every view, written by the pass; never held across a file read.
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

/// The background pass, stopped with the core.
pub fn start(core: &Arc<crate::core::Core>) {
    let (tickets, root, runs) = (core.tickets.clone(), core.root.clone(), core.services.runs.clone());
    let task = tokio::spawn(async move {
        let digests = ActivityDigests::new();
        loop {
            pass(&tickets, &root, &runs, &digests).await;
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

async fn pass(tickets: &Arc<crate::tickets::writer::Tickets>, root: &Path, runs: &Arc<dyn RunControl>, digests: &Arc<ActivityDigests>) {
    let r = root.to_path_buf();
    let profiles = tokio::task::spawn_blocking(move || ckanban_core::DataDir::new(r).list_profiles().unwrap_or_default())
        .await
        .unwrap_or_default();
    let mut boards: HashSet<String> = HashSet::new();
    for p in profiles {
        let rec = &p.record.0;
        let Some(slug) = rec.get("slug").and_then(Value::as_str).map(str::to_string) else { continue };
        let project = rec.get("path").and_then(Value::as_str).map(std::path::PathBuf::from).unwrap_or_default();
        boards.insert(slug.clone());
        let (t, r, d, sl) = (tickets.clone(), runs.clone(), digests.clone(), slug.clone());
        let in_folder = tokio::task::spawn_blocking(move || folder_runs(&t, r.as_ref(), &d, &sl, &project)).await.unwrap_or_default();
        publish(tickets, &slug, overlaps(&in_folder)).await;
    }
    // Boards gone leave the store.
    let gone: Vec<String> = STORE.read().keys().filter(|k| !boards.contains(*k)).cloned().collect();
    for slug in gone {
        publish(tickets, &slug, HashMap::new()).await;
        STORE.write().remove(&slug);
    }
}

/// The runs editing the board's folder in place now, each with the files its current run has edited (relative to the
/// folder; files outside it left out). Blocking: reads the new part of each run's log. Fewer than two runs: none.
fn folder_runs(tickets: &crate::tickets::writer::Tickets, runs: &dyn RunControl, digests: &ActivityDigests, slug: &str, project: &Path) -> Vec<RunFiles> {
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
            Some(RunFiles { id, title: t.title.clone(), status: t.status.clone(), files })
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

    fn run(id: &str, files: &[&str]) -> RunFiles {
        RunFiles { id: id.into(), title: id.to_uppercase(), status: "in_progress".into(), files: files.iter().map(|f| f.to_string()).collect() }
    }

    #[test]
    fn runs_in_one_folder_sharing_files_see_each_other() {
        let out = overlaps(&[run("a", &["src/x.rs", "src/y.rs", "README.md"]), run("b", &["src/y.rs", "src/x.rs"]), run("c", &["docs/z.md"])]);
        assert!(!out.contains_key("c"));
        assert_eq!(out["a"], json!({ "others": [{ "id": "b", "title": "B", "status": "in_progress", "files": ["src/x.rs", "src/y.rs"], "moreFiles": 0, "inFolder": true }] }));
        assert_eq!(out["b"]["others"][0]["id"], json!("a"));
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
        let out = overlaps(&[run("a", &refs), run("b", &refs)]);
        assert_eq!(out["a"]["others"][0]["files"].as_array().unwrap().len(), SHOWN_FILES);
        assert_eq!(out["a"]["others"][0]["moreFiles"], json!(3));
    }
}
