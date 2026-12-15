//! Putting a look into the looks folder (contracts/looks.md "Asking Claude for a look"), the only code that writes
//! there besides the guide. Three doors use it:
//! - `ckanban look install <folder> --id <id> [--replace]` (cli/look.rs): the user's own copy from any folder.
//! - The MCP tool `install_look` (mcp/looks.rs): a board run installs from its own `outputs/look/` folder only.
//! - `POST /api/looks` (the board's page, the user only): "Make a copy to change" copies a built-in look.
//!
//! Every door goes through `check`, then `put`:
//! - the id is a plain folder name (`valid_id`), so nothing can leave the looks folder;
//! - a source folder holds only `look.json` and `index.html` (a Finder `.DS_Store` is skipped), both regular files with
//!   one name, opened without following links, within the size caps; no subfolders, links or other files;
//! - the manifest is valid and its kit is one this board has; the page is UTF-8 text;
//! - the files are written into a new hidden folder inside the looks folder (`.new-…`, created here, files created
//!   with O_EXCL and O_NOFOLLOW relative to it) and renamed into place in one step, so a half-written look is never
//!   listed and an existing link at the look's name is moved away, never written through;
//! - replacing keeps the old folder in `.old/<id>-<time>` (the newest three per look), so a change can be undone.
//!
//! The install is a check and a convenience, not the security line: a run that can run commands could write files
//! itself. What keeps a look harmless is the locked-down frame it runs in (web/src/features/looks/frame.ts).

use std::ffi::CString;
use std::io::Write;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::path::Path;
use std::sync::OnceLock;

use hyper::StatusCode;
use serde_json::{Value, json};

use super::{MANIFEST, MAX_LOOKS, MAX_MANIFEST, MAX_PAGE, PAGE, Problem, folder, open_dir, parse_manifest, problem, read_in, valid_id};

/// Backups kept per look in `.old/`.
const KEEP_OLD: usize = 3;
/// Entries looked at in a source folder (it should hold two).
const MAX_SOURCE_ENTRIES: usize = 20;
/// The hidden folder of replaced looks.
pub const OLD: &str = ".old";

/// The kit's changes, from the guide's "What's new for looks" section: `(kit, one line of plain text)`, oldest first.
pub fn whats_new() -> &'static [(u64, String)] {
    static N: OnceLock<Vec<(u64, String)>> = OnceLock::new();
    N.get_or_init(|| parse_whats_new(super::GUIDE))
}

/// The board's kit version: the newest kit the guide lists (the web page's `KIT_VERSION` is checked against it).
pub fn kit() -> u64 {
    whats_new().iter().map(|(k, _)| *k).max().unwrap_or(1)
}

/// Each `- **Kit N** …` item of the "What's new for looks" section, its lines joined, `**` and backticks dropped.
pub fn parse_whats_new(guide: &str) -> Vec<(u64, String)> {
    let Some(start) = guide.find("\n## What's new for looks") else { return vec![] };
    let section = &guide[start + 1..];
    let section = section[3..].find("\n## ").map_or(section, |end| &section[..end + 3]);
    let mut out: Vec<(u64, String)> = vec![];
    for line in section.lines().skip(1) {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("- **Kit ") {
            let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
            let Ok(k) = digits.parse::<u64>() else { continue };
            let text = rest[digits.len()..].trim_start_matches("**").trim();
            out.push((k, text.to_string()));
        } else if !t.is_empty()
            && let Some(last) = out.last_mut()
        {
            last.1.push(' ');
            last.1.push_str(t);
        }
    }
    for (_, text) in &mut out {
        *text = text.replace("**", "").replace('`', "");
    }
    out
}

/// A look's two files, read and not yet checked.
pub struct Files {
    pub manifest: Vec<u8>,
    pub page: Vec<u8>,
}

/// What `put` did.
#[derive(Debug, PartialEq)]
pub struct Installed {
    pub id: String,
    pub name: String,
    pub kit: u64,
    /// The look was there before and was replaced (its old folder is in `.old/`).
    pub replaced: bool,
}

impl Installed {
    pub fn json(&self) -> Value {
        json!({ "id": self.id, "name": self.name, "kit": self.kit, "replaced": self.replaced })
    }
}

fn bad(text: impl Into<String>) -> Problem {
    problem(StatusCode::UNPROCESSABLE_ENTITY, text)
}

fn cpath(s: &str) -> std::io::Result<CString> {
    CString::new(s).map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))
}

/// Reads a look from a folder outside the looks folder (a run's `outputs/look/`, or any folder the user names). The
/// folder itself must be a real folder, not a link; it may hold only `look.json` and `index.html`.
pub fn read_source(from: &Path) -> Result<Files, Problem> {
    let shown = from.display();
    match std::fs::symlink_metadata(from) {
        Err(_) => return Err(problem(StatusCode::NOT_FOUND, format!("There is no folder at {shown}."))),
        Ok(m) if m.file_type().is_symlink() => return Err(bad(format!("{shown} is a link; put the look's files in a real folder."))),
        Ok(m) if !m.is_dir() => return Err(bad(format!("{shown} isn't a folder."))),
        Ok(_) => {}
    }
    let p = cpath(&from.to_string_lossy()).map_err(|_| bad("The folder's path can't be used."))?;
    // O_NOFOLLOW: a link swapped in after the check above is refused (ELOOP), not followed.
    // SAFETY: open on a NUL-terminated path; the descriptor is owned right away.
    let fd = unsafe { libc::open(p.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
    if fd < 0 {
        return Err(bad(format!("{shown} can't be opened ({}).", std::io::Error::last_os_error())));
    }
    // SAFETY: fd is a fresh descriptor this function owns.
    let dir = unsafe { OwnedFd::from_raw_fd(fd) };
    // The names in the folder (read through the opened folder, so it is the same one): only the two files.
    let names = names_in(&dir, MAX_SOURCE_ENTRIES + 1).map_err(|e| bad(format!("{shown} can't be listed ({e}).")))?;
    let mut others: Vec<String> = vec![];
    for name in names {
        if name == MANIFEST || name == PAGE || name == ".DS_Store" {
            continue;
        }
        others.push(name);
    }
    if !others.is_empty() {
        others.sort();
        let list: Vec<String> = others.iter().take(5).map(|n| format!("\"{}\"", n.chars().take(60).collect::<String>())).collect();
        return Err(bad(format!(
            "A look's folder holds only look.json and index.html (everything inline in the page); found {}. Move the other files out.",
            list.join(", ")
        )));
    }
    let manifest = read_in(&dir, MANIFEST, MAX_MANIFEST)?;
    let page = read_in(&dir, PAGE, MAX_PAGE)?;
    Ok(Files { manifest, page })
}

/// The names in an opened folder (not `.` and `..`), at most `max`: read through the descriptor, so it is the same
/// folder that was opened.
fn names_in(dir: &OwnedFd, max: usize) -> std::io::Result<Vec<String>> {
    // SAFETY: dup gives fdopendir its own descriptor, which closedir closes; readdir's entries are read before the
    // next call.
    unsafe {
        let fd = libc::dup(dir.as_raw_fd());
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let d = libc::fdopendir(fd);
        if d.is_null() {
            let e = std::io::Error::last_os_error();
            libc::close(fd);
            return Err(e);
        }
        libc::rewinddir(d);
        let mut out = vec![];
        loop {
            let ent = libc::readdir(d);
            if ent.is_null() || out.len() >= max {
                break;
            }
            let name = std::ffi::CStr::from_ptr((*ent).d_name.as_ptr()).to_string_lossy().into_owned();
            if name != "." && name != ".." {
                out.push(name);
            }
        }
        libc::closedir(d);
        Ok(out)
    }
}

/// The checks every door makes before anything is written: id, manifest, kit and page. Returns the look's name and kit.
pub fn check(id: &str, files: &Files) -> Result<(String, u64), Problem> {
    if !valid_id(id) {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            format!("\"{}\" can't be a look's name: use 1 to 48 of a-z, 0-9, - and _, starting with a letter or digit.", id.chars().take(60).collect::<String>()),
        ));
    }
    if files.manifest.len() as u64 > MAX_MANIFEST {
        return Err(problem(StatusCode::PAYLOAD_TOO_LARGE, format!("look.json is too big (at most {} KB).", MAX_MANIFEST / 1024)));
    }
    if files.page.len() as u64 > MAX_PAGE {
        return Err(problem(StatusCode::PAYLOAD_TOO_LARGE, format!("index.html is too big (at most {} KB).", MAX_PAGE / 1024)));
    }
    let m = parse_manifest(&files.manifest, id)?;
    let board = kit();
    if m.kit > board {
        return Err(bad(format!("look.json asks for kit {}, but this board has kit {board}. Write the look for kit {board} or lower.", m.kit)));
    }
    let html = std::str::from_utf8(&files.page).map_err(|_| bad("index.html isn't UTF-8 text."))?;
    if html.trim().is_empty() {
        return Err(bad("index.html is empty."));
    }
    Ok((m.name, m.kit))
}

/// `fstatat` without following a link: whether `name` exists in `dir`.
fn exists_in(dir: &OwnedFd, name: &str) -> std::io::Result<bool> {
    let p = cpath(name)?;
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: fstatat on an owned descriptor, a NUL-terminated name and a stat buffer of the right size.
    let r = unsafe { libc::fstatat(dir.as_raw_fd(), p.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) };
    if r == 0 {
        return Ok(true);
    }
    let e = std::io::Error::last_os_error();
    if e.raw_os_error() == Some(libc::ENOENT) { Ok(false) } else { Err(e) }
}

fn mkdir_in(dir: &OwnedFd, name: &str) -> std::io::Result<()> {
    let p = cpath(name)?;
    // SAFETY: mkdirat on an owned descriptor and a NUL-terminated name.
    if unsafe { libc::mkdirat(dir.as_raw_fd(), p.as_ptr(), 0o755) } == 0 {
        return Ok(());
    }
    Err(std::io::Error::last_os_error())
}

fn rename_in(from_dir: &OwnedFd, from: &str, to_dir: &OwnedFd, to: &str) -> std::io::Result<()> {
    let (a, b) = (cpath(from)?, cpath(to)?);
    // SAFETY: renameat on owned descriptors and NUL-terminated names (a link is renamed, never followed).
    if unsafe { libc::renameat(from_dir.as_raw_fd(), a.as_ptr(), to_dir.as_raw_fd(), b.as_ptr()) } == 0 {
        return Ok(());
    }
    Err(std::io::Error::last_os_error())
}

/// Creates `name` in `dir` (it must not exist; never through a link) with `bytes`.
fn write_new(dir: &OwnedFd, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    let p = cpath(name)?;
    // SAFETY: openat on an owned descriptor and a NUL-terminated name; the descriptor is owned right away.
    let fd = unsafe { libc::openat(dir.as_raw_fd(), p.as_ptr(), libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC, 0o644 as libc::c_uint) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: fd is a fresh descriptor owned from here on.
    let mut f = unsafe { std::fs::File::from_raw_fd(fd) };
    f.write_all(bytes)?;
    f.sync_all()
}

fn stamp() -> String {
    let d = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    format!("{}{:03}", d.as_secs(), d.subsec_millis())
}

/// Looks in the folder now (real folders and links with a look's name), at most `MAX_LOOKS + 1` counted.
fn count_looks(dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    entries
        .take(500)
        .flatten()
        .filter(|e| valid_id(&e.file_name().to_string_lossy()) && e.file_type().is_ok_and(|t| t.is_dir() || t.is_symlink()))
        .take(MAX_LOOKS + 1)
        .count()
}

/// Checks the look and puts it in `<root>/looks/<id>/`. Without `replace` an existing look of that name is refused
/// (409); with it, the old folder moves to `.old/`.
pub fn put(root: &Path, id: &str, files: &Files, replace: bool) -> Result<Installed, Problem> {
    let (name, kit) = check(id, files)?;
    let dir = folder(root);
    std::fs::create_dir_all(&dir).map_err(|e| problem(StatusCode::INTERNAL_SERVER_ERROR, format!("The looks folder can't be made ({e}).")))?;
    let base = open_dir(&dir, None).map_err(|e| problem(StatusCode::INTERNAL_SERVER_ERROR, format!("The looks folder can't be opened ({e}).")))?;
    let io = |what: &str, e: std::io::Error| problem(StatusCode::INTERNAL_SERVER_ERROR, format!("{what} ({e})."));
    let there = exists_in(&base, id).map_err(|e| io("The looks folder can't be read", e))?;
    if there && !replace {
        return Err(problem(StatusCode::CONFLICT, format!("There is already a look named \"{id}\". Pick another name, or replace it on purpose (--replace / replace: true).")));
    }
    if !there && count_looks(&dir) >= MAX_LOOKS {
        return Err(problem(StatusCode::CONFLICT, format!("The looks folder already holds {MAX_LOOKS} looks, the most the Looks list shows. Remove one first.")));
    }
    let tmp = format!(".new-{id}-{}-{}", std::process::id(), stamp());
    mkdir_in(&base, &tmp).map_err(|e| io("A new folder can't be made in the looks folder", e))?;
    let cleanup = || {
        let _ = std::fs::remove_dir_all(dir.join(&tmp));
    };
    let written = (|| {
        let t = open_dir(&dir, Some((&base, &tmp)))?;
        write_new(&t, super::MANIFEST, &files.manifest)?;
        write_new(&t, super::PAGE, &files.page)
    })();
    if let Err(e) = written {
        cleanup();
        return Err(io("The look's files can't be written", e));
    }
    if there {
        let old = (|| {
            match mkdir_in(&base, OLD) {
                Ok(()) => {}
                Err(e) if e.raw_os_error() == Some(libc::EEXIST) => {}
                Err(e) => return Err(e),
            }
            // Opened without following a link: a `.old` link is refused (ELOOP / ENOTDIR).
            let old = open_dir(&dir, Some((&base, OLD)))?;
            let kept = format!("{id}-{}", stamp());
            rename_in(&base, id, &old, &kept)
        })();
        if let Err(e) = old {
            cleanup();
            return Err(io("The old look can't be moved aside", e));
        }
        prune_old(&dir.join(OLD), id);
    }
    if let Err(e) = rename_in(&base, &tmp, &base, id) {
        cleanup();
        return Err(match e.raw_os_error() {
            Some(libc::EEXIST) | Some(libc::ENOTEMPTY) => problem(StatusCode::CONFLICT, format!("A look named \"{id}\" appeared meanwhile; try again.")),
            _ => io("The look can't be put in place", e),
        });
    }
    Ok(Installed { id: id.to_string(), name, kit, replaced: there })
}

/// Keeps the newest `KEEP_OLD` backups of `id` in `.old/` (names `<id>-<millis>`); older ones are removed.
fn prune_old(old: &Path, id: &str) {
    let Ok(entries) = std::fs::read_dir(old) else { return };
    let prefix = format!("{id}-");
    let mut mine: Vec<(u128, String)> = entries
        .take(1000)
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            let t = n.strip_prefix(&prefix)?.parse::<u128>().ok()?;
            Some((t, n))
        })
        .collect();
    mine.sort();
    let drop = mine.len().saturating_sub(KEEP_OLD);
    for (_, n) in mine.into_iter().take(drop) {
        // remove_dir_all doesn't follow links inside what it removes.
        let _ = std::fs::remove_dir_all(old.join(n));
    }
}

/// The newest kept copy of `id` in `.old/` (`<id>-<millis>`), if any.
fn newest_old(old: &Path, id: &str) -> Option<String> {
    let entries = std::fs::read_dir(old).ok()?;
    let prefix = format!("{id}-");
    entries
        .take(1000)
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            let t = n.strip_prefix(&prefix)?.parse::<u128>().ok()?;
            Some((t, n))
        })
        .max()
        .map(|(_, n)| n)
}

/// `DELETE /api/looks/<id>` (the user only): moves the look's folder to `.old/<id>-<time>`, as a replace does, so
/// nothing is lost at once and `restore` can put it back (the newest three kept copies per look stay). Only a folder
/// (or a link with a look's name) directly in the looks folder whose name is a look's id can go: anything else
/// (built-in looks, which have no folder there, `.old`, the guide, dots, slashes) is 404. The folder is renamed
/// relative to the opened looks folder, never through a link.
pub fn remove(root: &Path, id: &str) -> Result<Value, Problem> {
    let gone = || problem(StatusCode::NOT_FOUND, "There is no look of yours with that name.");
    if !valid_id(id) {
        return Err(gone());
    }
    let dir = folder(root);
    let base = open_dir(&dir, None).map_err(|_| gone())?;
    let io = |what: &str, e: std::io::Error| problem(StatusCode::INTERNAL_SERVER_ERROR, format!("{what} ({e})."));
    let p = cpath(id).map_err(|_| gone())?;
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: fstatat on an owned descriptor, a NUL-terminated name and a stat buffer of the right size.
    if unsafe { libc::fstatat(base.as_raw_fd(), p.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
        return Err(gone());
    }
    let kind = st.st_mode & libc::S_IFMT;
    if kind != libc::S_IFDIR && kind != libc::S_IFLNK {
        return Err(gone());
    }
    match mkdir_in(&base, OLD) {
        Ok(()) => {}
        Err(e) if e.raw_os_error() == Some(libc::EEXIST) => {}
        Err(e) => return Err(io("The looks folder's .old folder can't be made", e)),
    }
    // Opened without following a link: a `.old` link is refused (ELOOP / ENOTDIR).
    let old = open_dir(&dir, Some((&base, OLD))).map_err(|e| io("The looks folder's .old folder can't be opened", e))?;
    let kept = format!("{id}-{}", stamp());
    rename_in(&base, id, &old, &kept).map_err(|e| match e.raw_os_error() {
        Some(libc::ENOENT) => gone(),
        _ => io("The look can't be moved aside", e),
    })?;
    prune_old(&dir.join(OLD), id);
    Ok(json!({ "id": id, "kept": format!("{OLD}/{kept}") }))
}

/// `POST /api/looks/<id>/restore` (the user only, the Looks list's Undo after a delete): puts the newest kept copy of
/// `id` from `.old/` back in place. 404 when there is none; 409 when a look of that name is there again, or the folder
/// already holds the most looks the list shows. The rename is one step, relative to the opened folders.
pub fn restore(root: &Path, id: &str) -> Result<Value, Problem> {
    let none = || problem(StatusCode::NOT_FOUND, "There is no kept copy of that look to put back.");
    if !valid_id(id) {
        return Err(none());
    }
    let dir = folder(root);
    let base = open_dir(&dir, None).map_err(|_| none())?;
    let old = open_dir(&dir, Some((&base, OLD))).map_err(|_| none())?;
    let io = |what: &str, e: std::io::Error| problem(StatusCode::INTERNAL_SERVER_ERROR, format!("{what} ({e})."));
    if exists_in(&base, id).map_err(|e| io("The looks folder can't be read", e))? {
        return Err(problem(StatusCode::CONFLICT, format!("There is a look named \"{id}\" again; its kept copy stays in the looks folder's .old folder.")));
    }
    if count_looks(&dir) >= MAX_LOOKS {
        return Err(problem(StatusCode::CONFLICT, format!("The looks folder already holds {MAX_LOOKS} looks, the most the Looks list shows. Remove one first.")));
    }
    let kept = newest_old(&dir.join(OLD), id).ok_or_else(none)?;
    rename_in(&old, &kept, &base, id).map_err(|e| match e.raw_os_error() {
        Some(libc::ENOENT) => none(),
        Some(libc::EEXIST) | Some(libc::ENOTEMPTY) => problem(StatusCode::CONFLICT, format!("A look named \"{id}\" appeared meanwhile; try again.")),
        _ => io("The kept copy can't be put back", e),
    })?;
    Ok(json!({ "id": id }))
}

/// `POST /api/looks` body (the page's "Make a copy to change"): `{id, name, description?, kit, html}`.
pub fn add_from_page(root: &Path, body: &[u8]) -> Result<Installed, Problem> {
    let v: Value = serde_json::from_slice(body).map_err(|_| problem(StatusCode::BAD_REQUEST, "The body must be JSON: {id, name, description, kit, html}."))?;
    let id = v.get("id").and_then(Value::as_str).unwrap_or("");
    let Some(html) = v.get("html").and_then(Value::as_str) else { return Err(problem(StatusCode::BAD_REQUEST, "html must be text.")) };
    let mut m = serde_json::Map::new();
    for k in ["name", "description", "kit"] {
        if let Some(x) = v.get(k).filter(|x| !x.is_null()) {
            m.insert(k.into(), x.clone());
        }
    }
    let files = Files { manifest: Value::Object(m).to_string().into_bytes(), page: html.as_bytes().to_vec() };
    put(root, id, &files, false)
}

#[cfg(test)]
#[path = "install_tests.rs"]
mod tests;
