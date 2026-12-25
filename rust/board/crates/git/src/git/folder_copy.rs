//! Feature copies on plain-folder boards (no git): a task (tool ticket) of a feature works in an instant clone of the
//! project folder, and its work is copied back into the project folder when it calls `merge_into_main`. The feature's
//! own folder is the project folder (main tickets run in place).
//!
//! - Making the copy (`try_folder_clone`, called by `ensure_session_now`): `clone::clone_dir` of the project folder
//!   into a scratch folder next to the board's copies, a snapshot of every file (size, change time, kind) is written
//!   into it as `.ckanban-folder-copy.json`, then the scratch folder is renamed to `<copies>/<ticket id>`. The ticket
//!   gets `worktree` (the copy), `folderClone: true`, `clonedFrom` (its main ticket) and `setupPending` (false: the
//!   copy has the project's packages; true while they are being installed in the project folder, when its package
//!   lists differ from what was last installed there, or when a Python environment was left out of the copy). Any
//!   failure leaves nothing behind and the task runs in the project folder.
//! - Packages: a copy back that changes a package list (lockfile) runs the board's setup command in the project folder
//!   (`install_in_project`), as the task's own install did when tasks worked there. Python environments are never
//!   copied in either direction (`clone::remove_venvs`, `walk`).
//! - Copying back (`copy_back`, the plain-folder `merge_into_main`, the main ticket's merge lock held): every file the
//!   task added, changed or deleted since the snapshot is applied to the project folder, unless the same file also
//!   changed there since the snapshot. Then nothing is copied: the project folder's current version is put next to the
//!   task's file in its copy (`<file>.from-project-folder`) and the task merges by hand and calls again. A file is
//!   written to a temporary name in its folder and renamed into place (new files are linked in, never over a file that
//!   appeared meanwhile), and the project file is looked at again right before each write or delete.
//! - Undo: right before the files go in, the board saves how the project folder looks (`BoardOps::hand_in`, the same
//!   copy an ordinary run gets, `run_undo`), and the main ticket's chat shows them with Undo. Without such a copy the
//!   work goes in all the same.
//! - Removing a copy (`remove_folder_copy`, used by `remove_ticket_worktree` for every caller): only the board's own
//!   copy of this project, and only when it has no change that isn't in the project folder yet. After a run
//!   (`remove_copied_folder_copy`), when the task is Done, when its feature is Done or deleted, and by the sweep.
//!
//! Folders never looked at in either direction (packages and build output, which the board may free in a copy, and
//! version-control folders): `SKIP_DIRS`. Everything here that walks or copies files is blocking and runs on
//! `spawn_blocking`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha1::{Digest, Sha1};

use super::clone;
use super::feature_clone::CLONED_FROM;
use super::landing::{Git, MERGE_TRIES};
use super::ops::{Handed, s, set, truthy};
use super::repo::{self, Removed};
use crate::api::Failure;
use crate::dryrun;

/// The ticket field saying its copy is an instant clone of a plain project folder (kept after the copy goes, so the
/// next run makes a fresh copy at the same place instead of running in the project folder).
pub const FOLDER_CLONE: &str = "folderClone";
/// The snapshot inside a copy (also its mark: a folder without it is never removed as a copy).
pub const MARKER: &str = ".ckanban-folder-copy.json";
/// The project folder's version of a clashing file, put next to the task's file in its copy (in `api.rs`: the
/// prompts name it too).
pub use crate::api::FROM_PROJECT;
/// Folders skipped in both directions at any depth (packages, version control, caches): work in them stays in the
/// copy. Together with `SKIP_AT` they must cover `build_free::FIXED` (freed in a copy after a run: copying that back
/// would delete the project's build output) and the package folders `trim.rs` removes.
pub const SKIP_DIRS: &[&str] = &["node_modules", ".git", ".hg", ".svn", "__pycache__"];
/// Build output skipped only at these places (a source folder called `target` deeper down is copied back).
pub const SKIP_AT: &[&str] = &["target", "rust/target", ".next", ".venv"];
/// The longest list of file names a message spells out.
const LIST_MAX: usize = 20;

/// A file's size, modification time (ns), kind (0 file, 1 symlink, 2 anything else such as a folder) and permissions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct St(pub u64, pub i64, pub u8, #[serde(default)] pub u32);

/// One file of the snapshot: what it looked like in the copy (`c`) and in the project folder (`p`) when both last
/// agreed (None: not there). `clash`: the task's version (its hash) when a clash was reported for it; the next copy
/// back refuses until the task changed it (merged by hand).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Entry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub c: Option<St>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub p: Option<St>,
    /// The project file's status-change time then: catches an edit that kept the old size and modification time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pc: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clash: Option<String>,
}

/// The snapshot file. Its size grows with the project's file count (packages and build output skipped): one line of
/// JSON per file, read and written whole on each copy back.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Snapshot {
    pub v: u32,
    pub ticket: String,
    pub project: String,
    #[serde(rename = "madeAt")]
    pub made_at: String,
    pub files: BTreeMap<String, Entry>,
}

pub(crate) fn stat(p: &Path) -> Option<St> {
    let m = fs::symlink_metadata(p).ok()?;
    let kind = if m.file_type().is_symlink() {
        1
    } else if m.is_file() {
        0
    } else {
        2
    };
    Some(St(m.len(), m.mtime().saturating_mul(1_000_000_000).saturating_add(m.mtime_nsec()), kind, m.mode() & 0o7777))
}

pub(crate) fn ctime(p: &Path) -> Option<i64> {
    let m = fs::symlink_metadata(p).ok()?;
    Some(m.ctime().saturating_mul(1_000_000_000).saturating_add(m.ctime_nsec()))
}

/// The project's file differs from what the snapshot last saw there.
fn project_changed(e: Option<&Entry>, p: Option<St>, path: &Path) -> bool {
    let Some(e) = e else { return p.is_some() };
    e.p != p || (p.is_some() && e.pc.is_some() && e.pc != ctime(path))
}

fn skipped_dir(rel: &str, name: &str) -> bool {
    SKIP_DIRS.contains(&name) || SKIP_AT.contains(&rel) || name.starts_with(".ckanban")
}

fn skipped_file(name: &str) -> bool {
    name.starts_with(".ckanban") || name == ".DS_Store"
}

/// Every file and symlink under `root` (relative paths with `/`), packages, build output and board files skipped, and
/// the `.from-project-folder` files found (also not listed). Symlinks are never followed. Blocking.
pub fn walk(root: &Path) -> (BTreeMap<String, St>, Vec<String>) {
    let mut files = BTreeMap::new();
    let mut helpers = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, rel)) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let r = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            let path = e.path();
            let Some(st) = stat(&path) else { continue };
            if st.2 == 2 {
                // A Python environment stays in its folder (it holds paths into it): never copied either way.
                if fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()) && !skipped_dir(&r, &name) && !clone::is_venv(&path) {
                    stack.push((path, r));
                }
                continue;
            }
            if skipped_file(&name) {
                continue;
            }
            if name.ends_with(FROM_PROJECT) {
                helpers.push(r);
                continue;
            }
            files.insert(r, st);
        }
    }
    helpers.sort();
    (files, helpers)
}

/// A relative path from the snapshot or a walk that stays inside its folder (no `..`, not absolute).
pub(crate) fn safe_rel(rel: &str) -> bool {
    !rel.is_empty() && !rel.starts_with('/') && rel.split('/').all(|c| !c.is_empty() && c != "." && c != "..")
}

fn same_bytes(a: &Path, b: &Path) -> bool {
    let (Ok(mut fa), Ok(mut fb)) = (fs::File::open(a), fs::File::open(b)) else { return false };
    let (mut ba, mut bb) = (vec![0u8; 64 * 1024], vec![0u8; 64 * 1024]);
    loop {
        let na = match read_full(&mut fa, &mut ba) {
            Ok(n) => n,
            Err(_) => return false,
        };
        let nb = match read_full(&mut fb, &mut bb) {
            Ok(n) => n,
            Err(_) => return false,
        };
        if na != nb || ba[..na] != bb[..nb] {
            return false;
        }
        if na == 0 {
            return true;
        }
    }
}

fn read_full(f: &mut fs::File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match f.read(&mut buf[n..])? {
            0 => break,
            k => n += k,
        }
    }
    Ok(n)
}

/// The two paths hold the same thing (both missing, equal bytes, or symlinks to the same place).
pub(crate) fn same_content(a: &Path, sa: Option<St>, b: &Path, sb: Option<St>) -> bool {
    match (sa, sb) {
        (None, None) => true,
        (Some(x), Some(y)) if x.2 == y.2 => match x.2 {
            0 => x.0 == y.0 && same_bytes(a, b),
            1 => fs::read_link(a).ok() == fs::read_link(b).ok(),
            _ => false,
        },
        _ => false,
    }
}

/// What the task's version of a file is, for the clash check (`Entry::clash`).
pub(crate) fn version_of(p: &Path, st: Option<St>) -> String {
    match st {
        None => "gone".into(),
        Some(St(_, _, 1, _)) => format!("link:{}", fs::read_link(p).map(|l| l.to_string_lossy().into_owned()).unwrap_or_default()),
        Some(_) => {
            let mut h = Sha1::new();
            if let Ok(mut f) = fs::File::open(p) {
                let mut buf = vec![0u8; 64 * 1024];
                while let Ok(n) = f.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    h.update(&buf[..n]);
                }
            }
            h.finalize().iter().map(|b| format!("{b:02x}")).collect()
        }
    }
}

pub(crate) fn now_iso() -> String {
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);
    ckanban_core::time::iso(ms)
}

/// Writes the snapshot atomically (a temporary file renamed over it). Blocking.
pub fn save_snapshot(copy: &Path, snap: &Snapshot) -> Result<(), String> {
    let body = serde_json::to_vec(snap).map_err(|e| e.to_string())?;
    let tmp = copy.join(format!("{MARKER}.tmp-{}", std::process::id()));
    let write = || -> std::io::Result<()> {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(&body)?;
        f.sync_all()?;
        fs::rename(&tmp, copy.join(MARKER))
    };
    write().map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("couldn't save the copy's snapshot: {e}")
    })
}

pub fn load_snapshot(copy: &Path) -> Result<Snapshot, String> {
    let text = fs::read(copy.join(MARKER)).map_err(|e| format!("this copy has no readable snapshot ({e})"))?;
    serde_json::from_slice(&text).map_err(|e| format!("this copy's snapshot is damaged ({e})"))
}

/// The folder is a copy made by `make_folder_copy` (has the snapshot, no version history of its own).
pub fn is_folder_copy(dir: &Path) -> bool {
    fs::symlink_metadata(dir.join(MARKER)).is_ok_and(|m| m.is_file()) && fs::symlink_metadata(dir.join(".git")).is_err()
}

fn same_path(a: &Path, b: &Path) -> bool {
    a == b || matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(x), Ok(y)) if x == y)
}

/// `dir` is one of the board's copies of `project` (in its copies folder, not the project folder, made from it).
pub fn is_copy_of(project: &Path, dir: &Path) -> bool {
    let copies = project.parent().unwrap_or(Path::new("/")).join(".ckanban-worktrees");
    let in_copies = dir.parent().and_then(Path::parent).is_some_and(|p| same_path(p, &copies));
    in_copies && !same_path(dir, project) && !project.starts_with(dir) && is_folder_copy(dir) && load_snapshot(dir).is_ok_and(|s| same_path(Path::new(&s.project), project))
}

/// Makes `dst` an instant copy of the plain project folder with its snapshot. Nothing is left at `dst` on failure
/// (the clone is made in a scratch folder next to it and renamed into place). The project's Python environments are
/// left out of the copy (they hold paths into the project folder); Ok(true) when there were any. Blocking.
pub fn make_folder_copy(project: &Path, dst: &Path, ticket: &str) -> Result<bool, String> {
    if fs::symlink_metadata(dst).is_ok() {
        return Err(format!("{} already exists", dst.display()));
    }
    let parent = dst.parent().ok_or("the copy has no parent folder")?;
    fs::create_dir_all(parent).map_err(|e| format!("Cannot create {}: {e}", parent.display()))?;
    clear_scratch(parent, ticket);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let scratch = parent.join(format!(".ckclone-plain-{ticket}-{nanos}"));
    clone::clone_dir(project, &scratch)?;
    let made = (|| {
        if fs::symlink_metadata(scratch.join(".git")).is_ok() {
            return Err("the project folder has a version history now".to_string());
        }
        // Only ever in the scratch clone; `walk` skips environments, so the project's are never touched.
        let venvs = !clone::remove_venvs(&scratch).is_empty();
        let (files, _) = walk(&scratch);
        // The project side is the clone's size and modification time (a clone keeps both), so a project edit made
        // while the clone was taken still counts as a change; its status-change time is read now.
        let entries = files.into_iter().map(|(k, st)| {
            let pc = ctime(&project.join(&k));
            (k, Entry { c: Some(st), p: Some(st), pc, clash: None })
        }).collect();
        let snap = Snapshot { v: 1, ticket: ticket.into(), project: project.to_string_lossy().into_owned(), made_at: now_iso(), files: entries };
        save_snapshot(&scratch, &snap)?;
        fs::rename(&scratch, dst).map_err(|e| format!("Cannot move the copy into place: {e}"))?;
        Ok(venvs)
    })();
    if made.is_err() {
        let _ = fs::remove_dir_all(&scratch);
    }
    made
}

/// Scratch folders a copy of this ticket cut off by a stopped daemon left behind. Blocking.
fn clear_scratch(parent: &Path, ticket: &str) {
    let prefix = format!(".ckclone-plain-{ticket}-");
    let Ok(rd) = fs::read_dir(parent) else { return };
    for e in rd.flatten() {
        if e.file_name().to_string_lossy().starts_with(&prefix) {
            let _ = fs::remove_dir_all(e.path());
        }
    }
}

/// The task changed this file since the copy and the project folder last agreed on it.
fn task_changed(e: Option<&Entry>, c: Option<St>) -> bool {
    e.and_then(|e| e.c) != c
}

/// The files of the copy not in the project folder yet (added, changed or deleted since the last copy back), and
/// `.from-project-folder` files left from a clash. Blocking.
pub fn pending(copy: &Path) -> Result<Vec<String>, String> {
    let snap = load_snapshot(copy)?;
    let (files, helpers) = walk(copy);
    let keys: BTreeSet<&String> = snap.files.keys().chain(files.keys()).collect();
    let mut out: Vec<String> = keys.into_iter().filter(|k| task_changed(snap.files.get(*k), files.get(*k).copied())).cloned().collect();
    out.extend(helpers);
    Ok(out)
}

/// What a copy back did.
#[derive(Debug, PartialEq, Eq)]
pub enum CopyBack {
    /// Applied: added, changed and deleted files; `moved`: files that changed in the project folder while copying
    /// (left for the next call).
    Copied { added: Vec<String>, changed: Vec<String>, deleted: Vec<String>, moved: Vec<String> },
    /// Nothing copied: these files changed on both sides (the project's version is now next to each in the copy).
    Clash(Vec<String>),
    /// Nothing copied: a clash was reported for these and the task's version is still the one from before (`kept`), or
    /// the task deleted them and the user changed them (`deleted`: the board never deletes those).
    Unmerged { kept: Vec<String>, deleted: Vec<String> },
    /// Nothing copied: `.from-project-folder` files are still in the copy.
    Helpers(Vec<String>),
}

enum Step {
    /// A case-only rename (`a.txt` to `A.txt` on a disk that ignores case): the project's file is renamed, then
    /// written when the copy changed it too.
    Rename { from: String, to: String, c: St, p: St, changed: bool },
    /// Copy the task's version over (or delete the project's): `c` the copy's file now, `p` the project's now.
    Apply { rel: String, c: Option<St>, p: Option<St> },
    /// Both sides already agree: only the snapshot changes.
    Agree { rel: String, c: Option<St> },
}

#[cfg(test)]
pub fn copy_back_blocking(copy: &Path, project: &Path) -> Result<CopyBack, String> {
    copy_back_into(copy, project, &mut Vec::new())
}

/// Copies the task's work in `copy` back into `project` (see the module docs). `handed` gets each file changed in the
/// project folder, also when a later one fails. Blocking; the caller holds the main ticket's merge lock, so one copy
/// back runs at a time per feature.
pub fn copy_back_into(copy: &Path, project: &Path, handed: &mut Vec<Handed>) -> Result<CopyBack, String> {
    let mut snap = load_snapshot(copy)?;
    if !same_path(Path::new(&snap.project), project) {
        return Err("this copy was made from another folder".into());
    }
    let (files, helpers) = walk(copy);
    if !helpers.is_empty() {
        return Ok(CopyBack::Helpers(helpers));
    }
    let keys: BTreeSet<String> = snap.files.keys().chain(files.keys()).cloned().collect();
    let (mut steps, mut clashes, mut kept, mut gone) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    // A new name in the copy that the project folder already answers under another name (only a case or Unicode form
    // apart, as on a disk that ignores case): a rename when the old name is the task's delete of an unchanged file,
    // else a clash. Either way the old name's delete never runs on its own: it is the same file.
    let mut aliased: BTreeSet<String> = BTreeSet::new();
    for rel in files.keys().filter(|k| !snap.files.contains_key(*k) && safe_rel(k)) {
        let pp = project.join(rel);
        let Some(p) = stat(&pp) else { continue };
        let Some(old) = real_name(project, rel).filter(|o| o != rel) else { continue };
        aliased.insert(rel.clone());
        aliased.insert(old.clone());
        let oe = snap.files.get(&old);
        let c = files[rel];
        if oe.is_some() && !files.contains_key(&old) && !project_changed(oe, Some(p), &pp) && oe.and_then(|e| e.clash.as_ref()).is_none() {
            let changed = !same_content(&copy.join(rel), Some(c), &pp, Some(p));
            steps.push(Step::Rename { from: old, to: rel.clone(), c, p, changed });
        } else {
            clashes.push((rel.clone(), Some(c), Some(p)));
        }
    }
    for rel in keys {
        if !safe_rel(&rel) || aliased.contains(&rel) {
            continue;
        }
        let e = snap.files.get(&rel);
        let c = files.get(&rel).copied();
        if !task_changed(e, c) {
            continue;
        }
        let (cp, pp) = (copy.join(&rel), project.join(&rel));
        let p = stat(&pp);
        if !project_changed(e, p, &pp) {
            if let Some(h) = e.and_then(|e| e.clash.as_deref())
                && version_of(&cp, c) == h
            {
                if c.is_some() { kept.push(rel) } else { gone.push(rel) }
                continue;
            }
            steps.push(Step::Apply { rel, c, p });
        } else if same_content(&cp, c, &pp, p) {
            steps.push(Step::Agree { rel, c });
        } else {
            clashes.push((rel, c, p));
        }
    }
    if !clashes.is_empty() {
        let mut names = Vec::new();
        for (rel, c, p) in clashes {
            let (cp, pp) = (copy.join(&rel), project.join(&rel));
            let helper = copy.join(format!("{rel}{FROM_PROJECT}"));
            match p.map(|p| p.2) {
                Some(0) => {
                    if let Some(d) = helper.parent() {
                        let _ = fs::create_dir_all(d);
                    }
                    fs::copy(&pp, &helper).map_err(|e| format!("couldn't put the project folder's {rel} into your copy: {e}"))?;
                }
                Some(1) => {
                    let target = fs::read_link(&pp).map_err(|e| e.to_string())?;
                    let _ = fs::remove_file(&helper);
                    std::os::unix::fs::symlink(target, &helper).map_err(|e| e.to_string())?;
                }
                _ => {}
            }
            // From now on the project's version is the one the task merges with.
            let e = snap.files.entry(rel.clone()).or_default();
            e.p = p.filter(|p| p.2 != 2);
            e.pc = e.p.and_then(|_| ctime(&pp));
            // Nothing of the user's to merge when they deleted it: the task's version may go back as it is.
            e.clash = p.is_some().then(|| version_of(&cp, c));
            names.push(rel);
        }
        save_snapshot(copy, &snap)?;
        return Ok(CopyBack::Clash(names));
    }
    if !kept.is_empty() || !gone.is_empty() {
        return Ok(CopyBack::Unmerged { kept, deleted: gone });
    }
    let (mut added, mut changed, mut deleted, mut moved) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    // Writes first, deletes after: a cut-off copy back never leaves the project missing a file it should have. Except
    // a file the task turned into a folder: it goes before the files written inside.
    let writes: Vec<String> = steps.iter().filter_map(|s| match s {
        Step::Apply { rel, c: Some(_), .. } => Some(rel.clone()),
        _ => None,
    }).collect();
    steps.sort_by_key(|s| match s {
        Step::Apply { rel, c: None, .. } if writes.iter().any(|w| w.starts_with(&format!("{rel}/"))) => 0,
        Step::Apply { c: None, .. } => 2,
        _ => 1,
    });
    let mut failed = None;
    // The copy's names by lower case, for the case-only rename check of each delete.
    let mut lower: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    for k in files.keys() {
        lower.entry(k.to_lowercase()).or_default().push(k.clone());
    }
    for step in steps {
        match step {
            Step::Agree { rel, c } => set_entry(&mut snap, &rel, c, &project.join(&rel)),
            Step::Rename { from, to, c, p, changed: edit } => {
                let (fp, tp) = (project.join(&from), project.join(&to));
                if stat(&fp) != Some(p) {
                    moved.push(to);
                    continue;
                }
                let r = fs::rename(&fp, &tp).and_then(|_| if edit { write_into(&copy.join(&to), c, &tp, stat(&tp)) } else { Ok(true) });
                match r {
                    Ok(_) => {
                        snap.files.remove(&from);
                        set_entry(&mut snap, &to, Some(c), &tp);
                        handed.push(Handed { rel: from.clone(), before: Some(p), there: false });
                        handed.push(Handed { rel: to.clone(), before: None, there: true });
                        changed.push(format!("{from} (now {to})"));
                    }
                    Err(e) => {
                        failed = Some(format!("couldn't rename {from} to {to} in the project folder: {e}"));
                        break;
                    }
                }
            }
            Step::Apply { rel, c, p } => {
                let (cp, pp) = (copy.join(&rel), project.join(&rel));
                // Looked at again right before writing: a change since the plan waits for the next call.
                if stat(&pp) != p {
                    moved.push(rel);
                    continue;
                }
                // Deleted on both sides by now (the user first, then the task): only the snapshot changes.
                if c.is_none() && p.is_none() {
                    set_entry(&mut snap, &rel, None, &pp);
                    continue;
                }
                // The name the task dropped is the very file another name of the copy uses (a case-only rename):
                // never deleted, only forgotten.
                if c.is_none() && is_alias_of_kept(project, &rel, &lower) {
                    snap.files.remove(&rel);
                    continue;
                }
                let r = match c {
                    Some(st) => write_into(&cp, st, &pp, p),
                    None => remove_from(copy, &rel, &pp),
                };
                match r {
                    Ok(true) => {
                        set_entry(&mut snap, &rel, c, &pp);
                        handed.push(Handed { rel: rel.clone(), before: p, there: c.is_some() });
                        match (c, p) {
                            (None, _) => deleted.push(rel),
                            (Some(_), None) => added.push(rel),
                            (Some(_), Some(_)) => changed.push(rel),
                        }
                    }
                    Ok(false) => moved.push(rel),
                    Err(e) => {
                        failed = Some(format!("couldn't copy {rel} into the project folder: {e}"));
                        break;
                    }
                }
            }
        }
    }
    save_snapshot(copy, &snap)?;
    if let Some(e) = failed {
        return Err(e);
    }
    Ok(CopyBack::Copied { added, changed, deleted, moved })
}

/// Both sides agree on `rel` now: the snapshot takes the copy's file as it was planned and the project's as it is.
fn set_entry(snap: &mut Snapshot, rel: &str, c: Option<St>, pp: &Path) {
    let p = stat(pp).filter(|p| p.2 != 2);
    if c.is_none() && p.is_none() {
        snap.files.remove(rel);
    } else {
        snap.files.insert(rel.to_string(), Entry { c, p, pc: p.and_then(|_| ctime(pp)), clash: None });
    }
}

/// Puts the copy's file at `dst`: written to a temporary name in the same folder, then renamed over the old file, or
/// linked in when there was none. `expect`: the project's file as planned, looked at again once the temporary file is
/// ready (Ok(false) if it changed or a file appeared meanwhile; nothing is overwritten then).
pub(crate) fn write_into(src: &Path, st: St, dst: &Path, expect: Option<St>) -> std::io::Result<bool> {
    let replace = expect.is_some();
    let dir = dst.parent().unwrap_or(Path::new("."));
    fs::create_dir_all(dir)?;
    let name = dst.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let tmp = dir.join(format!(".ckanban-tmp-{}-{nanos}-{name}", std::process::id()));
    let made = (|| -> std::io::Result<bool> {
        if st.2 == 1 {
            std::os::unix::fs::symlink(fs::read_link(src)?, &tmp)?;
        } else {
            // Keeps the file's permissions; an instant clone on APFS.
            fs::copy(src, &tmp)?;
            fs::File::open(&tmp)?.sync_all()?;
        }
        if stat(dst) != expect {
            return Ok(false);
        }
        if replace {
            fs::rename(&tmp, dst)?;
            return Ok(true);
        }
        match fs::hard_link(&tmp, dst) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
            Err(e) => Err(e),
        }
    })();
    let _ = fs::remove_file(&tmp);
    made
}

/// Deletes the project's file (unchanged since the snapshot), then its folders that became empty and are gone from
/// the copy too (a folder is only ever removed when empty).
fn remove_from(copy: &Path, rel: &str, path: &Path) -> std::io::Result<bool> {
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    }
    let mut parts: Vec<&str> = rel.split('/').collect();
    parts.pop();
    let mut dir = path.parent();
    while let Some(d) = dir.filter(|_| !parts.is_empty()) {
        if copy.join(parts.join("/")).exists() || fs::remove_dir(d).is_err() {
            break;
        }
        parts.pop();
        dir = d.parent();
    }
    Ok(true)
}

/// `rel` (dropped by the task) is, in the project folder, the same file as another name the copy still has.
fn is_alias_of_kept(project: &Path, rel: &str, lower: &std::collections::HashMap<String, Vec<String>>) -> bool {
    let Ok(me) = fs::symlink_metadata(project.join(rel)) else { return false };
    let same = |k: &String| k != rel && fs::symlink_metadata(project.join(k)).is_ok_and(|m| m.dev() == me.dev() && m.ino() == me.ino());
    lower.get(&rel.to_lowercase()).is_some_and(|ks| ks.iter().any(same)) || real_name(project, rel).is_some_and(|n| lower.values().flatten().any(|k| *k == n))
}

/// The name the project folder stores for `rel`'s last part when it differs from `rel` (the disk ignores case or
/// Unicode form), as a relative path; None when the name is stored as is or nothing is there. Blocking.
fn real_name(project: &Path, rel: &str) -> Option<String> {
    let pp = project.join(rel);
    let want = fs::symlink_metadata(&pp).ok()?;
    let (parent_rel, name) = match rel.rsplit_once('/') {
        Some((d, n)) => (Some(d), n),
        None => (None, rel),
    };
    let dir = pp.parent()?;
    let mut found = None;
    for e in fs::read_dir(dir).ok()?.flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        if n == name {
            return None;
        }
        if e.metadata().is_ok_and(|m| m.dev() == want.dev() && m.ino() == want.ino()) && found.is_none() {
            found = Some(n);
        }
    }
    found.map(|n| match parent_rel {
        Some(d) => format!("{d}/{n}"),
        None => n,
    })
}

fn listed(names: &[String]) -> String {
    let mut out = names.iter().take(LIST_MAX).map(|n| format!("`{n}`")).collect::<Vec<_>>().join(", ");
    if names.len() > LIST_MAX {
        out.push_str(&format!(" and {} more", names.len() - LIST_MAX));
    }
    out
}

impl Git {
    /// `ensure_session_now`'s copy for a task of a feature on a plain-folder board: `(copy, main ticket id,
    /// setupPending)`, or None when the ticket doesn't qualify or the clone failed (then it runs in the project folder,
    /// as before). Setup is pending when the project folder's packages are being installed or aren't installed yet
    /// (the main ticket's `setupPending`), its package lists differ from what was last installed there, or a Python
    /// environment was left out.
    pub(super) async fn try_folder_clone(&self, slug: &str, id: &str, t: &Value, project: &Path) -> Option<(PathBuf, String, bool)> {
        let again = truthy(t, FOLDER_CLONE);
        if !again && (!truthy(t, "tool") || truthy(t, "main")) {
            return None;
        }
        let main = self.ops.main_of(slug, id)?;
        let main_id = s(&main, "id").filter(|m| *m != id)?.to_string();
        // The feature's folder is the project folder: its main ticket runs there.
        if !again && (set(&main, "worktree").is_some() || set(&main, "workdir").is_some() || s(&main, "status") == Some("done")) {
            return None;
        }
        let dir = repo::worktree_dir(project, slug, id);
        let lock = self.merge_lock(slug, &main_id);
        let out = {
            // A copy back into the project folder never lands mid-clone.
            let _held = lock.lock().await;
            let main_now = self.ops.ticket(slug, &main_id);
            let installing = main_now.as_ref().is_none_or(|m| truthy(m, "setupPending")) || self.setup_running(slug, &main_id);
            let (p, d, i) = (project.to_path_buf(), dir.clone(), id.to_string());
            tokio::task::spawn_blocking(move || {
                let venvs = make_folder_copy(&p, &d, &i)?;
                let stale = main_now.as_ref().is_some_and(|m| clone::differs_from_installed(m, &d));
                Ok::<_, String>(installing || venvs || stale)
            })
            .await
            .unwrap_or_else(|e| Err(e.to_string()))
        };
        self.drop_merge_lock(slug, &main_id, &lock);
        match out {
            Ok(pending) => Some((dir, main_id, pending)),
            Err(e) => {
                eprintln!("ticket {slug}/{id}: couldn't make a copy of the project folder, working in the folder itself: {e}");
                None
            }
        }
    }

    /// `merge_into_main` for a task working in a copy of a plain project folder (the merge lock held).
    pub(super) async fn copy_back(&self, slug: &str, tool_id: &str, main_id: &str, copy: &Path) -> Result<String, Failure> {
        let profile = self.ops.profile(slug).ok_or_else(|| format!("board {slug} not found"))?;
        let project = PathBuf::from(s(&profile, "path").unwrap_or(""));
        let tool = self.ops.ticket(slug, tool_id).ok_or_else(|| format!("ticket {tool_id} not found"))?;
        if !is_copy_of(&project, copy) {
            return Err("your copy of the folder isn't one the board made from the project folder, so nothing was copied back; say so in your summary".into());
        }
        // In a folder with version history the old text is there already.
        let plain = matches!(repo::repo_kind(&project, false).await, repo::RepoKind::Plain | repo::RepoKind::Empty);
        let (c, p) = (copy.to_path_buf(), project.clone());
        let (ops, sl, m, t) = (self.ops.clone(), slug.to_string(), main_id.to_string(), tool.clone());
        // One blocking step, so nothing can stop between saving the old files, copying the new ones and recording them
        // except the board itself.
        let (r, card) = tokio::task::spawn_blocking(move || {
            let undo = if plain { ops.hand_in(&sl, &m, &t, &c) } else { None };
            let mut handed = Vec::new();
            let r = copy_back_into(&c, &p, &mut handed);
            // Also after a failure halfway: the files that did go in can be undone.
            let card = undo.is_some_and(|u| u.done(&handed));
            (r, card)
        })
        .await
        .map_err(|e| e.to_string())?;
        let r = r?;
        let fail = |what: String| -> Result<String, Failure> {
            let fails = tool.get("mergeFails").and_then(Value::as_u64).unwrap_or(0) + 1;
            self.ops.patch(slug, tool_id, super::ops::patch1("mergeFails", json!(fails)))?;
            if fails >= MERGE_TRIES {
                let parent = set(&tool, "parentId").unwrap_or(main_id);
                let title = s(&tool, "title").unwrap_or("");
                self.ops.push_event(slug, parent, &format!("merge failed: {tool_id} \"{title}\" couldn't copy its work back into the project folder {fails} times, so it ends blocked."));
                return Err(format!("{what} This was try {fails} of {MERGE_TRIES}: stop here, end your run with status \"blocked\" and say which files are left to copy back; your parent decides what happens next."));
            }
            Err(format!("{what} (try {fails} of {MERGE_TRIES})"))
        };
        match r {
            CopyBack::Helpers(h) => fail(format!(
                "Nothing was copied back yet: these files from the project folder are still in your copy: {}. Once you have merged each into your own file, delete these `{FROM_PROJECT}` files, re-run the checks and call merge_into_main again.",
                listed(&h)
            )),
            CopyBack::Unmerged { kept, deleted } => {
                let mut what = String::from("Nothing was copied back yet.");
                if !kept.is_empty() {
                    what.push_str(&format!(" These files still are your version from before the clash, so the project folder's changes aren't in them: {}. Merge the project folder's changes into each (keeping both sides' changes).", listed(&kept)));
                }
                if !deleted.is_empty() {
                    what.push_str(&format!(
                        " You deleted these files, but they changed in the project folder since your copy was made, so the board won't delete them: {}. Copy each back into your copy from the project folder ({}), and say in your summary that they may need deleting by hand.",
                        listed(&deleted),
                        project.display()
                    ));
                }
                what.push_str(" Then re-run the checks and call merge_into_main again.");
                fail(what)
            }
            CopyBack::Clash(c) => fail(format!(
                "Nothing was copied back yet: these files also changed in the project folder since your copy was made: {}. Next to each one in your copy is now the project folder's current version, named `<file>{FROM_PROJECT}` (none when the project folder deleted it: then your version goes back as it is next time, or delete it from your copy to drop it). Merge each by hand into your own file, keeping both sides' changes, delete the `{FROM_PROJECT}` files, re-run the checks and call merge_into_main again.",
                listed(&c)
            )),
            CopyBack::Copied { added, changed, deleted, moved } => {
                let n = added.len() + changed.len() + deleted.len();
                let mut done = Map::new();
                done.insert("mergeFails".into(), json!(0));
                self.ops.patch(slug, tool_id, done)?;
                let mut msg = if n == 0 {
                    "Nothing new to copy back: the project folder already has your work.".to_string()
                } else {
                    let mut parts = Vec::new();
                    for (list, word) in [(&added, "added"), (&changed, "changed"), (&deleted, "deleted")] {
                        if !list.is_empty() {
                            parts.push(format!("{word} {}", listed(list)));
                        }
                    }
                    let plural = if n == 1 { "" } else { "s" };
                    let title = s(&tool, "title").unwrap_or("");
                    // The main ticket's chat shows either the card with Undo or this line, never both.
                    if !card {
                        self.ops.add_comment(slug, main_id, "ai", &format!("Copied {n} file{plural} of {tool_id} \"{title}\" back into the project folder."));
                        self.ops.emit_ticket(slug, main_id);
                    }
                    let mut m = format!("Copied {n} file{plural} back into the project folder ({}).", parts.join("; "));
                    if added.iter().chain(&changed).chain(&deleted).any(|f| clone::is_lockfile(f)) {
                        m.push_str(&self.install_in_project(slug, main_id, &profile));
                    }
                    m
                };
                if !moved.is_empty() {
                    msg.push_str(&format!(" These changed in the project folder while copying, so they weren't copied yet: {}. Call merge_into_main again.", listed(&moved)));
                }
                Ok(msg)
            }
        }
    }

    /// A copy back changed a package list (lockfile): the project folder's installed packages are stale. Marks the main
    /// ticket (the feature's folder is the project folder) setup pending, so copies made meanwhile are set up on their
    /// own, and runs the board's setup command in the project folder on its own task, as the task's own install did
    /// when tasks worked in the project folder. One at a time: it is the main ticket's setups entry, which a second
    /// copy back joins. What the task is told.
    fn install_in_project(&self, slug: &str, main_id: &str, profile: &Value) -> String {
        let _ = self.ops.patch(slug, main_id, super::ops::patch1("setupPending", json!(true)));
        let command = s(profile, "setupCommand").unwrap_or("").trim().to_string();
        let Some(me) = self.me.upgrade().filter(|_| !command.is_empty()) else {
            return " A package list changed and the board has no setup command, so the project folder's packages aren't installed yet: say so in your summary.".into();
        };
        let (slug, main_id) = (slug.to_string(), main_id.to_string());
        tokio::spawn(async move {
            let r = me.run_setup_at(&slug, &main_id, None, true).await;
            let failed = match &r {
                Ok(v) if v["status"] == "ran" => (v["result"]["ok"] != true).then(|| v["result"]["output"].as_str().unwrap_or("").lines().rev().take(3).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join(" | ")),
                Ok(_) => None,
                Err(e) => Some(e.clone()),
            };
            if let Some(why) = failed {
                me.ops.add_comment(&slug, &main_id, "ai", &format!("Installing the packages in the project folder after a package list changed failed (`{command}`): {why}. Run it in the project folder by hand."));
                me.ops.emit_ticket(&slug, &main_id);
            }
        });
        format!(" A package list changed, so the board is now installing the packages in the project folder (`{}`); you don't need to.", s(profile, "setupCommand").unwrap_or("").trim())
    }

    /// `remove_ticket_worktree` for a copy of a plain project folder: removed only when it is the board's copy of
    /// this project and every change in it is in the project folder (looked at again after the cleanup command).
    pub(super) async fn remove_folder_copy(&self, profile: &Value, dir: &Path, cleanup: Option<impl std::future::Future<Output = ()>>) -> Removed {
        let project = PathBuf::from(s(profile, "path").unwrap_or(""));
        let keep = |why: String| Removed { removed: false, reason: Some(why) };
        let left = |d: PathBuf, p: PathBuf| async move {
            tokio::task::spawn_blocking(move || if is_copy_of(&p, &d) { pending(&d) } else { Err("not the board's copy of this project folder".into()) })
                .await
                .unwrap_or_else(|e| Err(e.to_string()))
        };
        match left(dir.to_path_buf(), project.clone()).await {
            Ok(l) if l.is_empty() => {}
            Ok(l) => return keep(format!("it has changes not copied back to the project folder: {}", listed(&l))),
            Err(e) => return keep(e),
        }
        if let Some(f) = cleanup {
            f.await;
        }
        let d = dir.to_path_buf();
        let r = tokio::task::spawn_blocking(move || -> Result<(), String> {
            // Last look: nothing new since.
            if !is_copy_of(&project, &d) {
                return Err("not the board's copy of this project folder".into());
            }
            let l = pending(&d)?;
            if !l.is_empty() {
                return Err(format!("it has changes not copied back to the project folder: {}", listed(&l)));
            }
            fs::remove_dir_all(&d).map_err(|e| format!("couldn't remove it: {e}"))
        })
        .await
        .unwrap_or_else(|e| Err(e.to_string()));
        match r {
            Ok(()) => Removed { removed: true, reason: None },
            Err(e) => keep(e),
        }
    }

    /// After a run: removes a task's copy of a plain project folder when everything in it is in the project folder and
    /// nothing works in it. True when removed (its next run makes a fresh copy at the same place).
    #[cfg(test)]
    pub(super) async fn remove_copied_folder_copy(&self, slug: &str, id: &str, deleting: bool) -> bool {
        self.remove_copied_folder_copy_with(slug, id, deleting, &super::build_free::ProcLook::default()).await
    }

    pub(super) async fn remove_copied_folder_copy_with(&self, slug: &str, id: &str, deleting: bool, look: &super::build_free::ProcLook) -> bool {
        let lock = self.session_lock(slug, id);
        let held = lock.try_lock().ok();
        let out = match held {
            Some(_) => self.remove_copied_locked(slug, id, deleting, look).await,
            None => false,
        };
        drop(held);
        self.drop_session_lock(slug, id, &lock);
        out
    }

    async fn remove_copied_locked(&self, slug: &str, id: &str, deleting: bool, look: &super::build_free::ProcLook) -> bool {
        let (Some(profile), Some(t)) = (self.ops.profile(slug), self.ops.ticket(slug, id)) else { return false };
        let Some(wt) = set(&t, "worktree").map(PathBuf::from) else { return false };
        if !truthy(&t, FOLDER_CLONE) || truthy(&t, "main") || !is_folder_copy(&wt) || self.folder_copy_in_use(slug, id) {
            return false;
        }
        if look.busy(&wt).await {
            return false;
        }
        if !deleting {
            let (p, d) = (PathBuf::from(s(&profile, "path").unwrap_or("")), wt.clone());
            let left = tokio::task::spawn_blocking(move || if is_copy_of(&p, &d) { pending(&d).ok() } else { None }).await.ok().flatten();
            if left.is_some_and(|l| l.is_empty()) {
                dryrun::report(&self.root, "clone-cleanup", super::landing::decision(slug, id, &wt, "remove", None));
            }
            return false;
        }
        if self.folder_copy_in_use(slug, id) || self.ops.ticket(slug, id).as_ref().and_then(|t| set(t, "worktree").map(PathBuf::from)) != Some(wt.clone()) {
            return false;
        }
        let r = self.remove_ticket_worktree(&profile, &wt).await;
        if !r.removed {
            return false;
        }
        let _ = self.ops.patch(slug, id, super::ops::patch1("worktree", Value::Null));
        eprintln!("ticket {slug}/{id}: removed its copy of the folder, everything in it is in the project folder");
        true
    }

    fn folder_copy_in_use(&self, slug: &str, id: &str) -> bool {
        self.ops.is_running(slug, id) || self.ops.busy(slug, id) || self.setup_running(slug, id)
    }

    /// The sweep on a plain-folder board: copies of Done or deleted tasks, or of tasks whose feature is Done or
    /// deleted, in the board's copies folder (only folders named like a ticket id that hold a snapshot). Each goes
    /// only when everything in it is in the project folder.
    pub(super) async fn sweep_folder_copies(&self, slug: &str, profile: &Value, root: &Path, deleting: bool, room: Option<usize>) -> super::landing::Swept {
        let mut out = super::landing::Swept::default();
        let r = root.to_path_buf();
        // The copies folder of one board: a handful of entries.
        let dirs: Vec<PathBuf> = tokio::task::spawn_blocking(move || {
            fs::read_dir(&r).map(|rd| rd.flatten().map(|e| e.path()).filter(|p| is_folder_copy(p)).collect()).unwrap_or_default()
        })
        .await
        .unwrap_or_default();
        for dir in dirs {
            if room.is_some_and(|n| out.removed >= n) {
                break;
            }
            let id = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            if !ckanban_core::layout::is_ticket_id(&id) {
                continue;
            }
            let t = self.ops.ticket(slug, &id);
            if t.is_none() && ckanban_core::DataDir::new(self.root.clone()).ticket_dir(slug, &id).join("ticket.md").exists() {
                continue;
            }
            let over = |t: &Value| s(t, "status") == Some("done") || self.feature_over(slug, t);
            if t.as_ref().is_some_and(|t| !over(t)) || self.folder_copy_in_use(slug, &id) || self.busy(slug, &id) {
                continue;
            }
            if !deleting {
                let d = super::landing::decision(slug, &id, &dir, "remove", None);
                dryrun::report(&self.root, "worktree-sweep", d.clone());
                out.decisions.push(Value::Object(d));
                continue;
            }
            let lock = self.session_lock(slug, &id);
            let Ok(held) = lock.try_lock() else {
                self.drop_session_lock(slug, &id, &lock);
                continue;
            };
            let now = self.ops.ticket(slug, &id);
            let still = match (&t, &now) {
                (None, None) => true,
                (Some(_), Some(n)) => over(n) && !self.folder_copy_in_use(slug, &id),
                _ => false,
            };
            let r = if still { Some(self.remove_ticket_worktree(profile, &dir).await) } else { None };
            drop(held);
            self.drop_session_lock(slug, &id, &lock);
            match r {
                Some(r) if r.removed => {
                    out.removed += 1;
                    if now.as_ref().and_then(|n| set(n, "worktree")).is_some() {
                        let _ = self.ops.patch(slug, &id, super::ops::patch1("worktree", Value::Null));
                    }
                }
                Some(r) => eprintln!("profile {slug}: kept the copy of the folder of {id}: {}", r.reason.unwrap_or_default()),
                None => {}
            }
        }
        out
    }
}

/// The ticket is a task working in a copy of a plain project folder (the board's tidy-up and merge use this).
pub fn works_in_folder_copy(t: &Value) -> bool {
    truthy(t, FOLDER_CLONE) && set(t, "worktree").is_some()
}

/// For `ensure_session_now`: the fields a new copy gives the ticket. `pending`: its packages need the setup command
/// (`try_folder_clone`); else the copy has the project's installed packages as they are.
pub fn copy_patch(dir: &Path, main_id: &str, pending: bool) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("worktree".into(), json!(dir.to_string_lossy()));
    m.insert(FOLDER_CLONE.into(), json!(true));
    m.insert(CLONED_FROM.into(), json!(main_id));
    m.insert("setupPending".into(), json!(pending));
    m
}

#[cfg(test)]
mod tests;
