//! Undo a run in a folder without version history: the file work (blocking). The run loop calls it
//! (`runloop/undo.rs`); everything here runs on `spawn_blocking` or a route's blocking thread, never under a lock.
//!
//! - Before a run that edits the project folder in place (`take`): every file the board looks at (`folder_copy::walk`:
//!   packages, build output, version-control folders and Python environments skipped) is cloned one by one with
//!   `clone::clone_file` into `<project's parent>/.ckanban-snapshots/<board>/<id>/before/`, and each one's size,
//!   change time and kind is noted in the marker file `.ckanban-run-undo.json`. APFS clones only: a disk that can't
//!   (another drive, not APFS) or a folder too big to clone within the time limit gets no snapshot, never a byte copy.
//! - At the run's end (`finish`): the folder is compared with what was noted; files added, changed or deleted are kept
//!   with each one's state after the run (size, change time, content hash).
//! - A task's work copied into the folder (`folder_copy::copy_back`) gets the same: `take` right before, then
//!   `finish_files`, which keeps only the files that were copied in.
//! - `undo`: every file the run changed or deleted goes back and every file it added goes, unless the file is
//!   different now from its after-run state (it stays, and is listed). The current versions are cloned into `redo/`
//!   first, so one `redo` can put them back (by the same rule). Writes go to a temporary name and are renamed into
//!   place, and each file is looked at again right before (`folder_copy::write_into`).
//! - `prune`: at most `KEEP` snapshots per board folder, none older than `MAX_AGE_MS`; only folders with the marker.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::{Deserialize, Serialize};

use super::clone;
use super::folder_copy::{St, ctime, safe_rel, same_content, stat, version_of, walk, write_into};
use super::ops::Handed;

/// The marker and record inside each snapshot folder: a folder without it is never removed by `prune`.
pub const MARKER: &str = ".ckanban-run-undo.json";
/// Snapshots kept per board folder.
pub const KEEP: usize = 10;
/// Snapshots older than this go.
pub const MAX_AGE_MS: f64 = 14.0 * 24.0 * 3600.0 * 1000.0;
/// How long the snapshot may hold up a run's start.
pub const LIMIT: std::time::Duration = std::time::Duration::from_secs(3);

/// A file's state at a moment: size, modification time, kind and permissions, its change time, and its content hash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Fp {
    pub st: St,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub c: Option<i64>,
    pub h: String,
}

fn fp(p: &Path) -> Option<Fp> {
    let st = stat(p).filter(|s| s.2 != 2)?;
    Some(Fp { st, c: ctime(p), h: version_of(p, Some(st)) })
}

/// The file at `p` is (still) in the state `want` (None: not there). Size, times and kind first; the hash only when
/// they differ (a touch that kept the content counts as the same).
fn is_state(p: &Path, want: Option<&Fp>) -> bool {
    let cur = stat(p);
    match (want, cur) {
        (None, None) => true,
        (Some(w), Some(c)) if c.2 == w.st.2 => (c == w.st && ctime(p) == w.c) || version_of(p, Some(c)) == w.h,
        _ => false,
    }
}

/// One file the run added, changed or deleted.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Change {
    pub path: String,
    /// "added", "changed" or "deleted".
    pub change: String,
    /// The file after the run (None: the run deleted it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<Fp>,
    /// Undo put this file back (redo looks only at these).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub restored: bool,
    /// Its state right after the undo (None: undo removed the file the run added).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undone: Option<Fp>,
}

/// A file undo or redo left as it is now, and why (plain words).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Kept {
    pub path: String,
    pub why: String,
}

/// The snapshot's record (the marker file).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Record {
    pub v: u32,
    pub id: String,
    pub board: String,
    pub ticket: String,
    pub run: f64,
    pub project: String,
    /// The task whose work is copied in ("": an ordinary run).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub task: String,
    #[serde(rename = "madeAt")]
    pub made_at: String,
    #[serde(rename = "madeMs", default)]
    pub made_ms: f64,
    /// "taking", "running" (snapshot made, run going), "ready", "undoing" (cut off: a retry finishes it), "undone",
    /// "redoing" or "redone".
    pub state: String,
    #[serde(default)]
    pub overlapped: bool,
    /// What the folder looked like before the run (dropped at its end).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub before: BTreeMap<String, (St, Option<i64>)>,
    #[serde(default)]
    pub changes: Vec<Change>,
    #[serde(default)]
    pub kept: Vec<Kept>,
}

pub fn snapshots_dir(project: &Path, board: &str) -> PathBuf {
    project.parent().unwrap_or(Path::new("/")).join(".ckanban-snapshots").join(board)
}

/// A snapshot's id is a plain folder name (from the routes: never a path).
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() < 120 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') && !id.starts_with('-')
}

fn save(dir: &Path, rec: &Record) -> Result<(), String> {
    let body = serde_json::to_vec(rec).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{MARKER}.tmp-{}", std::process::id()));
    let write = || -> std::io::Result<()> {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(&body)?;
        f.sync_all()?;
        fs::rename(&tmp, dir.join(MARKER))
    };
    write().map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("couldn't save the run's record: {e}")
    })
}

pub fn load(dir: &Path) -> Result<Record, String> {
    let text = fs::read(dir.join(MARKER)).map_err(|_| "This run can't be undone any more: its saved copy is gone.".to_string())?;
    serde_json::from_slice(&text).map_err(|_| "This run can't be undone: its saved record is damaged.".to_string())
}

/// The snapshot folder is one `take` made (has the marker).
pub fn is_snapshot(dir: &Path) -> bool {
    fs::symlink_metadata(dir.join(MARKER)).is_ok_and(|m| m.is_file())
}

/// The board was stopped while an earlier copy of this task's work went into the folder: some of its files are in, and
/// a new snapshot would take them for what was there before. Blocking (`root` holds a handful, see `prune`).
pub fn cut_off(root: &Path, task: &str) -> bool {
    let Ok(rd) = fs::read_dir(root) else { return false };
    !task.is_empty() && rd.flatten().map(|e| e.path()).filter(|p| is_snapshot(p)).any(|p| load(&p).is_ok_and(|r| r.task == task && r.state == "running"))
}

/// Takes the snapshot of `project` into `dir` (must not exist) before a run. Err: a plain reason the run can't be
/// undone; nothing is left at `dir` then. `deadline`: past it the snapshot is given up. Blocking.
pub fn take(project: &Path, dir: &Path, mut rec: Record, deadline: Instant) -> Result<(), String> {
    if fs::symlink_metadata(dir).is_ok() {
        return Err("a saved copy with this name already exists".into());
    }
    fs::create_dir_all(dir).map_err(|e| format!("couldn't make room for a copy next to the project folder ({e})"))?;
    rec.state = "taking".into();
    let made = (|| {
        // The marker first: a cut-off snapshot is still recognised (and pruned) as the board's own.
        save(dir, &rec)?;
        let (files, _) = walk(project);
        let before_dir = dir.join("before");
        fs::create_dir(&before_dir).map_err(|e| e.to_string())?;
        let mut made_dirs: HashSet<String> = HashSet::new();
        let mut before = BTreeMap::new();
        for (i, (rel, st)) in files.into_iter().enumerate() {
            if i % 64 == 0 && Instant::now() > deadline {
                return Err("the project folder is too big to save a copy of quickly".to_string());
            }
            if !safe_rel(&rel) {
                continue;
            }
            if let Some((parent, _)) = rel.rsplit_once('/')
                && made_dirs.insert(parent.to_string())
            {
                fs::create_dir_all(before_dir.join(parent)).map_err(|e| e.to_string())?;
            }
            let pc = ctime(&project.join(&rel));
            match clone::clone_file(&project.join(&rel), &before_dir.join(&rel)) {
                Ok(()) => {
                    before.insert(rel, (st, pc));
                }
                // Gone since the walk: it wasn't there when the run started either.
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) if matches!(e.raw_os_error(), Some(libc::ENOTSUP) | Some(libc::EXDEV)) => {
                    return Err("the board can't make instant copies on this drive".to_string());
                }
                Err(e) => return Err(format!("couldn't save a copy of {rel} ({e})")),
            }
        }
        rec.before = before;
        rec.state = "running".into();
        save(dir, &rec)
    })();
    if made.is_err() {
        let _ = fs::remove_dir_all(dir);
    }
    made
}

/// At the run's end: compares the folder with the snapshot and keeps what the run added, changed or deleted. Blocking.
pub fn finish(project: &Path, dir: &Path, overlapped: bool) -> Result<Record, String> {
    let rec = load(dir)?;
    if rec.state != "running" {
        return Err("this snapshot isn't waiting for its run's end".into());
    }
    let (now, _) = walk(project);
    let before_dir = dir.join("before");
    let keys: BTreeSet<&String> = rec.before.keys().chain(now.keys()).collect();
    let mut changes = Vec::new();
    for rel in keys {
        let b = rec.before.get(rel);
        let n = now.get(rel).copied();
        let (pp, bp) = (project.join(rel), before_dir.join(rel));
        let change = match (b, n) {
            (None, None) => continue,
            (None, Some(_)) => "added",
            (Some(_), None) => "deleted",
            (Some((bst, bc)), Some(nst)) => {
                if *bst == nst && *bc == ctime(&pp) {
                    continue;
                }
                let same = bst.2 == nst.2 && bst.3 == nst.3 && same_content(&bp, stat(&bp), &pp, Some(nst));
                if same {
                    continue;
                }
                "changed"
            }
        };
        let after = if change == "deleted" { None } else { fp(&pp) };
        // Gone (or turned into a folder) while looking: a deleted file then, or nothing when it was new.
        let change = match (&after, b) {
            (None, None) => continue,
            (None, Some(_)) => "deleted",
            _ => change,
        };
        changes.push(Change { path: rel.clone(), change: change.into(), after, restored: false, undone: None });
    }
    ready(dir, rec, changes, overlapped)
}

fn ready(dir: &Path, mut rec: Record, changes: Vec<Change>, overlapped: bool) -> Result<Record, String> {
    rec.before.clear();
    rec.changes = changes;
    rec.overlapped = overlapped;
    rec.state = "ready".into();
    save(dir, &rec)?;
    Ok(rec)
}

/// After a task's work was copied from `copy` into the folder: keeps exactly the files that were copied in (`handed`),
/// so what anybody else changed meanwhile is never undone with them. Err when the snapshot doesn't hold a file as it
/// was right before (undoing would bring back something else). Blocking.
pub fn finish_files(project: &Path, dir: &Path, copy: &Path, handed: &[Handed], overlapped: bool) -> Result<Record, String> {
    let rec = load(dir)?;
    if rec.state != "running" {
        return Err("this snapshot isn't waiting for its files".into());
    }
    let before_dir = dir.join("before");
    let mut changes = Vec::new();
    for h in handed {
        let (pp, bp, cp) = (project.join(&h.rel), before_dir.join(&h.rel), copy.join(&h.rel));
        if h.before.is_some() && rec.before.get(&h.rel).map(|b| b.0) != h.before {
            return Err(format!("{} changed while the copy was made", h.rel));
        }
        let after = if h.there {
            let cst = stat(&cp).filter(|s| s.2 != 2).ok_or_else(|| format!("the task's {} is gone", h.rel))?;
            if h.before.is_some_and(|b| b.2 == cst.2 && b.3 == cst.3) && same_content(&bp, stat(&bp), &cp, Some(cst)) {
                continue;
            }
            // Written again since it was copied in: kept as the task's version, so undo leaves the newer one alone.
            let task = Fp { st: cst, c: None, h: version_of(&cp, Some(cst)) };
            Some(fp(&pp).filter(|now| now.st.2 == cst.2 && now.h == task.h).unwrap_or(task))
        } else {
            None
        };
        let change = match (h.before, h.there) {
            (None, _) => "added",
            (Some(_), true) => "changed",
            (Some(_), false) => "deleted",
        };
        changes.push(Change { path: h.rel.clone(), change: change.into(), after, restored: false, undone: None });
    }
    changes.sort_by(|a, b| a.path.cmp(&b.path));
    ready(dir, rec, changes, overlapped)
}

/// What an undo or redo did.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub struct Outcome {
    pub done: Vec<String>,
    pub kept: Vec<Kept>,
}

const CHANGED_SINCE: &str = "it changed again after this run, so it was left as it is now";
const CHANGED_SINCE_UNDO: &str = "it changed again after the undo, so it was left as it is now";
const LINKED: &str = "a folder on its path is now a link, so the board didn't touch it";
const MOVED: &str = "it changed while the board was putting files back, so it was left as it is now";

/// Removes the file at `p` if it is still `expect`; then its folders that became empty and aren't folders in `keep_root`
/// (the version going back). Ok(false) when it changed meanwhile.
fn remove_if(p: &Path, expect: Option<St>, rel: &str, project: &Path, keep_root: Option<&Path>) -> std::io::Result<bool> {
    if stat(p) != expect {
        return Ok(false);
    }
    match fs::remove_file(p) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(true),
        Err(e) => return Err(e),
    }
    let Some(keep_root) = keep_root else { return Ok(true) };
    let mut parts: Vec<&str> = rel.split('/').collect();
    parts.pop();
    while !parts.is_empty() {
        let sub = parts.join("/");
        // A real folder before the run stays; a folder the run put in a file's place goes, so the file can come back.
        if fs::symlink_metadata(keep_root.join(&sub)).is_ok_and(|m| m.is_dir()) || fs::remove_dir(project.join(&sub)).is_err() {
            break;
        }
        parts.pop();
    }
    Ok(true)
}

/// One file to put back: change `i` of the record, the state it must be in now (`expect`), and the version that goes
/// there (`from`: a file in the snapshot; None: the file is removed).
struct Item {
    i: usize,
    expect: Option<Fp>,
    from: Option<PathBuf>,
}

/// The file is already as the step would leave it (a retry after a cut-off undo or redo).
fn already(pp: &Path, from: Option<&Path>) -> bool {
    match from {
        None => stat(pp).is_none(),
        Some(f) => same_content(f, stat(f), pp, stat(pp)),
    }
}

/// Applies the items: removals first (a file the run put where a folder or another name was), then writes, each file
/// looked at again right before (`real_parents`, `is_state`). `retry`: a cut-off attempt left some files done already.
/// Marks each done change in `rec` with `mark`. Blocking.
fn apply(project: &Path, rec: &mut Record, items: Vec<Item>, retry: bool, since: &str, keep_root: Option<&Path>, mark: impl Fn(&mut Change, Option<Fp>)) -> Outcome {
    let mut out = Outcome::default();
    let (removals, writes): (Vec<Item>, Vec<Item>) = items.into_iter().partition(|it| it.from.is_none());
    for it in removals.into_iter().chain(writes) {
        let rel = rec.changes[it.i].path.clone();
        let pp = project.join(&rel);
        if !real_parents(project, &rel) {
            out.kept.push(Kept { path: rel, why: LINKED.into() });
            continue;
        }
        if !is_state(&pp, it.expect.as_ref()) {
            if retry && already(&pp, it.from.as_deref()) {
                mark(&mut rec.changes[it.i], fp(&pp));
                out.done.push(rel);
            } else {
                out.kept.push(Kept { path: rel, why: since.into() });
            }
            continue;
        }
        let cur = stat(&pp);
        let r = match &it.from {
            None => remove_if(&pp, cur, &rel, project, keep_root),
            Some(f) => match stat(f) {
                Some(fst) => write_into(f, fst, &pp, cur),
                None => Err(std::io::Error::other("the saved version is missing")),
            },
        };
        match r {
            Ok(true) => {
                mark(&mut rec.changes[it.i], fp(&pp));
                out.done.push(rel);
            }
            Ok(false) => out.kept.push(Kept { path: rel, why: MOVED.into() }),
            Err(e) => out.kept.push(Kept { path: rel, why: format!("the board couldn't change it ({e})") }),
        }
    }
    out
}

/// Puts back what was before the run (see the module docs). Blocking; the caller makes sure no run edits the folder.
pub fn undo(project: &Path, dir: &Path) -> Result<Outcome, String> {
    let mut rec = load(dir)?;
    let retry = match rec.state.as_str() {
        "ready" => false,
        // A cut-off undo: files it already put back count as done, its copies for redo are kept.
        "undoing" => true,
        "undone" => return Err("This run was already undone.".into()),
        "redone" | "redoing" => return Err("This run was undone and redone already: it can't be undone again.".into()),
        _ => return Err("This run isn't finished yet.".into()),
    };
    if !same_path(Path::new(&rec.project), project) {
        return Err("This run worked in another folder.".into());
    }
    let (before_dir, redo_dir) = (dir.join("before"), dir.join("redo"));
    if !retry {
        let _ = fs::remove_dir_all(&redo_dir);
    }
    fs::create_dir_all(&redo_dir).map_err(|e| format!("couldn't keep the run's version for a redo ({e})"))?;
    // The run's versions, for one redo: cloned before anything changes (nothing changes if this fails).
    for c in rec.changes.iter().filter(|c| c.after.is_some() && safe_rel(&c.path) && real_parents(project, &c.path)) {
        let (src, dst) = (project.join(&c.path), redo_dir.join(&c.path));
        if !is_state(&src, c.after.as_ref()) || fs::symlink_metadata(&dst).is_ok() {
            continue;
        }
        if let Some(p) = dst.parent() {
            fs::create_dir_all(p).map_err(|e| e.to_string())?;
        }
        let link = stat(&src).is_some_and(|st| st.2 == 1);
        let r = clone::clone_file(&src, &dst).or_else(|_| if link { fs::read_link(&src).and_then(|t| std::os::unix::fs::symlink(t, &dst)) } else { fs::copy(&src, &dst).map(|_| ()) });
        if let Err(e) = r {
            return Err(format!("couldn't keep the run's version of {} for a redo ({e}); nothing was changed", c.path));
        }
    }
    rec.state = "undoing".into();
    save(dir, &rec)?;
    let items = rec
        .changes
        .iter()
        .enumerate()
        .filter(|(_, c)| safe_rel(&c.path))
        .map(|(i, c)| Item { i, expect: c.after.clone(), from: (c.change != "added").then(|| before_dir.join(&c.path)) })
        .collect();
    let out = apply(project, &mut rec, items, retry, CHANGED_SINCE, Some(&before_dir), |c, now| {
        c.restored = true;
        c.undone = now;
    });
    rec.state = "undone".into();
    rec.kept = out.kept.clone();
    save(dir, &rec)?;
    Ok(out)
}

/// Brings back what the run did after an undo, once (by the same rule: a file changed since the undo stays). Blocking.
pub fn redo(project: &Path, dir: &Path) -> Result<Outcome, String> {
    let mut rec = load(dir)?;
    let retry = match rec.state.as_str() {
        "undone" => false,
        "redoing" => true,
        "redone" => return Err("This run was redone already.".into()),
        _ => return Err("This run wasn't undone, so there is nothing to redo.".into()),
    };
    if !same_path(Path::new(&rec.project), project) {
        return Err("This run worked in another folder.".into());
    }
    let redo_dir = dir.join("redo");
    rec.state = "redoing".into();
    save(dir, &rec)?;
    let items = rec
        .changes
        .iter()
        .enumerate()
        .filter(|(_, c)| c.restored && safe_rel(&c.path))
        .map(|(i, c)| Item { i, expect: c.undone.clone(), from: (c.change != "deleted").then(|| redo_dir.join(&c.path)) })
        .collect();
    let out = apply(project, &mut rec, items, retry, CHANGED_SINCE_UNDO, None, |_, _| {});
    rec.state = "redone".into();
    rec.kept = out.kept.clone();
    save(dir, &rec)?;
    Ok(out)
}

/// Every folder on `rel`'s path inside `project` is a real folder (or missing), never a symlink: nothing is written or
/// removed through a link that may point out of the project.
fn real_parents(project: &Path, rel: &str) -> bool {
    let mut p = project.to_path_buf();
    let parts: Vec<&str> = rel.split('/').collect();
    for part in &parts[..parts.len().saturating_sub(1)] {
        p.push(part);
        match fs::symlink_metadata(&p) {
            Ok(m) if m.file_type().is_symlink() || !m.is_dir() => return false,
            Ok(_) => {}
            Err(_) => return true,
        }
    }
    true
}

fn same_path(a: &Path, b: &Path) -> bool {
    a == b || matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(x), Ok(y)) if x == y)
}

/// The snapshots to remove from a board's folder of snapshots: beyond the newest `KEEP`, or older than `MAX_AGE_MS`,
/// never one in `busy` (a run or an undo uses it). Only folders with the marker. Blocking: the folder holds a handful.
pub fn to_prune(root: &Path, now_ms: f64, busy: &HashSet<String>) -> Vec<PathBuf> {
    let Ok(rd) = fs::read_dir(root) else { return Vec::new() };
    let mut all: Vec<(f64, String, PathBuf)> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| is_snapshot(p))
        .map(|p| {
            let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let made = load(&p).map(|r| r.made_ms).unwrap_or(0.0);
            (made, name, p)
        })
        .collect();
    all.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    all.into_iter()
        .enumerate()
        .filter(|(i, (made, name, _))| !busy.contains(name) && (*i >= KEEP || now_ms - made > MAX_AGE_MS))
        .map(|(_, (_, _, p))| p)
        .collect()
}

#[cfg(test)]
mod tests;
