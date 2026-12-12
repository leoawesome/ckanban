//! Undo a run in a folder without version history (the file work is `git::run_undo`).
//!
//! - `undo_begin` (from `execute_once`, right before Claude starts): a run that edits the project folder in place
//!   (`Session::in_place`, the folder has no commits, and the run may change files: `rules::run_changes_files`) gets a
//!   snapshot on the blocking pool, at most `run_undo::LIMIT` long. It is listed in `State::undo_live` by folder, so a
//!   run starting while another one edits the same folder marks both as overlapping.
//! - `undo_end` (after Claude exits): the run's changes are recorded next to the snapshot and in the ticket's
//!   `run-undo.json` (the chat's card reads only that file: a handful of entries, `KEEP_IN_TICKET` at most), then old
//!   snapshots of the board are pruned in the background.
//! - `run_undo_action` (`POST .../run-undo/:id/undo|redo`): refused while a run edits the folder; holds the folder
//!   (`hold_folder`, as turning version history on does) so nothing starts editing it meanwhile.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use serde_json::{Value, json};

use super::board::{RunError, RunLoop, now_iso};
use crate::git::repo::RepoKind;
use crate::git::run_undo::{self, Record};

/// Entries kept in a ticket's `run-undo.json` (older ones can't be undone anyway: at most 10 snapshots per folder).
const KEEP_IN_TICKET: usize = 20;
/// File names kept per entry for the card (the count is kept whole).
const FILES_SHOWN: usize = 100;
pub const FILE: &str = "run-undo.json";
const BUSY_MSG: &str = "A ticket is changing files in this folder right now. Try again once it has finished.";

/// One live run's snapshot (`State::undo_live`).
#[derive(Debug, Clone)]
pub struct UndoLive {
    pub id: String,
    pub overlapped: bool,
}

/// What `undo_begin` hands to `undo_end`.
pub struct UndoRun {
    pub slug: String,
    pub ticket: String,
    pub run: f64,
    pub path: String,
    pub dir: PathBuf,
    pub id: String,
    pub started_at: String,
    pub started: Instant,
    /// Why there is no snapshot (plain words); None: there is one.
    pub why: Option<String>,
}

/// Why the run can't be undone, from the snapshot's error.
fn plain_why(e: &str) -> String {
    if e.contains("instant copies") {
        "This run can't be undone: the board can only save quick copies of folders on this Mac's own drive.".into()
    } else if e.contains("too big") {
        "This run can't be undone: the project folder is too big to save a copy of quickly.".into()
    } else {
        "This run can't be undone: the board couldn't save a copy of the folder before it started.".into()
    }
}

impl RunLoop {
    /// Takes the snapshot before an in-place run; None when the run doesn't edit a plain folder in place.
    pub(super) async fn undo_begin(&self, slug: &str, id: &str, run_no: f64, in_place: bool, repo: RepoKind, refine: bool) -> Option<UndoRun> {
        let t = self.get(slug, id)?;
        if !in_place || !matches!(repo, RepoKind::Plain | RepoKind::Empty) || !crate::prompts::rules::run_changes_files(false, t.tool, refine) {
            return None;
        }
        let path = self.board_path(slug)?;
        let ms = ckanban_core::time::now_ms() as f64;
        let snap_id = format!("{id}-r{}-{}", run_no as i64, ms as i64);
        let dir = run_undo::snapshots_dir(Path::new(&path), slug).join(&snap_id);
        {
            let mut st = self.state.lock();
            let live = st.undo_live.entry(path.clone()).or_default();
            let others = !live.is_empty();
            for l in live.iter_mut() {
                l.overlapped = true;
            }
            live.push(UndoLive { id: snap_id.clone(), overlapped: others });
        }
        let rec = Record { v: 1, id: snap_id.clone(), board: slug.into(), ticket: id.into(), run: run_no, project: path.clone(), made_at: now_iso(), made_ms: ms, ..Default::default() };
        let (p, d) = (PathBuf::from(&path), dir.clone());
        let deadline = Instant::now() + run_undo::LIMIT;
        let took = tokio::task::spawn_blocking(move || run_undo::take(&p, &d, rec, deadline)).await.unwrap_or_else(|e| Err(e.to_string()));
        let why = took.err().map(|e| {
            eprintln!("[undo] {slug}/{id}: no snapshot before run {run_no}: {e}");
            plain_why(&e)
        });
        Some(UndoRun { slug: slug.into(), ticket: id.into(), run: run_no, path, dir, id: snap_id, started_at: now_iso(), started: Instant::now(), why })
    }

    /// Takes the run out of `undo_live`; true when another in-place run overlapped it.
    fn undo_unlist(&self, u: &UndoRun) -> bool {
        let mut st = self.state.lock();
        let Some(live) = st.undo_live.get_mut(&u.path) else { return false };
        let over = live.iter().find(|l| l.id == u.id).is_some_and(|l| l.overlapped);
        live.retain(|l| l.id != u.id);
        if live.is_empty() {
            st.undo_live.remove(&u.path);
        }
        over
    }

    /// The run never started: its snapshot goes, nothing is recorded.
    pub(super) async fn undo_drop(&self, u: UndoRun) {
        self.undo_unlist(&u);
        if u.why.is_none() {
            let d = u.dir.clone();
            let _ = tokio::task::spawn_blocking(move || {
                if run_undo::is_snapshot(&d) {
                    let _ = std::fs::remove_dir_all(&d);
                }
            })
            .await;
        }
    }

    /// After the run: records what it changed (`events`: its output, for the time and cost it reported), then prunes.
    pub(super) async fn undo_end(self: &Arc<Self>, u: UndoRun, events: &[Value]) {
        let overlapped = self.undo_unlist(&u);
        let result = events.iter().rev().find(|e| e.get("type").and_then(Value::as_str) == Some("result"));
        let duration = result.and_then(|r| r.get("duration_ms")).and_then(Value::as_f64).unwrap_or(u.started.elapsed().as_millis() as f64);
        let cost = result.and_then(|r| r.get("total_cost_usd")).and_then(Value::as_f64);
        let me = self.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let mut entry = json!({
                "id": u.id, "run": u.run, "startedAt": u.started_at, "endedAt": now_iso(), "durationMs": duration.round(),
                "overlapped": overlapped,
            });
            if let Some(c) = cost {
                entry["costUsd"] = json!(c);
            }
            match &u.why {
                Some(why) => {
                    entry["state"] = json!("unavailable");
                    entry["why"] = json!(why);
                }
                None => match run_undo::finish(Path::new(&u.path), &u.dir, overlapped) {
                    Ok(rec) => {
                        let files: Vec<Value> = rec.changes.iter().take(FILES_SHOWN).map(|c| json!({ "path": c.path, "change": c.change })).collect();
                        entry["count"] = json!(rec.changes.len());
                        // Its size to review (the card's warning adds up the ticket's runs not undone).
                        let paths: Vec<String> = rec.changes.iter().map(|c| c.path.clone()).collect();
                        let (lines, n) = crate::git::review_size::plain_run(Path::new(&u.path), &u.dir.join("before"), &paths);
                        entry["lines"] = json!(lines);
                        entry["reviewFiles"] = json!(n);
                        entry["files"] = Value::Array(files);
                        entry["state"] = json!("ready");
                        // Nothing to undo: the snapshot isn't kept.
                        if rec.changes.is_empty() {
                            let _ = std::fs::remove_dir_all(&u.dir);
                            entry["state"] = json!("nothing");
                        }
                    }
                    Err(e) => {
                        eprintln!("[undo] {}/{}: couldn't record run {}: {e}", u.slug, u.ticket, u.run);
                        let _ = std::fs::remove_dir_all(&u.dir);
                        entry["state"] = json!("unavailable");
                        entry["why"] = json!("This run can't be undone: the board couldn't compare the folder after it.");
                    }
                },
            }
            me.undo_save_entry(&u.slug, &u.ticket, entry);
            me.prune_snapshots(&u.slug);
        })
        .await;
    }

    fn undo_file(&self, slug: &str, id: &str) -> PathBuf {
        self.tickets.ticket_dir(slug, id).join(FILE)
    }

    /// The ticket's entries, oldest first. Blocking (one small file).
    fn undo_entries(&self, slug: &str, id: &str) -> Vec<Value> {
        std::fs::read(self.undo_file(slug, id)).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| v.get("runs").cloned()).and_then(|v| v.as_array().cloned()).unwrap_or_default()
    }

    fn undo_write(&self, slug: &str, id: &str, runs: Vec<Value>) {
        let f = self.undo_file(slug, id);
        let tmp = f.with_extension(format!("json.tmp-{}", std::process::id()));
        let body = serde_json::to_vec(&json!({ "runs": runs })).unwrap_or_default();
        if let Err(e) = std::fs::write(&tmp, body).and_then(|_| std::fs::rename(&tmp, &f)) {
            let _ = std::fs::remove_file(&tmp);
            eprintln!("[undo] {slug}/{id}: couldn't save {}: {e}", f.display());
        }
    }

    /// Adds (or replaces, by id) one entry. Blocking.
    fn undo_save_entry(&self, slug: &str, id: &str, entry: Value) {
        let _g = UNDO_FILE.lock();
        let mut runs = self.undo_entries(slug, id);
        runs.retain(|r| r.get("id") != entry.get("id"));
        runs.push(entry);
        let skip = runs.len().saturating_sub(KEEP_IN_TICKET);
        self.undo_write(slug, id, runs.into_iter().skip(skip).collect());
    }

    /// The size to review of a ticket's runs in a folder without version history: (lines, files) of its runs that
    /// weren't undone. Blocking (one small file). Only the newest `KEEP_IN_TICKET` runs are kept, so a ticket with
    /// more runs than that counts only those (fine: a change that big was over the limit long before).
    pub(super) fn plain_review_size(&self, slug: &str, id: &str) -> (u64, u64) {
        self.undo_entries(slug, id)
            .iter()
            .filter(|r| r.get("state").and_then(Value::as_str) != Some("undone"))
            .fold((0, 0), |(l, f), r| {
                let n = |k: &str| r.get(k).and_then(Value::as_u64).unwrap_or(0);
                (l + n("lines"), f + n("reviewFiles"))
            })
    }

    /// `GET .../run-undo`: the ticket's runs with their undo state, oldest first. "expired": its snapshot was pruned.
    /// Blocking: one small file and a look at each entry's folder (at most `KEEP_IN_TICKET`).
    pub fn run_undo_list(&self, slug: &str, id: &str) -> Value {
        let path = self.board_path(slug);
        let runs: Vec<Value> = self
            .undo_entries(slug, id)
            .into_iter()
            .map(|mut r| {
                let st = r.get("state").and_then(Value::as_str).unwrap_or("");
                if matches!(st, "ready" | "undone") {
                    let sid = r.get("id").and_then(Value::as_str).unwrap_or("");
                    let there = path.as_ref().is_some_and(|p| run_undo::valid_id(sid) && run_undo::is_snapshot(&run_undo::snapshots_dir(Path::new(p), slug).join(sid)));
                    if !there {
                        r["state"] = json!("expired");
                    }
                }
                r
            })
            .collect();
        json!({ "runs": runs })
    }

    /// `POST .../run-undo/:undo_id/undo` (redo: `/redo`). Blocking (a route's thread).
    pub fn run_undo_action(&self, slug: &str, id: &str, undo_id: &str, redo: bool) -> Result<Value, RunError> {
        let not_found = || RunError { status: 404, message: "This run can't be undone any more.".into() };
        if !run_undo::valid_id(undo_id) {
            return Err(not_found());
        }
        let entry = self.undo_entries(slug, id).into_iter().find(|r| r.get("id").and_then(Value::as_str) == Some(undo_id)).ok_or_else(not_found)?;
        let path = self.board_path(slug).ok_or_else(not_found)?;
        let dir = run_undo::snapshots_dir(Path::new(&path), slug).join(undo_id);
        if !run_undo::is_snapshot(&dir) {
            return Err(RunError { status: 410, message: "This run is too old to undo: the board keeps the last 10 runs for 14 days.".into() });
        }
        if self.is_running(slug, id) || self.state.lock().undo_live.contains_key(&path) || !self.folder_editors(&path).is_empty() {
            return Err(RunError::conflict(BUSY_MSG));
        }
        if !self.state.lock().undo_busy.insert(undo_id.to_string()) {
            return Err(RunError::conflict("This run is being undone right now."));
        }
        if !self.hold_folder(&path) {
            self.state.lock().undo_busy.remove(undo_id);
            return Err(RunError::conflict("The board is busy with this folder right now. Try again in a moment."));
        }
        // Looked at again with the folder held: a run that started meanwhile wins.
        let busy = self.state.lock().undo_live.contains_key(&path) || !self.folder_editors(&path).is_empty();
        let out = if busy {
            Err(BUSY_MSG.to_string())
        } else if redo {
            run_undo::redo(Path::new(&path), &dir)
        } else {
            run_undo::undo(Path::new(&path), &dir)
        };
        self.state.lock().undo_busy.remove(undo_id);
        self.release_folder(&path);
        let out = out.map_err(|m| RunError { status: 409, message: m })?;
        let mut e = entry;
        e["state"] = json!(if redo { "redone" } else { "undone" });
        e["kept"] = serde_json::to_value(&out.kept).unwrap_or(json!([]));
        e["done"] = json!(out.done.len());
        e[if redo { "redoneAt" } else { "undoneAt" }] = json!(now_iso());
        {
            let _g = UNDO_FILE.lock();
            let mut runs = self.undo_entries(slug, id);
            for r in runs.iter_mut() {
                if r.get("id").and_then(Value::as_str) == Some(undo_id) {
                    *r = e.clone();
                }
            }
            self.undo_write(slug, id, runs);
        }
        let n = out.done.len();
        let what = if redo { "Redid" } else { "Undid" };
        self.note(slug, id, &format!("{what} run {}: {n} file{} {}{}.", e.get("run").and_then(Value::as_f64).unwrap_or(0.0) as i64, if n == 1 { "" } else { "s" }, if redo { "brought back" } else { "put back" }, if out.kept.is_empty() { String::new() } else { format!(", {} left as they are now", out.kept.len()) }));
        self.remeasure_plain(slug, id);
        self.bus.emit_json(json!({ "type": "run-undo", "profile": slug, "id": id }));
        Ok(json!({ "run": e, "done": out.done, "kept": out.kept }))
    }

    /// Removes the board's snapshots beyond the newest 10 or older than 14 days (report-only when background deletes
    /// are off). Blocking: one folder of a handful of entries.
    pub fn prune_snapshots(&self, slug: &str) {
        let Some(path) = self.board_path(slug) else { return };
        let root = run_undo::snapshots_dir(Path::new(&path), slug);
        let busy: HashSet<String> = {
            let st = self.state.lock();
            st.undo_busy.iter().cloned().chain(st.undo_live.values().flatten().map(|l| l.id.clone())).collect()
        };
        for dir in run_undo::to_prune(&root, ckanban_core::time::now_ms() as f64, &busy) {
            if !crate::dryrun::deletes_on() {
                let mut m = serde_json::Map::new();
                m.insert("profile".into(), json!(slug));
                m.insert("path".into(), json!(dir.to_string_lossy()));
                m.insert("action".into(), json!("remove"));
                crate::dryrun::report(&self.root, "run-undo-prune", m);
                continue;
            }
            if run_undo::is_snapshot(&dir)
                && let Err(e) = std::fs::remove_dir_all(&dir)
            {
                eprintln!("[undo] {slug}: couldn't remove {}: {e}", dir.display());
            }
        }
    }

    /// At daemon start: every board's old snapshots, in the background.
    pub fn prune_all_snapshots(self: &Arc<Self>) {
        let me = self.clone();
        self.rt.spawn_blocking(move || {
            for slug in me.boards() {
                me.prune_snapshots(&slug);
            }
        });
    }
}

/// One writer of a ticket's `run-undo.json` at a time (a few ms each).
static UNDO_FILE: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
