//! Files anywhere on this Mac, for the board's owner only: finding the ones a chat names, showing one, saving a small
//! change, and what may be opened with its usual app. Who may ask is decided before any of this is called
//! (`rust/src/mac_files.rs`); the rules for everybody else are in `files.rs`. All of it is blocking file work: callers
//! run it off the runtime (`spawn_blocking`).

use std::io::{Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::files::{FileError, FileRoot, MAX_VIEW_BYTES, find_in_roots, resolve_inside};

fn err(status: u16, message: impl Into<String>) -> FileError {
    FileError { status, message: message.into() }
}

/// Something a message names, looked up for the owner.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    /// "ticket", "project" or "outputs" as in `files.rs`, "mac" for anywhere else.
    pub root: &'static str,
    /// The folder `rel` is in; for "mac" the one that holds it.
    pub dir: PathBuf,
    pub rel: String,
    /// The real place, links resolved.
    pub path: PathBuf,
    pub folder: bool,
}

impl Found {
    pub fn json(&self) -> Value {
        json!({ "root": self.root, "rel": self.rel, "path": self.path.to_string_lossy(), "kind": if self.folder { "folder" } else { "file" }, "runs": if self.folder { RUNS.contains(&ending(&self.path).as_str()) } else { runs_by_name(&self.path) } })
    }
}

/// A look at a path under these may ask another computer or wait for a device.
fn far(p: &Path) -> bool {
    p.is_absolute() && matches!(p.components().nth(1), Some(std::path::Component::Normal(first)) if ["net", "dev", "proc"].iter().any(|x| first.eq_ignore_ascii_case(x)))
}

/// A file or folder a message names: in one of `roots` first, as for everybody, else a whole address ("/..." or "~/...")
/// anywhere on this Mac. None when it is missing, neither file nor folder, or has "..".
pub fn find(roots: &[FileRoot], written: &str, home: &Path) -> Option<Found> {
    let w = written.trim();
    if w.is_empty() || w.contains('\0') || w.split(['/', '\\']).any(|p| p == "..") || far(Path::new(w)) {
        return None;
    }
    if let Some(f) = find_in_roots(roots, w, home) {
        return Some(Found { root: f.root, dir: f.dir, rel: f.rel, path: f.file, folder: false });
    }
    let whole = if let Some(rest) = w.strip_prefix("~/") {
        Some(home.join(rest))
    } else {
        w.starts_with('/').then(|| PathBuf::from(w))
    };
    let (root, path) = match whole {
        Some(p) => ("mac", std::fs::canonicalize(p).ok()?),
        // A folder of the project; a file there was found above.
        None => roots.iter().find_map(|r| resolve_inside(&r.dir, w.strip_prefix("./").unwrap_or(w)).ok().filter(|p| p.is_dir()).map(|p| (r.name, p)))?,
    };
    if far(&path) {
        return None; // a link there
    }
    let meta = std::fs::metadata(&path).ok()?;
    if !meta.is_file() && !meta.is_dir() {
        return None;
    }
    let dir = path.parent().unwrap_or(Path::new("/")).to_path_buf();
    let rel = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    Some(Found { root, dir, rel, path, folder: meta.is_dir() })
}

// ---- what a file's bytes say ----

/// How a text file's letters are written down.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Encoding {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
    /// Older Windows files. Every byte is one letter, so what isn't touched comes back as it was.
    Windows1252,
}

/// What the bytes 0x80 to 0x9f are in Windows-1252; the five it leaves out stand for themselves, as in browsers.
const W1252: [char; 32] = [
    '\u{20ac}', '\u{81}', '\u{201a}', '\u{192}', '\u{201e}', '\u{2026}', '\u{2020}', '\u{2021}', '\u{2c6}', '\u{2030}', '\u{160}', '\u{2039}', '\u{152}', '\u{8d}', '\u{17d}',
    '\u{8f}', '\u{90}', '\u{2018}', '\u{2019}', '\u{201c}', '\u{201d}', '\u{2022}', '\u{2013}', '\u{2014}', '\u{2dc}', '\u{2122}', '\u{161}', '\u{203a}', '\u{153}', '\u{9d}',
    '\u{17e}', '\u{178}',
];

/// The text in `bytes` and how it is written; None when it isn't text.
pub fn decode(bytes: &[u8]) -> Option<(String, Encoding)> {
    let wide = |rest: &[u8], little: bool| -> Option<String> {
        if rest.len() % 2 != 0 {
            return None;
        }
        let units: Vec<u16> = rest.chunks_exact(2).map(|c| if little { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) }).collect();
        String::from_utf16(&units).ok().filter(|t| !t.contains('\0'))
    };
    if let Some(rest) = bytes.strip_prefix(b"\xff\xfe") {
        return wide(rest, true).map(|t| (t, Encoding::Utf16Le));
    }
    if let Some(rest) = bytes.strip_prefix(b"\xfe\xff") {
        return wide(rest, false).map(|t| (t, Encoding::Utf16Be));
    }
    if bytes.contains(&0) {
        return None;
    }
    if let Some(rest) = bytes.strip_prefix(b"\xef\xbb\xbf") {
        return std::str::from_utf8(rest).ok().map(|t| (t.to_string(), Encoding::Utf8Bom));
    }
    match std::str::from_utf8(bytes) {
        Ok(t) => Some((t.to_string(), Encoding::Utf8)),
        Err(_) => Some((bytes.iter().map(|&b| if (0x80..0xa0).contains(&b) { W1252[b as usize - 0x80] } else { b as char }).collect(), Encoding::Windows1252)),
    }
}

/// `text` in `encoding`; Err: the first letter it can't hold.
pub fn encode(text: &str, encoding: Encoding) -> Result<Vec<u8>, char> {
    Ok(match encoding {
        Encoding::Utf8 => text.as_bytes().to_vec(),
        Encoding::Utf8Bom => [b"\xef\xbb\xbf", text.as_bytes()].concat(),
        Encoding::Utf16Le => [0xff, 0xfe].into_iter().chain(text.encode_utf16().flat_map(u16::to_le_bytes)).collect(),
        Encoding::Utf16Be => [0xfe, 0xff].into_iter().chain(text.encode_utf16().flat_map(u16::to_be_bytes)).collect(),
        Encoding::Windows1252 => text
            .chars()
            .map(|c| match c as u32 {
                n if n < 0x80 || (0xa0..0x100).contains(&n) => Ok(n as u8),
                _ => W1252.iter().position(|w| *w == c).map(|i| 0x80 + i as u8).ok_or(c),
            })
            .collect::<Result<_, _>>()?,
    })
}

/// A text's lines, each with its own ending ("\r\n", "\n", "\r", "" for the last).
fn lines(text: &str) -> Vec<(&str, &str)> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(i) = rest.find(['\r', '\n']) {
        let end = if rest[i..].starts_with("\r\n") { 2 } else { 1 };
        out.push((&rest[..i], &rest[i..i + end]));
        rest = &rest[i + end..];
    }
    out.push((rest, ""));
    out
}

/// `text` (from a text box, which only knows "\n") with the line endings `old` has. In a file that mixes them a line that
/// was there keeps its own, and a new one gets the most common.
pub fn with_endings(text: &str, old: &str) -> String {
    let was = lines(old);
    let count = |e: &str| was.iter().filter(|l| l.1 == e).count();
    let usual = ["\n", "\r\n", "\r"].into_iter().max_by_key(|e| (count(e), *e == "\n")).unwrap_or("\n");
    let plain = lines(text);
    let mixed = was.iter().any(|l| !l.1.is_empty() && l.1 != usual);
    // The same first and last lines are the same lines; between them the next one with the same words is.
    let same = |(a, b): &(&(&str, &str), &(&str, &str))| a.0 == b.0;
    let head = if mixed { was.iter().zip(&plain).take_while(same).count() } else { 0 };
    let tail = if mixed { was[head..].iter().rev().zip(plain[head..].iter().rev()).take_while(same).count() } else { 0 };
    let mut middle: std::collections::HashMap<&str, std::collections::VecDeque<usize>> = Default::default();
    if mixed {
        for (i, l) in was.iter().enumerate().take(was.len() - tail).skip(head) {
            middle.entry(l.0).or_default().push_back(i);
        }
    }
    let mut from = head;
    let mut out = String::with_capacity(text.len() + plain.len());
    for (i, (line, end)) in plain.iter().enumerate() {
        out.push_str(line);
        if end.is_empty() {
            continue;
        }
        let kept = if !mixed {
            None
        } else if i < head {
            Some(i)
        } else if i >= plain.len() - tail {
            Some(was.len() - (plain.len() - i))
        } else {
            let at = middle.get_mut(line).and_then(|q| {
                while q.front().is_some_and(|p| *p < from) {
                    q.pop_front();
                }
                q.pop_front()
            });
            if let Some(p) = at {
                from = p + 1;
            }
            at
        };
        out.push_str(kept.map(|p| was[p].1).filter(|e| !e.is_empty()).unwrap_or(usual));
    }
    out
}

fn version_of(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// A file's bytes, at most `MAX_VIEW_BYTES`: Err(None) for a bigger one.
fn small(path: &Path) -> Result<Result<Vec<u8>, u64>, FileError> {
    let f = std::fs::File::open(path).map_err(reading)?;
    let meta = f.metadata().map_err(reading)?;
    if !meta.is_file() {
        return Err(err(400, "not a file"));
    }
    if meta.len() > MAX_VIEW_BYTES {
        return Ok(Err(meta.len()));
    }
    let mut buf = Vec::with_capacity(meta.len() as usize);
    f.take(MAX_VIEW_BYTES + 1).read_to_end(&mut buf).map_err(reading)?;
    Ok(if buf.len() as u64 > MAX_VIEW_BYTES { Err(buf.len() as u64) } else { Ok(buf) })
}

fn reading(e: std::io::Error) -> FileError {
    match e.kind() {
        std::io::ErrorKind::NotFound => err(404, GONE),
        std::io::ErrorKind::PermissionDenied => err(423, "this computer doesn't let the board read this file"),
        _ => err(500, e.to_string()),
    }
}

pub const GONE: &str = "this file isn't there any more";

/// Whether a file has a second name elsewhere (a hard link): the new file would take the place of this name alone.
fn twice(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.nlink() > 1)
}

/// Whether the board's user may write to this file.
fn writable(path: &Path) -> bool {
    let Ok(c) = std::ffi::CString::new(path.as_os_str().as_bytes()) else { return false };
    // SAFETY: `c` is a NUL-terminated string that lives through the call.
    unsafe { libc::access(c.as_ptr(), libc::W_OK) == 0 }
}

/// What the reader shows: the shape of `read_file_for_view`, whether it can be edited, and whether opening it runs it.
pub fn view(f: &Found) -> Result<Value, FileError> {
    let mut v = json!({ "path": f.rel, "content": null, "binary": false, "tooLarge": false, "root": f.root, "dir": f.dir.to_string_lossy(), "editable": false, "locked": !writable(&f.path) || twice(&f.path), "runs": runs(&f.path) });
    match small(&f.path)? {
        Err(size) => {
            v["size"] = json!(size);
            v["tooLarge"] = json!(true);
        }
        Ok(bytes) => {
            v["size"] = json!(bytes.len());
            match decode(&bytes) {
                Some((text, _)) => {
                    v["content"] = json!(text);
                    v["editable"] = json!(v["locked"] == json!(false));
                }
                None => v["binary"] = json!(true),
            }
        }
    }
    Ok(v)
}

/// The text to edit, just as it is in the file, and its version for `save`.
pub fn text_to_edit(path: &Path) -> Result<Value, FileError> {
    let bytes = small(path)?.map_err(|_| err(413, "this file is too big to edit here"))?;
    let (text, _) = decode(&bytes).ok_or_else(|| err(415, "this file isn't text, so it can't be edited here"))?;
    Ok(json!({ "text": text, "version": version_of(&bytes) }))
}

/// Why nothing was saved.
#[derive(Debug, PartialEq, Eq)]
pub enum NotSaved {
    /// Somebody else changed the file meanwhile: its version now.
    Changed(String),
    Error(FileError),
}

impl From<FileError> for NotSaved {
    fn from(e: FileError) -> Self {
        NotSaved::Error(e)
    }
}

/// A new file beside the old one, removed again unless it took its place.
struct Beside(Option<PathBuf>);

impl Drop for Beside {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = std::fs::remove_file(p);
        }
    }
}

/// Saves `text` (its lines end in "\n") over the file at `path` (a real place, no link) while it still is `version`, and
/// gives the new version. The new text is written whole to a file beside it, which then takes its place in one step, so a
/// reader or a crash never meets half of it. Permissions, line endings and encoding stay.
pub fn save(path: &Path, text: &str, version: &str) -> Result<String, NotSaved> {
    let old = small(path)?.map_err(|_| err(413, "this file has grown too big to edit here"))?;
    let now = version_of(&old);
    if now != version {
        // The same text again: its first save went in, and the answer got lost on the way.
        let there = decode(&old).is_some_and(|(was, e)| encode(&with_endings(text, &was), e).is_ok_and(|b| b == old));
        return if there { Ok(now) } else { Err(NotSaved::Changed(now)) };
    }
    let (was, encoding) = decode(&old).ok_or_else(|| err(415, "this file isn't text any more, so it can't be edited here"))?;
    let new = encode(&with_endings(text, &was), encoding)
        .map_err(|c| err(422, format!("this file is written in an older text encoding that has no “{c}”. Take that character out, then save again")))?;
    if new.len() as u64 > MAX_VIEW_BYTES {
        return Err(err(413, "this text is too long to save here (1 MB at most)").into());
    }
    if new == old {
        return Ok(now);
    }
    if !writable(path) {
        return Err(err(403, "this file is locked for changes on this computer").into());
    }
    if twice(path) {
        return Err(err(403, "this file has a second name in another folder, and saving here would part the two").into());
    }
    let cant = |e: std::io::Error| match e.kind() {
        std::io::ErrorKind::PermissionDenied => err(403, "this computer doesn't let the board change files in this folder"),
        std::io::ErrorKind::StorageFull => err(507, "the disk is full"),
        _ => err(500, e.to_string()),
    };
    let original = std::fs::File::open(path).map_err(reading)?;
    let meta = original.metadata().map_err(reading)?;
    // SAFETY: no arguments, no memory.
    if meta.uid() != unsafe { libc::geteuid() } {
        // The file put in its place would be the board user's own.
        return Err(err(403, "this file belongs to another user of this computer").into());
    }
    let dir = path.parent().ok_or_else(|| err(400, "not a file"))?;
    let mut raw = [0u8; 8];
    std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut raw)).map_err(cant)?;
    let name = path.file_name().map(|n| n.to_string_lossy().chars().take(60).collect::<String>()).unwrap_or_default();
    let beside = dir.join(format!(".{name}.ckanban-{}", raw.iter().map(|b| format!("{b:02x}")).collect::<String>()));
    // Only this user can read it until it has the old one's permissions.
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&beside).map_err(cant)?;
    let mut keep = Beside(Some(beside.clone()));
    f.write_all(&new).map_err(cant)?;
    copy_marks(&original, &f, &meta).map_err(cant)?;
    f.sync_all().map_err(cant)?;
    // A last look, as close to the change as it gets.
    let again = std::fs::read(path).map_err(reading)?;
    if again != old {
        return Err(NotSaved::Changed(version_of(&again)));
    }
    std::fs::rename(&beside, path).map_err(cant)?;
    keep.0 = None;
    Ok(version_of(&new))
}

/// The old file's permissions, group, access list and Finder marks on the new one.
fn copy_marks(from: &std::fs::File, to: &std::fs::File, meta: &std::fs::Metadata) -> std::io::Result<()> {
    if to.metadata()?.gid() != meta.gid() {
        // Not in that group any more: it then stays the folder's, as with any new file.
        let _ = std::os::unix::fs::fchown(to, None, Some(meta.gid()));
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: both files are open through the call; no state is passed.
        let r = unsafe { libc::fcopyfile(from.as_raw_fd(), to.as_raw_fd(), std::ptr::null_mut(), libc::COPYFILE_ACL | libc::COPYFILE_XATTR) };
        // A disk that knows neither has none to lose.
        if r != 0 && std::io::Error::last_os_error().raw_os_error() != Some(libc::ENOTSUP) {
            return Err(std::io::Error::last_os_error());
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = from;
    to.set_permissions(std::fs::Permissions::from_mode(meta.permissions().mode() & 0o7777))
}

// ---- what may be opened with its usual app ----

/// Endings whose usual app runs the file, or that only point at something else to open.
const RUNS: &[&str] = &[
    "app", "command", "tool", "sh", "bash", "zsh", "fish", "csh", "ksh", "terminal", "workflow", "action", "scpt", "scptd", "applescript", "jxa", "osax", "shortcut", "pkg", "mpkg", "dmg", "iso",
    "sparsebundle", "sparseimage", "prefpane", "saver", "kext", "plugin", "bundle", "framework", "dylib", "so", "o", "jar", "jnlp", "class", "py", "pyw", "pyc", "pyz", "rb", "pl", "php", "lua", "tcl", "exe",
    "bat", "cmd", "com", "msi", "ps1", "vbs", "appimage", "desktop", "run", "mobileconfig", "provisionprofile", "webloc", "inetloc", "fileloc", "url", "ftploc", "afploc", "vncloc", "term", "tcsh",
    "configprofile", "img", "cdr", "smi", "toast",
];

/// Endings with an app of their own that shows them: the "may run" mark, which copies from other disks often carry, does nothing there.
const SHOWN: &[&str] = &[
    "md", "markdown", "txt", "csv", "tsv", "json", "log", "pdf", "png", "jpg", "jpeg", "gif", "webp", "heic", "tiff", "bmp", "svg", "mp3", "m4a", "wav", "aiff", "mp4", "mov", "m4v", "doc", "docx", "xls", "xlsx",
    "ppt", "pptx", "pages", "numbers", "key", "rtf", "odt", "ods", "odp", "epub", "html", "htm", "xml", "yaml", "yml", "css", "ics", "vcf", "zip",
];

fn ending(path: &Path) -> String {
    path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// Whether opening it would run something, by its name and its "may run" mark alone: for lists, without reading files.
pub fn runs_by_name(path: &Path) -> bool {
    let e = ending(path);
    RUNS.contains(&e.as_str()) || (!SHOWN.contains(&e.as_str()) && std::fs::metadata(path).map(|m| m.permissions().mode() & 0o111 != 0).unwrap_or(true))
}

/// `runs_by_name`, also by how the file begins: a script or program without an ending of its own. One that can't be read counts.
pub fn runs(path: &Path) -> bool {
    if runs_by_name(path) {
        return true;
    }
    if marked(path) {
        return true;
    }
    let mut head = Vec::new();
    if std::fs::File::open(path).and_then(|f| f.take(12).read_to_end(&mut head)).is_err() {
        return true;
    }
    // The last one is a Finder alias: it opens whatever it points at, whatever its own name says.
    const PROGRAMS: [&[u8]; 10] = [b"#!", b"MZ", b"\x7fELF", b"\xcf\xfa\xed\xfe", b"\xce\xfa\xed\xfe", b"\xfe\xed\xfa\xcf", b"\xfe\xed\xfa\xce", b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf", b"book\0\0\0\0mark"];
    PROGRAMS.iter().any(|p| head.starts_with(p))
}

/// A Finder alias, or a file with an app of its own chosen in Finder ("Open with"), which may be Terminal: neither opens
/// with what its ending says.
#[cfg(target_os = "macos")]
fn marked(path: &Path) -> bool {
    let Ok(c) = std::ffi::CString::new(path.as_os_str().as_bytes()) else { return true };
    let read = |name: &std::ffi::CStr, into: &mut [u8]| {
        let to = if into.is_empty() { std::ptr::null_mut() } else { into.as_mut_ptr().cast() };
        // SAFETY: both strings end in NUL, and `to` is null or as long as is said.
        unsafe { libc::getxattr(c.as_ptr(), name.as_ptr(), to, into.len(), 0, 0) }
    };
    let mut info = [0u8; 32];
    let alias = read(c"com.apple.FinderInfo", &mut info) >= 10 && info[8] & 0x80 != 0;
    // With no room given the answer is only how long it is.
    alias || read(c"com.apple.LaunchServices.OpenWith", &mut []) >= 0
}
#[cfg(not(target_os = "macos"))]
fn marked(_: &Path) -> bool {
    false
}

pub const WOULD_RUN: &str = "opening this file would run it, so the board only shows it in its folder";

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn at(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let p = dir.join(name);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, bytes).unwrap();
        fs::canonicalize(p).unwrap()
    }
    fn version(p: &Path) -> String {
        text_to_edit(p).unwrap()["version"].as_str().unwrap().to_string()
    }
    fn left(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        v.sort();
        v
    }

    #[test]
    fn finds_anywhere_but_the_tickets_folders_first() {
        let t = tempfile::tempdir().unwrap();
        let home = fs::canonicalize(t.path()).unwrap();
        at(&home, "project/src/a.ts", b"");
        at(&home, ".config/notes.md", b"");
        std::os::unix::fs::symlink(home.join(".config/notes.md"), home.join("project/link.md")).unwrap();
        std::os::unix::fs::symlink("/dev/fd", home.join("device")).unwrap();
        at(&home, "Oven.app/Contents/x", b"");
        let roots = [FileRoot { name: "project", dir: home.join("project") }];
        assert_eq!(find(&roots, "~/Oven.app", &home).map(|f| f.json()["runs"].clone()), Some(json!(true)));
        assert_eq!(find(&roots, "~/.config", &home).map(|f| f.json()["runs"].clone()), Some(json!(false)));
        let kind = |w: &str| find(&roots, w, &home).map(|f| (f.root, f.rel, f.folder));
        assert_eq!(kind("src/a.ts"), Some(("project", "src/a.ts".into(), false)));
        assert_eq!(kind("~/project/src/a.ts"), Some(("project", "src/a.ts".into(), false)));
        assert_eq!(kind("~/.config/notes.md"), Some(("mac", "notes.md".into(), false)));
        assert_eq!(kind("~/.config"), Some(("mac", ".config".into(), true)));
        assert_eq!(kind("src/"), Some(("project", "src".into(), true)));
        assert_eq!(kind(&home.join("project/link.md").to_string_lossy()), Some(("mac", "notes.md".into(), false)), "a link opens the real file");
        for no in ["nope.md", "~/nope.md", "../x", "~/project/../.config/notes.md", "", "/dev/null", "//dev/null", "/net/host/x", "~/device"] {
            assert_eq!(kind(no), None, "{no}");
        }
    }

    #[test]
    fn encodings_come_back_as_they_were() {
        for (bytes, text, e) in [
            (&b"h\xc3\xa9"[..], "h\u{e9}", Encoding::Utf8),
            (b"\xef\xbb\xbfa", "a", Encoding::Utf8Bom),
            (b"\xff\xfea\0\xac\x20", "a\u{20ac}", Encoding::Utf16Le),
            (b"\xfe\xff\0a\x20\xac", "a\u{20ac}", Encoding::Utf16Be),
            (b"caf\xe9 \x80 \x81", "caf\u{e9} \u{20ac} \u{81}", Encoding::Windows1252),
        ] {
            assert_eq!(decode(bytes), Some((text.to_string(), e)));
            assert_eq!(encode(text, e).unwrap(), bytes);
        }
        let all: Vec<u8> = (1..=255).collect();
        let (text, e) = decode(&all).unwrap();
        assert_eq!(encode(&text, e).unwrap(), all);
        assert_eq!(encode("\u{4e2d}", Encoding::Windows1252), Err('\u{4e2d}'));
        assert_eq!(decode(b"a\0b"), None);
        assert_eq!(decode(b"\xff\xfea"), None);
    }

    #[test]
    fn line_endings_stay() {
        assert_eq!(with_endings("a\nB\nc\n", "a\r\nb\r\n"), "a\r\nB\r\nc\r\n");
        assert_eq!(with_endings("a\nb", "a\nb\n"), "a\nb");
        assert_eq!(with_endings("a\nb\n", "a"), "a\nb\n");
        assert_eq!(with_endings("a\nX\n", "a\rb\r"), "a\rX\r");
        // Mixed: what was there keeps its own, also between two changes; the new line gets the usual one.
        assert_eq!(with_endings("a\nX\nc\nY\nd\ne\n", "a\r\nb\nc\r\nd\ne\n"), "a\r\nX\nc\r\nY\nd\ne\n");
        assert_eq!(with_endings("a\nb\n", "a\r\nb\n"), "a\r\nb\n");
        assert_eq!(with_endings("", "a\r\nb\n"), "");
    }

    #[test]
    fn saves_over_the_version_that_was_read_only() {
        let t = tempfile::tempdir().unwrap();
        let p = at(t.path(), "win.txt", b"one\r\ntwo\r\n");
        fs::set_permissions(&p, fs::Permissions::from_mode(0o640)).unwrap();
        let first = version(&p);
        let next = save(&p, "one\nTWO\n", &first).unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"one\r\nTWO\r\n");
        assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o640);
        assert_eq!(next, version(&p));
        fs::write(&p, "theirs").unwrap();
        assert_eq!(save(&p, "mine", &next), Err(NotSaved::Changed(version(&p))));
        assert_eq!(fs::read(&p).unwrap(), b"theirs");
        fs::remove_file(&p).unwrap();
        assert_eq!(save(&p, "mine", &next), Err(NotSaved::Error(err(404, GONE))));
        assert!(left(t.path()).is_empty());
    }

    #[test]
    fn a_refused_save_leaves_everything_as_it_was() {
        let t = tempfile::tempdir().unwrap();
        let locked = at(t.path(), "locked.txt", b"a");
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o444)).unwrap();
        assert!(matches!(save(&locked, "b", &version(&locked)), Err(NotSaved::Error(e)) if e.status == 403));
        let old = at(t.path(), "old.txt", b"caf\xe9");
        assert!(matches!(save(&old, "\u{4e2d}", &version(&old)), Err(NotSaved::Error(e)) if e.status == 422));
        assert_eq!((fs::read(&locked).unwrap(), fs::read(&old).unwrap()), (b"a".to_vec(), b"caf\xe9".to_vec()));
        assert_eq!(left(t.path()), ["locked.txt", "old.txt"]);
        // No room beside it for the new one.
        let sub = at(t.path(), "shut/x.txt", b"a");
        let v = version(&sub);
        fs::set_permissions(sub.parent().unwrap(), fs::Permissions::from_mode(0o555)).unwrap();
        let r = save(&sub, "b", &v);
        fs::set_permissions(sub.parent().unwrap(), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(matches!(r, Err(NotSaved::Error(e)) if e.status == 403));
        assert_eq!(fs::read(&sub).unwrap(), b"a");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn finder_marks_stay() {
        let t = tempfile::tempdir().unwrap();
        let p = at(t.path(), "a.txt", b"a");
        assert!(std::process::Command::new("xattr").args(["-w", "com.example.mark", "kept"]).arg(&p).status().unwrap().success());
        save(&p, "b", &version(&p)).unwrap();
        let out = std::process::Command::new("xattr").args(["-p", "com.example.mark"]).arg(&p).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "kept");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn finder_can_make_a_text_run() {
        let t = tempfile::tempdir().unwrap();
        let mark = |p: &Path, name: &str, hex: &str| assert!(std::process::Command::new("xattr").args(["-wx", name, hex]).arg(p).status().unwrap().success());
        let alias = at(t.path(), "readme.md", b"words");
        assert!(!runs(&alias));
        mark(&alias, "com.apple.FinderInfo", &format!("{}8000{}", "00".repeat(8), "00".repeat(22)));
        assert!(runs(&alias), "the alias mark");
        assert!(runs(&at(t.path(), "notes.md", b"book\0\0\0\0mark\0\0\0\0")), "an alias by how it begins");
        let own = at(t.path(), "own.md", b"words");
        mark(&own, "com.apple.LaunchServices.OpenWith", "62706c697374");
        assert!(runs(&own), "an app of its own");
        let tagged = at(t.path(), "tagged.md", b"words");
        mark(&tagged, "com.apple.FinderInfo", &format!("{}000e{}", "00".repeat(8), "00".repeat(22)));
        assert!(!runs(&tagged), "only a colour");
    }

    #[test]
    fn the_same_text_twice_is_saved_and_a_second_name_is_kept() {
        let t = tempfile::tempdir().unwrap();
        let p = at(t.path(), "a.txt", b"one\r\n");
        let first = version(&p);
        let next = save(&p, "two\n", &first).unwrap();
        assert_eq!(save(&p, "two\n", &first), Ok(next.clone()), "its answer got lost");
        assert_eq!(save(&p, "three\n", &first), Err(NotSaved::Changed(next.clone())));
        fs::hard_link(&p, t.path().join("b.txt")).unwrap();
        assert!(matches!(save(&p, "three\n", &next), Err(NotSaved::Error(e)) if e.status == 403));
        assert_eq!(fs::read(t.path().join("b.txt")).unwrap(), b"two\r\n");
    }

    #[test]
    fn what_would_run() {
        let t = tempfile::tempdir().unwrap();
        let p = |name: &str, bytes: &[u8], mode: u32| {
            let p = at(t.path(), name, bytes);
            fs::set_permissions(&p, fs::Permissions::from_mode(mode)).unwrap();
            runs(&p)
        };
        assert!(p("go.command", b"ls", 0o644));
        assert!(p("GO.SH", b"ls", 0o644));
        assert!(p("tool", b"ls", 0o755), "no ending, may run");
        assert!(p("script", b"#!/bin/sh\n", 0o644), "no ending, begins as a script");
        assert!(p("notes.md", b"#!/bin/sh\n", 0o644));
        assert!(p("prog", b"\xcf\xfa\xed\xfe....", 0o644));
        for e in ["webloc", "term", "tcsh", "afploc", "vncloc", "configprofile", "img", "cdr"] {
            assert!(p(&format!("place.{e}"), b"<plist>", 0o644), "{e}");
        }
        assert!(!p("report.pdf", b"%PDF", 0o755), "a copy from another disk");
        assert!(!p("plain", b"words", 0o644));
        assert!(!p("prices.xlsx", b"PK", 0o644));
        assert!(!p("app.ts", b"let a", 0o644));
        assert!(runs(&t.path().join("gone")));
    }

    #[test]
    fn shows_and_reads_to_edit() {
        let t = tempfile::tempdir().unwrap();
        let home = fs::canonicalize(t.path()).unwrap();
        at(&home, "w.txt", b"\xff\xfeh\0i\0");
        at(&home, "b.bin", b"a\0b");
        fs::File::create(home.join("big.log")).unwrap().set_len(MAX_VIEW_BYTES + 1).unwrap();
        let show = |n: &str| view(&find(&[], &format!("~/{n}"), &home).unwrap()).unwrap();
        let w = show("w.txt");
        assert_eq!((w["content"].as_str(), w["editable"].as_bool(), w["root"].as_str()), (Some("hi"), Some(true), Some("mac")));
        let b = show("b.bin");
        assert_eq!((b["binary"].as_bool(), b["editable"].as_bool()), (Some(true), Some(false)));
        let big = show("big.log");
        assert_eq!((big["tooLarge"].as_bool(), big["editable"].as_bool()), (Some(true), Some(false)));
        assert_eq!(text_to_edit(&home.join("big.log")).unwrap_err().status, 413);
        assert_eq!(text_to_edit(&home.join("b.bin")).unwrap_err().status, 415);
    }
}
