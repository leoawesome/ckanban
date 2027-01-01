//! Files next to the tickets, as Bun keeps them: pasted attachments (`src/board/attachments.ts`, `<data>/attachments/`),
//! each bot's avatar choice (an animal and a tile colour, `<data>/avatars.json`; the web side keeps the same lists in
//! `web/src/features/avatar/`) and prompt snippets
//! (`src/board/snippets.ts`, `<data>/snippets.json`). Pure file work; the routes are in `routes.rs`.

use std::path::{Path, PathBuf};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use ckanban_core::atomic::new_id;
use ckanban_core::datafile::{formats, write_json};
use regex::Regex;
use serde_json::{Map, Value, json};

use super::writer::{Refusal, bad, now};

// Attachment names and question-form photos live in the base crate (the chat readers need them); same paths here.
pub use ckanban_board_base::tickets::photos::*;

// ---- Attachments ----

pub const MAX_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;
pub static UNSUPPORTED: LazyLock<String> = LazyLock::new(|| format!("this kind of file can't be attached ({KINDS} can)"));

/// `REF_RE`: the UI URL or an absolute path into an attachments folder (`\b` after the name, ASCII like JS).
static REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("(?:/api/attachments/|/attachments/)([0-9a-f]{{32}}\\.(?:{}))(?-u:\\b)", ext_alt())).unwrap());

pub fn attachments_dir(root: &Path) -> PathBuf {
    root.join("attachments")
}

/// `opensInline`: images, PDF, audio, videos and text open in the browser; Office files download.
pub fn opens_inline(name: &str) -> bool {
    !["docx", "xlsx", "pptx"].contains(&ext_of(name).as_str())
}

/// `uploadExt`: from the file name when there is one, else from an image content type.
pub fn upload_ext(content_type: &str, file_name: Option<&str>) -> Option<String> {
    let ext = file_name.filter(|n| n.contains('.')).map(ext_of).unwrap_or_default();
    if !ext.is_empty() {
        if DOC_EXTS.contains(&ext.as_str()) || is_audio(&ext) || is_video(&ext) || TEXT_EXTS.contains(&ext.as_str()) {
            return Some(ext);
        }
        if ext == "jpeg" {
            return Some("jpg".into());
        }
        if IMAGE_TYPES.iter().any(|(_, e)| *e == ext) {
            return Some(ext);
        }
    }
    IMAGE_TYPES.iter().find(|(t, _)| *t == content_type).map(|(_, e)| e.to_string())
}

/// `saveAttachment`: checked, then saved under a new `<32 hex>.<ext>` name.
pub fn save_attachment(dir: &Path, ext: Option<&str>, bytes: &[u8]) -> Result<String, Refusal> {
    let Some(ext) = ext.filter(|e| is_attachment_name(&format!("{}.{e}", "0".repeat(32)))) else { return Err((415, UNSUPPORTED.clone())) };
    if bytes.is_empty() {
        return Err(bad("file is empty"));
    }
    if bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err((413, "file is larger than 25 MB".into()));
    }
    if !looks_like(ext, bytes) {
        return Err(bad(format!("file is not a valid {} file", ext.to_uppercase())));
    }
    std::fs::create_dir_all(dir).map_err(|e| (500, e.to_string()))?;
    let name = new_name(ext)?;
    std::fs::write(dir.join(&name), bytes).map_err(|e| (500, e.to_string()))?;
    Ok(name)
}

fn new_name(ext: &str) -> Result<String, Refusal> {
    let mut raw = [0u8; 16];
    getrandom::fill(&mut raw).map_err(|e| (500, e.to_string()))?;
    Ok(format!("{}.{ext}", raw.iter().map(|b| format!("{b:02x}")).collect::<String>()))
}

/// Where a large file stands while it is copied in; its own folder, so what a crash left behind is found without a look
/// through every attachment.
const ARRIVING: &str = ".arriving";
const COPY_PIECE: usize = 1 << 20;

/// Saves the open mp4 `file`, of any size, under a new name: checked by its headers, then copied piece by piece, never
/// held whole in memory. Gives the name and the size. Nothing stays when the copy fails or the file changed meanwhile.
/// Blocking, for as long as the disk needs.
pub fn save_video(dir: &Path, file: &mut std::fs::File) -> Result<(String, u64), Refusal> {
    use std::io::{Seek, SeekFrom};
    let unread = |e: std::io::Error| (500, format!("couldn't read the video: {e}"));
    let state = |f: &std::fs::File| f.metadata().and_then(|m| Ok((m.len(), m.modified()?))).map_err(unread);
    let before = state(file)?;
    if before.0 == 0 {
        return Err(bad("file is empty"));
    }
    if !ckanban_board_base::tickets::video::is_mp4_video(file).map_err(unread)? {
        return Err(bad("file is not a valid MP4 video (it has no picture track, or it isn't finished yet)"));
    }
    // Asked first, so a copy that can't fit never fills the disk the board itself writes to.
    std::fs::create_dir_all(dir).map_err(not_saved)?;
    if disk_free(dir).is_some_and(|free| free < before.0) {
        return Err(no_room());
    }
    file.seek(SeekFrom::Start(0)).map_err(unread)?;
    let part = copy_pieces(dir, file)?;
    if state(file)? != before || std::fs::metadata(&part.0).map_err(not_saved)?.len() != before.0 {
        return Err((409, "the file changed while it was copied; try again once it is finished".into()));
    }
    let name = new_name("mp4")?;
    std::fs::rename(&part.0, dir.join(&name)).map_err(not_saved)?;
    Ok((name, before.0))
}

/// A file that removes itself, unless it was moved to its own name by then.
struct Arriving(PathBuf);
impl Drop for Arriving {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn copy_pieces(dir: &Path, from: &mut impl std::io::Read) -> Result<Arriving, Refusal> {
    use std::io::Write;
    let arriving = dir.join(ARRIVING);
    std::fs::create_dir_all(&arriving).map_err(not_saved)?;
    // Left by a board that was cut off in the middle of a copy.
    for old in std::fs::read_dir(&arriving).into_iter().flatten().flatten() {
        let age = old.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
        if age.is_some_and(|a| a > std::time::Duration::from_secs(24 * 3600)) {
            let _ = std::fs::remove_file(old.path());
        }
    }
    let part = Arriving(arriving.join(new_name("part")?));
    let mut to = std::fs::File::create_new(&part.0).map_err(not_saved)?;
    let mut piece = vec![0u8; COPY_PIECE];
    loop {
        match from.read(&mut piece) {
            Ok(0) => break,
            Ok(n) => to.write_all(&piece[..n]).map_err(not_saved)?,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err((500, format!("couldn't read the video: {e}"))),
        }
    }
    Ok(part)
}

fn no_room() -> Refusal {
    (507, "There isn't enough free space on the disk to copy the file into the chat".into())
}

fn not_saved(e: std::io::Error) -> Refusal {
    if matches!(e.kind(), std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded) { no_room() } else { (500, format!("couldn't save the file: {e}")) }
}

/// Bytes free where `dir` is; None when the system doesn't say.
pub fn disk_free(dir: &Path) -> Option<u64> {
    let path = std::ffi::CString::new(dir.to_str()?).ok()?;
    let mut s = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: `path` ends with a 0 byte and `s` has room for the answer, read only when the call says it filled it.
    let s = unsafe { (libc::statvfs(path.as_ptr(), s.as_mut_ptr()) == 0).then(|| s.assume_init()) }?;
    #[allow(clippy::unnecessary_cast)] // Their widths differ between systems.
    Some((s.f_bavail as u64).saturating_mul(s.f_frsize as u64))
}

pub fn attachment_file(dir: &Path, name: &str) -> Option<PathBuf> {
    if !is_attachment_name(name) {
        return None;
    }
    let f = dir.join(name);
    f.exists().then_some(f)
}

/// `referencedAttachments`: attachment names referenced anywhere in the texts, first seen first.
pub fn referenced_attachments(texts: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for t in texts {
        for c in REF_RE.captures_iter(t) {
            let n = c[1].to_string();
            if !out.contains(&n) {
                out.push(n);
            }
        }
    }
    out
}

/// `deleteAttachments`.
pub fn delete_attachments(root: &Path, names: &[String]) {
    let dir = attachments_dir(root);
    for n in names.iter().filter(|n| is_attachment_name(n)) {
        let _ = std::fs::remove_file(dir.join(n));
    }
}

/// `cleanFileName`: a name that can't break the markdown link it sits in.
pub fn clean_file_name(name: &str) -> String {
    let s: String = name
        .chars()
        .filter(|c| !matches!(c, '<' | '>' | '`' | '\\'))
        .map(|c| match c {
            '[' => '(',
            ']' => ')',
            c if (c as u32) < 0x20 || c as u32 == 0x7f => ' ',
            c => c,
        })
        .collect();
    let squashed = crate::index::text::squash_spaces(&s);
    let t = crate::index::text::js_trim(&squashed);
    let cut = crate::index::text::slice16(t, 120);
    let out = crate::index::text::js_trim(cut);
    if out.is_empty() { "file".into() } else { out.to_string() }
}

/// `attachmentHeader`: `attachment; filename="<ascii>"; filename*=UTF-8''<encoded>`.
pub fn attachment_header(name: &str) -> String {
    let ascii: String = name.chars().map(|c| if (' '..='~').contains(&c) && c != '"' && c != '\\' { c } else { '_' }).collect();
    format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{}", encode_uri_component(name))
}

/// `decodeURIComponent`; None when it doesn't decode.
pub fn decode_uri_component(s: &str) -> Option<String> {
    percent_encoding::percent_decode_str(s).decode_utf8().ok().map(|c| c.into_owned())
}

/// `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    const KEEP: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    percent_encoding::utf8_percent_encode(s, KEEP).to_string()
}

// ---- Avatars ----

/// The 3D animals a bot can be, in the order the web picker shows them (keep in step with `web/src/features/avatar/`).
const ANIMALS: [&str; 12] = ["penguin", "lion", "tiger", "fox", "panda", "owl", "cat", "bear", "rabbit", "koala", "frog", "dog"];
/// The tile colours behind the animal, in the picker's order.
const TILES: [&str; 11] = ["black", "white", "cream", "sky", "navy", "teal", "forest", "mint", "sand", "coral", "violet"];
const MAX_AVATARS: usize = 500;
pub const CLAUDE_KEY: &str = "claude";
/// The bots whose entry may hold a display name, each with the name it shows by default (keep in step with the web's
/// `BOT_NAMES` in `web/src/features/avatar/avatarLook.ts`).
pub const NAMED_BOTS: [(&str, &str); 4] = [(CLAUDE_KEY, "Claude"), ("codex", "Codex"), ("gemini", "Gemini"), ("grok", "Grok")];
const MAX_CLAUDE_NAME: usize = 24;

static AVATAR_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9]+(?:-[a-z0-9]+)*$").unwrap());

pub fn is_avatar_name(v: &str) -> bool {
    v.encode_utf16().count() <= 64 && AVATAR_NAME.is_match(v)
}

/// The default name of a bot that may be renamed ("Claude", "Codex"), or None for any other key.
pub fn named_bot(key: &str) -> Option<&'static str> {
    NAMED_BOTS.iter().find(|(k, _)| *k == key).map(|(_, d)| *d)
}

/// `cleanClaudeName`: one line, spaces collapsed, trimmed, at most 24 characters; "" for "Claude" or nothing usable.
pub fn clean_claude_name(v: Option<&Value>) -> String {
    clean_bot_name(v, "Claude")
}

/// `cleanBotName`: as `clean_claude_name`, "" for the bot's own default name (`default`, any case).
pub fn clean_bot_name(v: Option<&Value>, default: &str) -> String {
    let Some(Value::String(s)) = v else { return String::new() };
    let mut one = String::new();
    let mut ctrl = false;
    for c in s.chars() {
        let u = c as u32;
        let is_ctrl = u < 0x20 || (0x7f..=0x9f).contains(&u) || c == '\u{2028}' || c == '\u{2029}';
        if is_ctrl {
            if !ctrl {
                one.push(' ');
            }
            ctrl = true;
            continue;
        }
        ctrl = false;
        if is_format(c) {
            continue;
        }
        one.push(c);
    }
    let squashed = crate::index::text::squash_spaces(&one);
    let trimmed = crate::index::text::js_trim(&squashed);
    let name: String = trimmed.chars().take(MAX_CLAUDE_NAME).collect();
    let name = crate::index::text::js_trim(&name).to_string();
    if name.to_lowercase() == default.to_lowercase() { String::new() } else { name }
}

/// Unicode `Cf` (format) characters a name may carry: soft hyphen, zero-width and direction marks, BOM and the like.
fn is_format(c: char) -> bool {
    matches!(c as u32, 0xAD | 0x600..=0x605 | 0x61C | 0x6DD | 0x70F | 0x180E | 0x200B..=0x200F | 0x202A..=0x202E | 0x2060..=0x2064 | 0x2066..=0x206F | 0xFEFF | 0xFFF9..=0xFFFB | 0xE0001 | 0xE0020..=0xE007F)
}

fn one_of(list: &[&str], v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).filter(|s| list.contains(s)).map(str::to_string)
}

/// One saved look: a known `animal` and `tile` (exact, lowercase values) and, on a named bot's entry only (Claude,
/// Codex), its display name. Everything else, the old cartoon parts included, is dropped; a missing field means that bot's default, which
/// the browser fills in.
pub fn clean_look(v: &Value, key: Option<&str>) -> Map<String, Value> {
    let mut out = Map::new();
    let Value::Object(x) = v else { return out };
    if let Some(a) = one_of(&ANIMALS, x.get("animal")) {
        out.insert("animal".into(), a.into());
    }
    if let Some(t) = one_of(&TILES, x.get("tile")) {
        out.insert("tile".into(), t.into());
    }
    if let Some(default) = key.and_then(named_bot) {
        let name = clean_bot_name(x.get("name"), default);
        if !name.is_empty() {
            out.insert("name".into(), name.into());
        }
    }
    out
}

/// Every saved look cleaned: bad names skipped, empty looks dropped, at most 500.
pub fn clean_avatars(v: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    let Value::Object(m) = v else { return out };
    for (name, raw) in m {
        if out.len() >= MAX_AVATARS {
            break;
        }
        if !is_avatar_name(name) {
            continue;
        }
        let look = clean_look(raw, Some(name));
        if !look.is_empty() {
            out.insert(name.clone(), Value::Object(look));
        }
    }
    out
}

/// Serialize the read, modification and replacement of the shared avatar file.
pub static AVATAR_WRITES: Mutex<()> = Mutex::new(());

fn avatars_file(root: &Path) -> PathBuf {
    root.join("avatars.json")
}

/// A damaged entry must not disappear when someone saves an unrelated face.
/// Accept the documented pre-animal cartoon fields during upgrade.
pub fn list_avatars(root: &Path) -> Result<Map<String, Value>, Refusal> {
    let invalid = || (500, "Could not read avatars.json. Check the saved faces before trying again.".to_string());
    let Some(raw) = ckanban_core::datafile::read_settings(&avatars_file(root)).map_err(|_| invalid())? else {
        return Ok(Map::new());
    };
    let entries = raw.as_object().ok_or_else(invalid)?;
    if entries.len() > MAX_AVATARS { return Err(invalid()); }
    let mut result = Map::new();
    for (key, value) in entries {
        let fields = value.as_object().ok_or_else(invalid)?;
        let clean = clean_look(value, Some(key));
        if !is_avatar_name(key) || fields.is_empty() || fields.iter().any(|(k, v)| match k.as_str() {
            "animal" | "tile" | "name" => clean.get(k) != Some(v),
            "face" | "color" | "hair" | "hairColor" | "hat" | "accessory" | "eyes" | "detail" | "background" => !v.is_string(),
            _ => true,
        }) {
            return Err(invalid());
        }
        if !clean.is_empty() { result.insert(key.clone(), Value::Object(clean)); }
    }
    Ok(result)
}

/// Saves the looks cleaned: pretty, final newline, atomic.
pub fn save_avatars(root: &Path, map: &Map<String, Value>) -> Result<(), Refusal> {
    let clean = clean_avatars(&Value::Object(map.clone()));
    let r = write_json(&avatars_file(root), &Value::Object(clean), formats::AVATARS).map_err(|e| (500, e.to_string()));
    BOT_NAMES.lock().unwrap_or_else(|e| e.into_inner()).remove(root);
    r
}

/// Each data folder's named-bot names as last read, so labels that name a ticket's AI don't read the file each time.
/// Cleared by `save_avatars`, the only writer.
static BOT_NAMES: LazyLock<Mutex<HashMap<PathBuf, HashMap<String, String>>>> = LazyLock::new(Default::default);

/// The name the board shows for a named bot (`claude`, `codex`): the user's choice in the avatar editor, else its
/// default ("Claude", "Codex"); the id itself for any other key. As the web's `botName`.
pub fn bot_name(root: &Path, key: &str) -> String {
    let Some(default) = named_bot(key) else { return key.to_string() };
    let lock = || BOT_NAMES.lock().unwrap_or_else(|e| e.into_inner());
    let cached = lock().get(root).map(|names| names.get(key).cloned());
    let name = match cached {
        Some(n) => n,
        None => {
            // Read with the lock let go: the file is small, but the Mac may be slow to open it.
            let Ok(map) = list_avatars(root) else { return default.to_string() };
            let names: HashMap<String, String> = NAMED_BOTS.iter().filter_map(|(k, _)| kept_name(&map, k).map(|n| (k.to_string(), n))).collect();
            let n = names.get(key).cloned();
            lock().insert(root.to_path_buf(), names);
            n
        }
    };
    name.unwrap_or_else(|| default.to_string())
}

fn kept_name(map: &Map<String, Value>, name: &str) -> Option<String> {
    let default = named_bot(name)?;
    let n = clean_bot_name(map.get(name).and_then(|l| l.get("name")), default);
    (!n.is_empty()).then_some(n)
}

/// One bot's look saved; a named bot's display name stays.
pub fn with_avatar(map: &Map<String, Value>, name: &str, look: &Value) -> Result<Map<String, Value>, Refusal> {
    if !is_avatar_name(name) {
        return Err(bad("name may only use lowercase letters, digits and dashes"));
    }
    let mut clean = clean_look(look, Some(name));
    clean.remove("name");
    if clean.is_empty() {
        return Err(bad("nothing to save: pick a known animal or tile"));
    }
    if !map.contains_key(name) && map.len() >= MAX_AVATARS {
        return Err(bad(format!("at most {MAX_AVATARS} avatars can be saved")));
    }
    if let Some(n) = kept_name(map, name) {
        clean.insert("name".into(), n.into());
    }
    let mut out = map.clone();
    out.insert(name.to_string(), Value::Object(clean));
    Ok(out)
}

/// `withoutAvatar`: a named bot's display name stays.
pub fn without_avatar(map: &Map<String, Value>, name: &str) -> Map<String, Value> {
    let kept = kept_name(map, name);
    let mut out = Map::new();
    for (k, v) in map {
        if k != name {
            out.insert(k.clone(), v.clone());
        } else if let Some(n) = &kept {
            out.insert(k.clone(), json!({ "name": n }));
        }
    }
    out
}

/// Claude's display name set or reset; its animal and tile stay.
pub fn with_claude_name(map: &Map<String, Value>, raw: Option<&Value>) -> Result<Map<String, Value>, Refusal> {
    with_bot_name(map, CLAUDE_KEY, raw)
}

/// A named bot's (Claude's, Codex's) display name set or reset; its animal and tile stay.
pub fn with_bot_name(map: &Map<String, Value>, key: &str, raw: Option<&Value>) -> Result<Map<String, Value>, Refusal> {
    let Some(default) = named_bot(key) else { return Err(bad("only Claude and Codex have a name")) };
    if let Some(v) = raw
        && !v.is_null()
        && !v.is_string()
    {
        return Err(bad("name must be text"));
    }
    let name = clean_bot_name(raw, default);
    let mut next = match map.get(key) {
        Some(Value::Object(l)) => l.clone(),
        _ => Map::new(),
    };
    next.remove("name");
    if !name.is_empty() {
        next.insert("name".into(), name.clone().into());
    }
    if !map.contains_key(key) && !name.is_empty() && map.len() >= MAX_AVATARS {
        return Err(bad(format!("at most {MAX_AVATARS} avatars can be saved")));
    }
    let keep = !next.is_empty();
    let mut out = Map::new();
    for (k, v) in map {
        if k != key {
            out.insert(k.clone(), v.clone());
        } else if keep {
            out.insert(k.clone(), Value::Object(next.clone()));
        }
    }
    if keep {
        out.insert(key.into(), Value::Object(next));
    }
    Ok(out)
}

// ---- Snippets ----

const SNIPPET_MAX_NAME: usize = 40;
const SNIPPET_MAX_TEXT: usize = 20_000;

/// One change of `snippets.json` at a time: each reads the list and writes it whole.
static SNIPPET_WRITES: Mutex<()> = Mutex::new(());

fn snippet_writes() -> std::sync::MutexGuard<'static, ()> {
    SNIPPET_WRITES.lock().unwrap_or_else(|e| e.into_inner())
}

fn snippets_file(root: &Path) -> PathBuf {
    root.join("snippets.json")
}

/// The saved list, only to show or compare: empty when the file can't be read. A change uses `snippets_to_change`.
fn read_snippets(root: &Path) -> Vec<Value> {
    read_list(&snippets_file(root)).ok().flatten().unwrap_or_default()
}

/// A data file that holds a JSON array, for a write that replaces it. No file is an empty list; None: there is a file,
/// but it isn't a list (damaged, or a bad edit by hand), so it needs `keep_copy` before it is replaced.
pub fn read_list(file: &Path) -> std::io::Result<Option<Vec<Value>>> {
    match std::fs::read(file) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Some(Vec::new())),
        Err(e) => Err(e),
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).ok()),
    }
}

/// Copies a damaged `<name>.json` to `<name>.unreadable-<time>-<id>.json` beside it.
pub fn keep_copy(file: &Path) -> std::io::Result<()> {
    let name = file.file_stem().unwrap_or_default().to_string_lossy();
    let copy = file.with_file_name(format!("{name}.unreadable-{}-{}.json", now().replace(':', "-"), new_id()));
    let mut from = std::fs::File::open(file)?;
    let mode = from.metadata()?.permissions();
    copy_to_new(&mut from, &copy, mode)?;
    eprintln!("[board] {} can't be read; kept a copy as {}", file.display(), copy.display());
    Ok(())
}

/// Never replaces a file. When copying stops partway (a full disk), the cut-off copy is removed, so nobody takes it
/// for a whole one.
fn copy_to_new(from: &mut impl std::io::Read, copy: &Path, mode: std::fs::Permissions) -> std::io::Result<()> {
    let mut to = std::fs::File::create_new(copy)?;
    let done = to.set_permissions(mode).and_then(|()| std::io::copy(from, &mut to).map(|_| ()));
    if done.is_err()
        && let Err(e) = std::fs::remove_file(copy)
    {
        eprintln!("[board] {} is cut off and couldn't be removed: {e}", copy.display());
    }
    done
}

fn unreadable_snippets(root: &Path, why: &str) -> Refusal {
    (500, format!("Nothing was changed: the snippets file can't be read ({}: {why})", snippets_file(root).display()))
}

/// The saved list for an edit or delete of what is in it: a file that can't be read refuses, and stays as it is.
fn snippets_to_change(root: &Path) -> Result<Vec<Value>, Refusal> {
    match read_list(&snippets_file(root)) {
        Ok(Some(list)) => Ok(list),
        Ok(None) => Err(unreadable_snippets(root, "the file is damaged")),
        Err(e) => Err(unreadable_snippets(root, &e.to_string())),
    }
}

/// Writes the list (pretty, final newline) and says so on the bus (`snippets.updated`).
fn write_snippets(root: &Path, list: &[Value], bus: &crate::bus::Bus) -> Result<(), Refusal> {
    write_json(&snippets_file(root), &Value::Array(list.to_vec()), formats::SNIPPETS).map_err(|e| (500, e.to_string()))?;
    bus.emit_json(json!({ "type": "snippets.updated" }));
    Ok(())
}

fn s_str<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

/// `localeCompare` for snippet names and scopes (lowercase letters, digits and dashes): close enough to ICU's order
/// for these characters when compared case-blind first.
fn locale_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let key = |s: &str| s.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect::<String>();
    key(a).cmp(&key(b)).then_with(|| a.cmp(b))
}

/// The starter snippets, picked from + > Snippet or typed as `@name` in a ticket chat: (name, text).
const STARTER_SNIPPETS: [(&str, &str); 4] = [
    ("continue", "continue"),
    ("run-the-tests", "Run the tests and fix anything that fails."),
    ("land-it", "Land it."),
    ("what-is-left", "What's left and what do I need to do?"),
];

/// Written once the starters were added, so ones the user deletes don't come back.
fn starters_file(root: &Path) -> PathBuf {
    root.join("snippet-starters.json")
}

/// Adds the starter snippets once per data folder (global), skipping a name the user already has on all
/// boards. A small fixed list, so this stays cheap on the list's read path. Nothing to add: false.
pub fn add_starter_snippets(root: &Path, bus: &crate::bus::Bus) -> bool {
    let _g = snippet_writes();
    if starters_file(root).exists() {
        return false;
    }
    // Damaged: left alone, and tried again once the file is fixed or replaced.
    let Ok(mut list) = snippets_to_change(root) else { return false };
    let at = now();
    let mut added = false;
    for (name, text) in STARTER_SNIPPETS {
        if list.iter().any(|s| s_str(s, "scope") == "global" && s_str(s, "name") == name) {
            continue;
        }
        list.push(json!({ "id": new_id(), "name": name, "text": text, "scope": "global", "createdAt": at, "updatedAt": at }));
        added = true;
    }
    if added && write_snippets(root, &list, bus).is_err() {
        return false;
    }
    if let Err(e) = write_json(&starters_file(root), &json!({ "addedAt": at }), formats::SNIPPETS) {
        eprintln!("[board] snippet starters: {e}");
    }
    added
}

/// `Snippets.list`: global snippets plus the board's own (all without a board), by name.
pub fn list_snippets(root: &Path, profile: Option<&str>) -> Vec<Value> {
    let mut out: Vec<Value> = read_snippets(root)
        .into_iter()
        .filter(|s| profile.is_none_or(|p| s_str(s, "scope") == "global" || s_str(s, "scope") == p))
        .collect();
    out.sort_by(|a, b| locale_cmp(s_str(a, "name"), s_str(b, "name")).then_with(|| locale_cmp(s_str(a, "scope"), s_str(b, "scope"))));
    out
}

/// `String(v ?? dflt)`.
pub fn js_string(v: Option<&Value>, dflt: &str) -> String {
    match v {
        None | Some(Value::Null) => dflt.to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => ckanban_core::jsnum::js_string(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::Array(_)) | Some(Value::Object(_)) => "[object Object]".into(),
    }
}

fn validate_snippet(root: &Path, input: &Value, list: &[Value], self_id: Option<&str>) -> Result<(String, String, String), Refusal> {
    let raw = js_string(input.get("name"), "");
    let trimmed = crate::index::text::js_trim(&raw);
    let name = trimmed.strip_prefix('@').unwrap_or(trimmed).to_string();
    let text = js_string(input.get("text"), "");
    let scope = js_string(input.get("scope"), "global");
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9]+(?:-[a-z0-9]+)*$").unwrap());
    if name.is_empty() {
        return Err(bad("name is required"));
    }
    if name.encode_utf16().count() > SNIPPET_MAX_NAME {
        return Err(bad(format!("name is too long (max {SNIPPET_MAX_NAME} characters)")));
    }
    if !NAME.is_match(&name) {
        return Err(bad("name may only use lowercase letters, digits and dashes"));
    }
    if crate::index::text::js_trim(&text).is_empty() {
        return Err(bad("text is required"));
    }
    if text.encode_utf16().count() > SNIPPET_MAX_TEXT {
        return Err(bad(format!("text is too long (max {SNIPPET_MAX_TEXT} characters)")));
    }
    if scope != "global" && ckanban_core::DataDir::new(root).profile(&scope).is_none() {
        return Err(bad(format!("board {scope} not found")));
    }
    if list.iter().any(|s| Some(s_str(s, "id")) != self_id && s_str(s, "scope") == scope && s_str(s, "name") == name) {
        let place = if scope == "global" { "on all boards" } else { "on this board" };
        return Err((409, format!("@{name} already exists {place}")));
    }
    Ok((name, text, scope))
}

/// A new snippet's name, text and scope as `create_snippet` would take them, or why it wouldn't.
pub fn check_snippet(root: &Path, input: &Value) -> Result<(String, String, String), Refusal> {
    validate_snippet(root, input, &read_snippets(root), None)
}

/// `Snippets.create`.
pub fn create_snippet(root: &Path, input: &Value, bus: &crate::bus::Bus) -> Result<Value, Refusal> {
    create_snippet_unless(root, input, |_| false, bus)
}

/// `create_snippet`, unless a snippet for all boards already is what `have` looks for: then that one (the one with the
/// asked name first), and nothing is written. Looked up under the write lock, so two saves at once make one. A damaged
/// file is copied beside itself before the new list replaces it; one that can't be opened or copied refuses the save.
pub fn create_snippet_unless(root: &Path, input: &Value, have: impl Fn(&Value) -> bool, bus: &crate::bus::Bus) -> Result<Value, Refusal> {
    let _g = snippet_writes();
    let refuse = |e: std::io::Error| unreadable_snippets(root, &e.to_string());
    let read = read_list(&snippets_file(root)).map_err(refuse)?;
    let damaged = read.is_none();
    let mut list = read.unwrap_or_default();
    if let Some(s) = list.iter().filter(|s| s_str(s, "scope") == "global" && have(s)).min_by_key(|s| s_str(s, "name") != s_str(input, "name")) {
        return Ok(s.clone());
    }
    let (name, text, scope) = validate_snippet(root, input, &list, None)?;
    let at = now();
    let mut s = json!({ "id": new_id(), "name": name, "text": text, "scope": scope, "createdAt": at, "updatedAt": at });
    // `button`: the old "Show as button" flag. The page no longer sets or shows it; still kept when a caller sends it,
    // so older pages and files work as before.
    if let Some(b) = input.get("button").and_then(Value::as_bool) {
        s["button"] = b.into();
    }
    list.push(s.clone());
    if damaged {
        keep_copy(&snippets_file(root)).map_err(refuse)?;
    }
    write_snippets(root, &list, bus)?;
    Ok(s)
}

/// `Snippets.update`.
pub fn update_snippet(root: &Path, id: &str, patch: &Value, bus: &crate::bus::Bus) -> Result<Value, Refusal> {
    let _g = snippet_writes();
    let mut list = snippets_to_change(root)?;
    let Some(i) = list.iter().position(|s| s_str(s, "id") == id) else { return Err((404, "snippet not found".into())) };
    let mut merged = list[i].as_object().cloned().unwrap_or_default();
    if let Value::Object(p) = patch {
        for (k, v) in p {
            merged.insert(k.clone(), v.clone());
        }
    }
    let (name, text, scope) = validate_snippet(root, &Value::Object(merged), &list, Some(id))?;
    let mut next = list[i].as_object().cloned().unwrap_or_default();
    next.insert("name".into(), name.into());
    next.insert("text".into(), text.into());
    next.insert("scope".into(), scope.into());
    if let Some(b) = patch.get("button").and_then(Value::as_bool) {
        next.insert("button".into(), b.into());
    }
    next.insert("updatedAt".into(), now().into());
    list[i] = Value::Object(next.clone());
    write_snippets(root, &list, bus)?;
    Ok(Value::Object(next))
}

/// `Snippets.remove`.
pub fn remove_snippet(root: &Path, id: &str, bus: &crate::bus::Bus) -> Result<(), Refusal> {
    let _g = snippet_writes();
    let list = snippets_to_change(root)?;
    if !list.iter().any(|s| s_str(s, "id") == id) {
        return Err((404, "snippet not found".into()));
    }
    let kept: Vec<Value> = list.into_iter().filter(|s| s_str(s, "id") != id).collect();
    write_snippets(root, &kept, bus)
}

/// `Snippets.dropScope`: a deleted board's own snippets go with it.
pub fn drop_snippet_scope(root: &Path, profile: &str, bus: &crate::bus::Bus) {
    let _g = snippet_writes();
    let list = match snippets_to_change(root) {
        Ok(list) => list,
        Err((_, e)) => return eprintln!("[board] snippets of {profile}: {e}"),
    };
    if list.iter().any(|s| s_str(s, "scope") == profile) {
        let kept: Vec<Value> = list.into_iter().filter(|s| s_str(s, "scope") != profile).collect();
        if let Err((_, e)) = write_snippets(root, &kept, bus) {
            eprintln!("[board] snippets of {profile}: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Many damaged versions copied within the same milliseconds: every one is still there after.
    #[test]
    fn every_damaged_version_keeps_its_own_copy() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let file = dir.join("snippets.json");
        for i in 0..300 {
            std::fs::write(&file, format!("damaged {i}")).unwrap();
            keep_copy(&file).unwrap();
        }
        let kept: std::collections::HashSet<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.file_name().unwrap().to_string_lossy().starts_with("snippets.unreadable-"))
            .map(|p| std::fs::read_to_string(p).unwrap())
            .collect();
        assert_eq!(kept.len(), 300);
    }

    #[test]
    fn a_copy_never_replaces_a_file() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let copy = dir.join("snippets.unreadable-x.json");
        std::fs::write(&copy, "an earlier copy").unwrap();
        let res = copy_to_new(&mut &b"new"[..], &copy, std::fs::metadata(&copy).unwrap().permissions());
        let left = std::fs::read_to_string(&copy);
        assert_eq!(res.unwrap_err().kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(left.unwrap(), "an earlier copy");
    }

    /// Stands in for a full disk: the copy stops with an error after some bytes were written.
    #[test]
    fn a_copy_cut_off_partway_is_removed() {
        struct CutOff(bool);
        impl std::io::Read for CutOff {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if std::mem::replace(&mut self.0, true) {
                    return Err(std::io::ErrorKind::StorageFull.into());
                }
                buf[..4].copy_from_slice(b"part");
                Ok(4)
            }
        }
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let other = dir.join("snippets.unreadable-earlier.json");
        std::fs::write(&other, "an earlier copy").unwrap();
        let res = copy_to_new(&mut CutOff(false), &dir.join("snippets.unreadable-now.json"), std::fs::metadata(&other).unwrap().permissions());
        let left: Vec<_> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().path()).collect();
        assert_eq!(res.unwrap_err().kind(), std::io::ErrorKind::StorageFull);
        assert_eq!(left, vec![other]);
    }

    /// The cleanup's `attachmentsOf` reads the raw transcript: a form's photo link in the ask_questions call or in its
    /// `Photo saved:` result (JSON-encoded, as Claude Code writes it) counts as referenced, so it is never deleted
    /// while the chat shows it.
    #[test]
    fn question_photos_in_a_transcript_count_as_referenced() {
        let png = format!("{}.png", "a".repeat(32));
        let jpg = format!("{}.jpg", "c".repeat(32));
        let call = json!({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "q", "name": "mcp__ckanban__ask_questions",
            "input": {"questions": [{"question": "Which?", "images": [format!("![x](http://127.0.0.1:7777/api/attachments/{png})"), "/Users/me/a.jpg"]}]}}]}});
        let result = json!({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "q",
            "content": [{"type": "text", "text": format!("Shown to the user as a form.\n{}", photo_saved_line("/Users/me/a.jpg", &jpg))}]}]}});
        let transcript = format!("{call}\n{result}\n");
        assert_eq!(referenced_attachments(&[transcript]), vec![png, jpg]);
    }

    #[test]
    fn a_video_copy_that_fails_leaves_nothing() {
        /// Gives some bytes, then fails.
        struct Breaks(u8);
        impl std::io::Read for Breaks {
            fn read(&mut self, b: &mut [u8]) -> std::io::Result<usize> {
                self.0 += 1;
                if self.0 > 3 { Err(std::io::Error::other("unplugged")) } else { b.fill(7); Ok(b.len()) }
            }
        }
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(copy_pieces(tmp.path(), &mut Breaks(0)).err(), Some((500, "couldn't read the video: unplugged".into())));
        assert_eq!(std::fs::read_dir(tmp.path().join(ARRIVING)).unwrap().count(), 0);
        assert_eq!(not_saved(std::io::ErrorKind::StorageFull.into()).0, 507);
    }

    #[test]
    fn attachment_names_and_refs() {
        let n = format!("{}.png", "a".repeat(32));
        assert!(is_attachment_name(&n));
        assert!(!is_attachment_name("../x.png"));
        let texts = vec![format!("see /api/attachments/{n} and /x/attachments/{n}"), format!("![](/api/attachments/{}.pdf)", "b".repeat(32))];
        assert_eq!(referenced_attachments(&texts), vec![n.clone(), format!("{}.pdf", "b".repeat(32))]);
        assert_eq!(upload_ext("application/octet-stream", Some("Notes.MD")), Some("md".into()));
        assert_eq!(upload_ext("image/png", Some("x.heic")), Some("png".into()));
        assert_eq!(upload_ext("application/octet-stream", Some("a.exe")), None);
        assert_eq!(attachment_header("Bild ä.png"), "attachment; filename=\"Bild _.png\"; filename*=UTF-8''Bild%20%C3%A4.png");
        assert_eq!(clean_file_name(" a [b]\n<c> "), "a (b) c");
    }

    #[test]
    fn bot_names_follow_the_avatar_editor() {
        let root = std::env::temp_dir().join(format!("ck-botname-{}", new_id()));
        std::fs::create_dir_all(&root).unwrap();
        assert_eq!(bot_name(&root, "codex"), "Codex");
        assert_eq!(bot_name(&root, "claude"), "Claude");
        assert_eq!(bot_name(&root, "other"), "other");
        save_avatars(&root, &json!({ "codex": { "animal": "owl", "tile": "black", "name": "Hoot" } }).as_object().unwrap().clone()).unwrap();
        // The save clears the kept names: the next read sees the new one.
        assert_eq!(bot_name(&root, "codex"), "Hoot");
        assert_eq!(bot_name(&root, "claude"), "Claude");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn avatars_animal_and_tile() {
        let look = json!({ "animal": "fox", "tile": "teal", "face": "cat", "x": 1 });
        assert_eq!(Value::Object(clean_look(&look, None)), json!({ "animal": "fox", "tile": "teal" }));
        // Cream, Claude's default tile, saves like any other.
        assert_eq!(Value::Object(clean_look(&json!({ "animal": "fox", "tile": "cream" }), None)), json!({ "animal": "fox", "tile": "cream" }));
        // Exact values only: no other case, no trimming, no wrong types, no unknown animals or tiles.
        let bad = json!({ "animal": "Fox", "tile": " teal" });
        assert!(clean_look(&bad, None).is_empty());
        assert!(clean_look(&json!({ "animal": 3, "tile": ["sky"] }), None).is_empty());
        assert!(clean_look(&json!({ "animal": "unicorn", "tile": "gold" }), None).is_empty());
        // An old cartoon file keeps only Claude's name.
        let old = json!({ "qa": { "face": "cat", "color": "#aabbcc", "hat": "crown" }, "claude": { "face": "robot", "name": "Clawd" } });
        assert_eq!(Value::Object(clean_avatars(&old)), json!({ "claude": { "name": "Clawd" } }));
        let m = with_claude_name(&Map::new(), Some(&json!("  Clawd\u{200B} "))).unwrap();
        assert_eq!(Value::Object(m.clone()), json!({ "claude": { "name": "Clawd" } }));
        let m = with_avatar(&m, "claude", &json!({ "animal": "owl", "name": "Other" })).unwrap();
        assert_eq!(Value::Object(m.clone()), json!({ "claude": { "animal": "owl", "name": "Clawd" } }));
        let m = with_avatar(&m, "qa", &json!({ "tile": "sand" })).unwrap();
        assert_eq!(Value::Object(m.clone()), json!({ "claude": { "animal": "owl", "name": "Clawd" }, "qa": { "tile": "sand" } }));
        assert_eq!(Value::Object(without_avatar(&m, "claude")), json!({ "claude": { "name": "Clawd" }, "qa": { "tile": "sand" } }));
        assert_eq!(with_avatar(&m, "qa", &json!({ "face": "cat" })).unwrap_err().1, "nothing to save: pick a known animal or tile");
        assert!(with_avatar(&m, "Bad Name", &json!({ "animal": "cat" })).is_err());
        assert_eq!(clean_claude_name(Some(&json!("claude"))), "");
        // Codex has its own name, kept like Claude's; "Codex" itself resets it.
        let m = with_bot_name(&m, "codex", Some(&json!("Hoot"))).unwrap();
        assert_eq!(m["codex"], json!({ "name": "Hoot" }));
        let m = with_avatar(&m, "codex", &json!({ "animal": "cat" })).unwrap();
        assert_eq!(m["codex"], json!({ "animal": "cat", "name": "Hoot" }));
        assert_eq!(Value::Object(without_avatar(&m, "codex"))["codex"], json!({ "name": "Hoot" }));
        assert_eq!(with_bot_name(&m, "codex", Some(&json!("CODEX"))).unwrap()["codex"], json!({ "animal": "cat" }));
        assert_eq!(clean_bot_name(Some(&json!("codex")), "Codex"), "");
        assert!(with_bot_name(&m, "qa", Some(&json!("Q"))).is_err());
    }

    #[test]
    fn snippet_starters_once_and_old_button_flag() {
        let d = tempfile::tempdir().unwrap();
        let bus = crate::bus::Bus::new();
        // A user's own global "continue" stays; the other three are added, with no button flag.
        let mine = create_snippet(d.path(), &json!({ "name": "continue", "text": "go on" }), &bus).unwrap();
        assert!(mine.get("button").is_none(), "no button field unless asked");
        assert!(add_starter_snippets(d.path(), &bus));
        let list = list_snippets(d.path(), None);
        let names: Vec<&str> = list.iter().map(|s| s_str(s, "name")).collect();
        assert_eq!(names, ["continue", "land-it", "run-the-tests", "what-is-left"]);
        assert_eq!(s_str(&list[0], "text"), "go on");
        assert!(list[1..].iter().all(|s| s.get("button").is_none() && s_str(s, "scope") == "global"));
        // A deleted starter doesn't come back.
        remove_snippet(d.path(), s_str(&list[1], "id"), &bus).unwrap();
        assert!(!add_starter_snippets(d.path(), &bus));
        assert_eq!(list_snippets(d.path(), None).len(), 3);
        // The old flag still reads and patches, and an edit without it keeps the stored value.
        let on = update_snippet(d.path(), s_str(&mine, "id"), &json!({ "button": true }), &bus).unwrap();
        assert_eq!((on["button"].clone(), s_str(&on, "text")), (json!(true), "go on"));
        let off = update_snippet(d.path(), s_str(&mine, "id"), &json!({ "text": "keep going", "button": false }), &bus).unwrap();
        assert_eq!(off["button"], json!(false));
        let kept = update_snippet(d.path(), s_str(&mine, "id"), &json!({ "text": "on we go" }), &bus).unwrap();
        assert_eq!(kept["button"], json!(false));
        let made = create_snippet(d.path(), &json!({ "name": "x", "text": "y", "button": true }), &bus).unwrap();
        assert_eq!(made["button"], json!(true));
    }
}
