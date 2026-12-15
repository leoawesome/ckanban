//! Looks (contracts/looks.md): other ways to draw the board. A user's look is a folder in `<data>/looks/<id>/` with a
//! `look.json` manifest and one `index.html`. This module lists them and hands a look's page to the board's page,
//! which runs it in a locked-down frame (web/src/features/looks/frame.ts). Only install.rs writes a look.
//!
//! - `GET /api/looks`: the looks in the folder, each with what is wrong with it if it can't be used.
//! - `GET /api/looks/<id>`: one look's manifest and its index.html as text.
//! - `POST /api/looks`: the page's "Make a copy to change" adds a look (the user only; install.rs, which also holds the
//!   install that `ckanban look install` and the MCP tool `install_look` use).
//! - `DELETE /api/looks/<id>`: the Looks list's Delete moves a look of the user's to `.old/` (the user only; no MCP
//!   tool or command deletes looks), and `POST /api/looks/<id>/restore` (its Undo) puts the newest kept copy back.
//!
//! The page is handed over as JSON data, never served as a page of the board's own address, so a look can't run with
//! the board's origin even if someone opens the address in a tab. Files are read safely: the id is a plain folder name
//! (no dots, slashes or escapes); the folder and its files are opened without following links (`O_NOFOLLOW`, relative
//! to the folder already opened, so a swap in between can't point elsewhere); only regular files with one name (no
//! hard links to files elsewhere) and at most `MAX_PAGE` bytes are read.
//!
//! At start-up the guide to writing a look (contracts/looks.md) is copied to `<data>/looks/GUIDE.md`, so a Claude run
//! can read it there. To take looks out of ckanban: remove this folder, its two lines in main.rs and board_mode.rs,
//! and web/src/features/looks/; nothing else depends on them and no other data file mentions them.

use std::ffi::CString;
use std::fs::File;
use std::io::Read;
use std::os::fd::{FromRawFd, OwnedFd, AsRawFd};
use std::path::{Path, PathBuf};

use bytes::Bytes;
use hyper::header::HeaderValue;
use hyper::{Method, Response, StatusCode};
use serde_json::{Value, json};

use crate::web::{Body, full};

/// The guide, kept in contracts/ with the rest of the written contract.
pub const GUIDE: &str = include_str!("../../../contracts/looks.md");
/// The guide's name in the looks folder.
pub const GUIDE_NAME: &str = "GUIDE.md";
/// The manifest's name in a look's folder.
pub const MANIFEST: &str = "look.json";
/// A look's page.
pub const PAGE: &str = "index.html";
/// The biggest index.html read (pictures inlined as data: URLs make pages big; more than this is a mistake).
pub const MAX_PAGE: u64 = 2 * 1024 * 1024;
/// The biggest look.json read.
pub const MAX_MANIFEST: u64 = 16 * 1024;
/// Looks listed at most (a folder of looks is small; the cap keeps a stray folder of thousands from slowing the page).
pub const MAX_LOOKS: usize = 50;
/// Folder entries looked at, at most, while listing.
const MAX_SCAN: usize = 500;
const MAX_NAME: usize = 40;
const MAX_DESCRIPTION: usize = 140;

/// The looks folder in the data folder.
pub fn folder(root: &Path) -> PathBuf {
    root.join("looks")
}

/// A look's id: its folder name, lowercase letters, digits, `-` and `_`, starting with a letter or digit, at most 48.
pub fn valid_id(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty()
        && b.len() <= 48
        && b[0].is_ascii_lowercase() | b[0].is_ascii_digit()
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-' || *c == b'_')
}

/// Which looks route a request is, if any: the list, one look (its raw id, checked when answered), or another path
/// under `/api/looks` (a 404, so nothing else answers it).
#[derive(Debug, PartialEq)]
pub enum Route {
    List,
    /// `POST /api/looks`: add a look (the caller must be the user, checked by the server first).
    Add,
    One(String),
    /// `DELETE /api/looks/<id>`: move a look of the user's to `.old/` (the user only, checked by the server first).
    Delete(String),
    /// `POST /api/looks/<id>/restore`: put the newest kept copy back (the user only, the Looks list's Undo).
    Restore(String),
    NotFound,
}

pub fn route_of(method: &Method, path: &str) -> Option<Route> {
    let rest = path.strip_prefix("/api/looks")?;
    if !(rest.is_empty() || rest.starts_with('/')) {
        return None;
    }
    if method == Method::POST && matches!(rest, "" | "/") {
        return Some(Route::Add);
    }
    if method == Method::DELETE {
        return Some(match rest.get(1..).map(|r| r.strip_suffix('/').unwrap_or(r)) {
            Some(id) if valid_id(id) => Route::Delete(id.to_string()),
            _ => Route::NotFound,
        });
    }
    if method == Method::POST {
        return Some(match rest.get(1..).and_then(|r| r.strip_suffix("/restore")) {
            Some(id) if valid_id(id) => Route::Restore(id.to_string()),
            _ => Route::NotFound,
        });
    }
    if method != Method::GET {
        return Some(Route::NotFound);
    }
    Some(match rest {
        "" | "/" => Route::List,
        _ => match rest[1..].strip_suffix('/').unwrap_or(&rest[1..]) {
            id if valid_id(id) => Route::One(id.to_string()),
            _ => Route::NotFound,
        },
    })
}

/// The answer to a looks route (blocking file reads: call it on the blocking pool).
pub fn answer(root: &Path, route: Route) -> Response<Body> {
    match route {
        Route::List => respond(StatusCode::OK, &list(root)),
        Route::One(id) => match read_look(&folder(root), &id, true) {
            Ok(look) => respond(StatusCode::OK, &look),
            Err(Problem { status, text }) => respond(status, &json!({ "error": text })),
        },
        Route::NotFound => respond(StatusCode::NOT_FOUND, &json!({ "error": "not found" })),
        // The user-only routes are answered by `answer_add` and `answer_user` once the server checked the caller.
        Route::Add | Route::Delete(_) | Route::Restore(_) => respond(StatusCode::NOT_FOUND, &json!({ "error": "not found" })),
    }
}

/// The answer to `DELETE /api/looks/<id>` or `POST /api/looks/<id>/restore` from the user (blocking file work: call it
/// on the blocking pool). Any other route is 404.
pub fn answer_user(root: &Path, route: Route) -> Response<Body> {
    let done = match route {
        Route::Delete(id) => install::remove(root, &id),
        Route::Restore(id) => install::restore(root, &id),
        _ => Err(problem(StatusCode::NOT_FOUND, "not found")),
    };
    match done {
        Ok(v) => respond(StatusCode::OK, &v),
        Err(Problem { status, text }) => respond(status, &json!({ "error": text })),
    }
}

/// The answer to `POST /api/looks` from the user (blocking file writes: call it on the blocking pool).
pub fn answer_add(root: &Path, body: &[u8]) -> Response<Body> {
    match install::add_from_page(root, body) {
        Ok(done) => respond(StatusCode::CREATED, &done.json()),
        Err(Problem { status, text }) => respond(status, &json!({ "error": text })),
    }
}

/// JSON with headers that keep it data: no sniffing it as a page, and a sandbox if it is opened in a tab anyway.
fn respond(status: StatusCode, v: &Value) -> Response<Body> {
    let mut r = Response::new(full(Bytes::from(v.to_string())));
    *r.status_mut() = status;
    let h = r.headers_mut();
    h.insert("content-type", HeaderValue::from_static("application/json"));
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert("content-security-policy", HeaderValue::from_static("sandbox; default-src 'none'"));
    h.insert("cache-control", HeaderValue::from_static("no-store"));
    r
}

#[derive(Debug)]
pub struct Problem {
    pub status: StatusCode,
    pub text: String,
}

fn problem(status: StatusCode, text: impl Into<String>) -> Problem {
    Problem { status, text: text.into() }
}

/// `GET /api/looks`: every look folder (up to MAX_LOOKS, by name), usable or not. A folder that can't be used says
/// why in plain words, so the Looks list can show it.
pub fn list(root: &Path) -> Value {
    let dir = folder(root);
    let mut ids: Vec<String> = Vec::new();
    let mut odd: Vec<String> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for e in entries.take(MAX_SCAN).flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            // Files (the guide, notes) aren't looks; a link to a folder is listed so the user hears why it can't load.
            let Ok(ft) = e.file_type() else { continue };
            if !(ft.is_dir() || ft.is_symlink()) {
                continue;
            }
            if valid_id(&name) { ids.push(name) } else { odd.push(name) }
        }
    }
    ids.sort();
    odd.sort();
    let total = ids.len() + odd.len();
    let mut looks: Vec<Value> = Vec::new();
    for id in ids.iter().take(MAX_LOOKS) {
        looks.push(match read_look(&dir, id, false) {
            Ok(mut v) => {
                if let Some(o) = v.as_object_mut() {
                    o.insert("ok".into(), json!(true));
                    o.insert("problem".into(), Value::Null);
                }
                v
            }
            Err(p) => json!({ "id": id, "name": id, "description": "", "kit": null, "ok": false, "problem": p.text }),
        });
    }
    for name in odd.iter().take(MAX_LOOKS.saturating_sub(looks.len())) {
        let shown: String = name.chars().take(48).collect();
        looks.push(json!({
            "id": null, "name": shown, "description": "", "kit": null, "ok": false,
            "problem": "The folder name can't be a look's name: use only a-z, 0-9, - and _ (up to 48).",
        }));
    }
    json!({
        "folder": dir.to_string_lossy(),
        "guide": dir.join(GUIDE_NAME).to_string_lossy(),
        "looks": looks,
        "more": total.saturating_sub(looks.len()),
        // The board's kit and what each kit added (the guide's "What's new for looks"), for the update notice.
        "boardKit": install::kit(),
        "whatsNew": install::whats_new().iter().map(|(kit, text)| json!({ "kit": kit, "text": text })).collect::<Vec<_>>(),
    })
}

/// One look: its manifest's fields and its page. Errors say what to fix.
pub fn read_look(dir: &Path, id: &str, with_page: bool) -> Result<Value, Problem> {
    if !valid_id(id) {
        return Err(problem(StatusCode::NOT_FOUND, "not found"));
    }
    let base = open_dir(dir, None).map_err(|_| problem(StatusCode::NOT_FOUND, "No looks folder yet"))?;
    let look = open_dir(dir, Some((&base, id))).map_err(|e| match e.raw_os_error() {
        Some(libc::ELOOP) | Some(libc::ENOTDIR) => problem(StatusCode::UNPROCESSABLE_ENTITY, "The look's folder is a link or not a folder; a look must be a real folder in the looks folder."),
        _ => problem(StatusCode::NOT_FOUND, "not found"),
    })?;
    let manifest = read_in(&look, MANIFEST, MAX_MANIFEST)?;
    let m = parse_manifest(&manifest, id)?;
    if !with_page {
        // The list only checks the page (a real file, not too big); reading up to MAX_LOOKS pages of 2 MB to drop them
        // would make every open of the Looks list slow. Its text is checked when the look is used.
        open_in(&look, PAGE, MAX_PAGE)?;
        return Ok(json!({ "id": id, "name": m.name, "description": m.description, "kit": m.kit }));
    }
    let page = read_in(&look, PAGE, MAX_PAGE)?;
    let html = String::from_utf8(page).map_err(|_| problem(StatusCode::UNPROCESSABLE_ENTITY, "index.html isn't UTF-8 text."))?;
    Ok(json!({ "id": id, "name": m.name, "description": m.description, "kit": m.kit, "html": html }))
}

struct Manifest {
    name: String,
    description: String,
    kit: u64,
}

/// One line of plain text: control characters become spaces, runs of spaces one, trimmed, at most `max` characters.
fn one_line(s: &str, max: usize) -> String {
    let flat: String = s.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let words: Vec<&str> = flat.split_whitespace().collect();
    words.join(" ").chars().take(max).collect()
}

fn parse_manifest(bytes: &[u8], id: &str) -> Result<Manifest, Problem> {
    let bad = |why: &str| problem(StatusCode::UNPROCESSABLE_ENTITY, format!("look.json {why}"));
    let v: Value = serde_json::from_slice(bytes).map_err(|e| bad(&format!("isn't valid JSON ({e}).")))?;
    let Some(o) = v.as_object() else { return Err(bad("must be an object like {\"name\": \"…\", \"kit\": 1}.")) };
    let name = match o.get("name") {
        None => id.to_string(),
        Some(Value::String(s)) => one_line(s, MAX_NAME),
        Some(_) => return Err(bad("\"name\" must be text.")),
    };
    let description = match o.get("description") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => one_line(s, MAX_DESCRIPTION),
        Some(_) => return Err(bad("\"description\" must be text.")),
    };
    let kit = match o.get("kit") {
        Some(Value::Number(n)) if n.as_u64().is_some_and(|k| k >= 1) => n.as_u64().unwrap_or(1),
        _ => return Err(bad("needs \"kit\": the kit version it was written for, a whole number such as 1.")),
    };
    Ok(Manifest { name: if name.is_empty() { id.to_string() } else { name }, description, kit })
}

fn cpath(s: &str) -> std::io::Result<CString> {
    CString::new(s).map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))
}

/// Opens a folder: `dir` itself (it may be a link: the user's choice of where the data folder lives), or `name` inside
/// an opened folder, never following a link there.
fn open_dir(dir: &Path, inside: Option<(&OwnedFd, &str)>) -> std::io::Result<OwnedFd> {
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC;
    // SAFETY: plain open/openat calls on NUL-terminated paths; the returned descriptor is owned right away.
    let fd = unsafe {
        match inside {
            None => {
                let p = cpath(&dir.to_string_lossy())?;
                libc::open(p.as_ptr(), flags)
            }
            Some((base, name)) => {
                let p = cpath(name)?;
                libc::openat(base.as_raw_fd(), p.as_ptr(), flags | libc::O_NOFOLLOW)
            }
        }
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: fd is a fresh descriptor this function owns.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

/// Opens `name` in an opened folder: not through a link, only a regular file with one name, at most `max` bytes.
fn open_in(dir: &OwnedFd, name: &str, max: u64) -> Result<File, Problem> {
    let unusable = |why: String| problem(StatusCode::UNPROCESSABLE_ENTITY, why);
    let p = cpath(name).map_err(|_| problem(StatusCode::NOT_FOUND, "not found"))?;
    // O_NONBLOCK: a named pipe in its place must not hang the open; it is refused below as not a regular file.
    // SAFETY: openat on an owned folder descriptor and a NUL-terminated name.
    let fd = unsafe { libc::openat(dir.as_raw_fd(), p.as_ptr(), libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK) };
    if fd < 0 {
        let e = std::io::Error::last_os_error();
        return Err(match e.raw_os_error() {
            Some(libc::ENOENT) => unusable(format!("No {name} in the look's folder.")),
            Some(libc::ELOOP) => unusable(format!("{name} is a link; a look's files must be real files in its folder.")),
            _ => unusable(format!("{name} can't be read ({e}).")),
        });
    }
    // SAFETY: fd is a fresh descriptor owned from here on.
    let f = unsafe { File::from_raw_fd(fd) };
    let meta = f.metadata().map_err(|e| unusable(format!("{name} can't be read ({e}).")))?;
    if !meta.is_file() {
        return Err(unusable(format!("{name} isn't a regular file.")));
    }
    if std::os::unix::fs::MetadataExt::nlink(&meta) > 1 {
        return Err(unusable(format!("{name} has another name elsewhere (a hard link); copy the file into the look's folder instead.")));
    }
    if meta.len() > max {
        return Err(too_big(name, max));
    }
    Ok(f)
}

fn too_big(name: &str, max: u64) -> Problem {
    problem(StatusCode::PAYLOAD_TOO_LARGE, format!("{name} is too big (at most {} KB).", max / 1024))
}

/// Reads `name` in an opened folder, checked as `open_in` does.
fn read_in(dir: &OwnedFd, name: &str, max: u64) -> Result<Vec<u8>, Problem> {
    let mut f = open_in(dir, name, max)?;
    let mut out = Vec::new();
    f.by_ref().take(max + 1).read_to_end(&mut out).map_err(|e| problem(StatusCode::UNPROCESSABLE_ENTITY, format!("{name} can't be read ({e}).")))?;
    if out.len() as u64 > max {
        return Err(too_big(name, max));
    }
    Ok(out)
}

/// Start-up: makes the looks folder and puts the current guide in it (only when it changed; a new file put in place
/// with a rename, so a link at that name is replaced, never written through).
pub fn install_guide(root: &Path) -> std::io::Result<()> {
    let dir = folder(root);
    std::fs::create_dir_all(&dir)?;
    let at = dir.join(GUIDE_NAME);
    let same = std::fs::symlink_metadata(&at).is_ok_and(|m| m.is_file()) && std::fs::read(&at).is_ok_and(|b| b == GUIDE.as_bytes());
    if same {
        return Ok(());
    }
    let tmp = dir.join(format!(".{GUIDE_NAME}.{}.tmp", std::process::id()));
    std::fs::write(&tmp, GUIDE)?;
    std::fs::rename(&tmp, &at).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

pub mod install;
pub mod who;

#[cfg(test)]
mod tests;
