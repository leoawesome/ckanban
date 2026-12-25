//! Undo a run in a folder without version history (the file work is `git::run_undo`).
//!
//! - `undo_begin` (from `execute_once`, right before Claude starts): a run that edits the project folder in place
//!   (`Session::in_place`, the folder has no commits, and the run may change files: `rules::run_changes_files`) gets a
//!   snapshot on the blocking pool, at most `run_undo::LIMIT` long. It is listed in `State::undo_live` by folder, so a
//!   run starting while another one edits the same folder marks both as overlapping.
//! - `undo_end` (after Claude exits): the run's changes are recorded next to the snapshot and in the ticket's
//!   `run-undo.json` (the chat's card reads only that file: a handful of entries, `KEEP_IN_TICKET` at most), then old
//!   snapshots of the board are pruned in the background.
//! - `hand_in` (from `Git::copy_back`): a task's work copied into the folder gets the same, as an entry of its MAIN ticket
//!   named after the task (`task: {id, title}`, `run` 0, no size to review). All of it is one blocking step, and a copy
//!   that can't be made only means there is no Undo. Cut off by the board stopping in between: the files are in, the
//!   snapshot stays without an entry ("running") until it is pruned. Until then the same task's next hand-in gets no
//!   Undo (`run_undo::cut_off`): it would cover only the rest of the files.
//! - `run_undo_action` (`POST .../run-undo/:id/undo|redo`): refused while a run edits the folder; holds the folder
//!   (`hold_folder`, as turning version history on does) so nothing starts editing it meanwhile.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use serde_json::{Value, json};

use super::board::{RunError, RunLoop, now_iso};
use crate::git::ops::{HandIn, Handed};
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
    /// Whose work it is: (board, ticket).
    pub by: (String, String),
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

/// A message about a run, said about a task's work.
fn about_task(e: &str) -> String {
    e.replace("This run worked", "This task worked").replace("This run", "This task's work").replace("this run", "this task's work")
}

/// The task a hand-in's entry is named after (None: an ordinary run).
fn task_title(entry: &Value) -> Option<&str> {
    entry.get("task").map(|t| t.get("title").and_then(Value::as_str).unwrap_or(""))
}

/// A task's work being copied into the folder (`RunLoop::hand_in`). Its place in `undo_live` and, unless it was
/// recorded, its snapshot go when this is dropped.
struct TaskHandIn {
    me: Arc<RunLoop>,
    slug: String,
    main: String,
    task: Value,
    path: String,
    copy: PathBuf,
    dir: PathBuf,
    id: String,
    started_at: String,
    started: Instant,
    /// There is a snapshot nobody recorded yet.
    loose: bool,
}

impl Drop for TaskHandIn {
    fn drop(&mut self) {
        self.me.undo_unlist(&self.path, &self.id);
        if self.loose && run_undo::is_snapshot(&self.dir) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
}

impl HandIn for TaskHandIn {
    fn done(mut self: Box<Self>, files: &[Handed]) -> bool {
        if !self.loose || files.is_empty() {
            return false;
        }
        let overlapped = self.me.state.lock().undo_live.get(&self.path).is_some_and(|l| l.iter().any(|l| l.id == self.id && l.overlapped));
        let rec = match run_undo::finish_files(Path::new(&self.path), &self.dir, &self.copy, files, overlapped) {
            Ok(rec) if !rec.changes.is_empty() => rec,
            Ok(_) => return false,
            Err(e) => {
                eprintln!("[undo] {}/{}: no undo for the work of {}: {e}", self.slug, self.main, self.task["id"]);
                return false;
            }
        };
        let shown: Vec<Value> = rec.changes.iter().take(FILES_SHOWN).map(|c| json!({ "path": c.path, "change": c.change })).collect();
        let entry = json!({
            "id": self.id, "run": 0, "task": self.task, "startedAt": self.started_at, "endedAt": now_iso(),
            "durationMs": self.started.elapsed().as_millis() as u64, "overlapped": overlapped,
            "count": rec.changes.len(), "files": shown, "state": "ready",
        });
        if !self.me.undo_save_entry(&self.slug, &self.main, entry) {
            return false;
        }
        self.loose = false;
        self.me.undo_unlist(&self.path, &self.id);
        self.me.bus.emit_json(json!({ "type": "run-undo", "profile": self.slug, "id": self.main }));
        let (me, slug) = (self.me.clone(), self.slug.clone());
        // Removing an old copy may take a while: not while the task waits.
        self.me.rt.spawn_blocking(move || me.prune_snapshots(&slug));
        true
    }
}

impl RunLoop {
    /// Before a task's work in `copy` is copied into the board's folder (see the module docs). Blocking.
    pub fn hand_in(self: &Arc<Self>, slug: &str, main: &str, tool: &Value, copy: &Path) -> Option<Box<dyn HandIn>> {
        let text = |k: &str| tool.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let tool_id = text("id");
        let path = self.board_path(slug)?;
        let ms = ckanban_core::time::now_ms() as f64;
        let id = format!("{main}-t{}", ms as i64);
        let dir = run_undo::snapshots_dir(Path::new(&path), slug).join(&id);
        // Listed also when no copy can be made: Undo waits meanwhile, and a run working in the folder is marked.
        self.undo_list(&path, UndoLive { id: id.clone(), by: (slug.into(), tool_id.clone()), overlapped: false });
        let mut h = TaskHandIn {
            me: self.clone(),
            slug: slug.into(),
            main: main.into(),
            task: json!({ "id": tool_id, "title": text("title") }),
            path: path.clone(),
            copy: copy.to_path_buf(),
            dir: dir.clone(),
            id: id.clone(),
            started_at: now_iso(),
            started: Instant::now(),
            loose: false,
        };
        // Part of its files went in before the board was stopped: an Undo now would leave those and say all are back.
        if dir.parent().is_some_and(|root| run_undo::cut_off(root, &tool_id)) {
            eprintln!("[undo] {slug}/{main}: no snapshot before the work of {tool_id}: an earlier copy of it was cut off");
            return Some(Box::new(h));
        }
        let rec = Record { v: 1, id, board: slug.into(), ticket: main.into(), task: tool_id, run: 0.0, project: path.clone(), made_at: now_iso(), made_ms: ms, ..Default::default() };
        match run_undo::take(Path::new(&path), &dir, rec, Instant::now() + run_undo::LIMIT) {
            Ok(()) => h.loose = true,
            Err(e) => eprintln!("[undo] {slug}/{main}: no snapshot before the work of {}: {e}", h.task["id"]),
        }
        Some(Box::new(h))
    }

    /// Lists work in the folder at `path`; it and any other there now are marked as overlapping.
    fn undo_list(&self, path: &str, mut l: UndoLive) {
        let mut st = self.state.lock();
        let live = st.undo_live.entry(path.to_string()).or_default();
        l.overlapped = !live.is_empty();
        for o in live.iter_mut() {
            o.overlapped = true;
        }
        live.push(l);
    }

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
        self.undo_list(&path, UndoLive { id: snap_id.clone(), by: (slug.into(), id.into()), overlapped: false });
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

    /// Takes the run (or hand-in) out of `undo_live`; true when other work in the folder overlapped it.
    fn undo_unlist(&self, path: &str, id: &str) -> bool {
        let mut st = self.state.lock();
        let Some(live) = st.undo_live.get_mut(path) else { return false };
        let over = live.iter().find(|l| l.id == id).is_some_and(|l| l.overlapped);
        live.retain(|l| l.id != id);
        if live.is_empty() {
            st.undo_live.remove(path);
        }
        over
    }

    /// The run never started: its snapshot goes, nothing is recorded.
    pub(super) async fn undo_drop(&self, u: UndoRun) {
        self.undo_unlist(&u.path, &u.id);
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
        let overlapped = self.undo_unlist(&u.path, &u.id);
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

    /// False: it couldn't be saved.
    fn undo_write(&self, slug: &str, id: &str, runs: Vec<Value>) -> bool {
        let f = self.undo_file(slug, id);
        let tmp = f.with_extension(format!("json.tmp-{}", std::process::id()));
        let body = serde_json::to_vec(&json!({ "runs": runs })).unwrap_or_default();
        if let Err(e) = std::fs::write(&tmp, body).and_then(|_| std::fs::rename(&tmp, &f)) {
            let _ = std::fs::remove_file(&tmp);
            eprintln!("[undo] {slug}/{id}: couldn't save {}: {e}", f.display());
            return false;
        }
        true
    }

    /// Adds (or replaces, by id) one entry. Blocking.
    fn undo_save_entry(&self, slug: &str, id: &str, entry: Value) -> bool {
        let _g = UNDO_FILE.lock();
        let mut runs = self.undo_entries(slug, id);
        runs.retain(|r| r.get("id") != entry.get("id"));
        runs.push(entry);
        let skip = runs.len().saturating_sub(KEEP_IN_TICKET);
        self.undo_write(slug, id, runs.into_iter().skip(skip).collect())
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

    /// Why the folder can't be touched now: with only the asker's own reply in the way, what it can do about it.
    fn undo_in_the_way(&self, slug: &str, id: &str, path: &str, asker: Option<&(String, String)>, button: &str) -> RunError {
        let mut there = self.folder_editors(path);
        if self.is_running(slug, id) {
            there.push((slug.into(), id.into()));
        }
        there.extend(self.state.lock().undo_live.get(path).into_iter().flatten().map(|l| l.by.clone()));
        let Some(me) = asker.filter(|a| !there.is_empty() && there.iter().all(|t| t == *a)) else { return RunError::conflict(BUSY_MSG) };
        let chat = if (me.0.as_str(), me.1.as_str()) == (slug, id) { "this ticket's chat".to_string() } else { format!("the chat of {id}") };
        RunError::conflict(&format!("Only your own reply is in the way: it still counts as working in this folder. Ask the user to press \"{button}\" on the card in {chat} once your reply has ended."))
    }

    /// `POST .../run-undo/:undo_id/undo` (redo: `/redo`). `asker`: the board run that asks (None: the user). Blocking (a
    /// route's thread).
    pub fn run_undo_action(&self, slug: &str, id: &str, undo_id: &str, redo: bool, asker: Option<(String, String)>) -> Result<Value, RunError> {
        let not_found = || RunError { status: 404, message: "This run can't be undone any more.".into() };
        if !run_undo::valid_id(undo_id) {
            return Err(not_found());
        }
        let entry = self.undo_entries(slug, id).into_iter().find(|r| r.get("id").and_then(Value::as_str) == Some(undo_id)).ok_or_else(not_found)?;
        let task = task_title(&entry).map(str::to_string);
        // The words for a run, or for a task's work.
        let say = |m: &str| if task.is_some() { about_task(m) } else { m.to_string() };
        let path = self.board_path(slug).ok_or_else(not_found)?;
        let dir = run_undo::snapshots_dir(Path::new(&path), slug).join(undo_id);
        if !run_undo::is_snapshot(&dir) {
            return Err(RunError { status: 410, message: say("This run is too old to undo: the board keeps the last 10 runs for 14 days.") });
        }
        if self.is_running(slug, id) || self.state.lock().undo_live.contains_key(&path) || !self.folder_editors(&path).is_empty() {
            let button = if redo { "Redo" } else if task.is_some() { "Undo" } else { "Undo this run" };
            return Err(self.undo_in_the_way(slug, id, &path, asker.as_ref(), button));
        }
        if !self.state.lock().undo_busy.insert(undo_id.to_string()) {
            return Err(RunError::conflict(&say("This run is being undone right now.")));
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
        let mut out = out.map_err(|m| RunError { status: 409, message: say(&m) })?;
        for k in out.kept.iter_mut() {
            k.why = say(&k.why);
        }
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
        let files = format!("{n} file{}", if n == 1 { "" } else { "s" });
        let left = if out.kept.is_empty() { String::new() } else { format!(", {} left as they are now", out.kept.len()) };
        self.note(slug, id, &match (&task, redo) {
            (Some(title), false) => format!("Undid the work of the task \"{title}\": {files} put back{left}."),
            (Some(title), true) => format!("Brought back the work of the task \"{title}\": {files}{left}."),
            (None, _) => format!("{} run {}: {files} {}{left}.", if redo { "Redid" } else { "Undid" }, e.get("run").and_then(Value::as_f64).unwrap_or(0.0) as i64, if redo { "brought back" } else { "put back" }),
        });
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
