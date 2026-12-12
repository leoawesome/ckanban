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

// ---- Attachments ----

pub const MAX_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;
const IMAGE_TYPES: [(&str, &str); 4] = [("image/png", "png"), ("image/jpeg", "jpg"), ("image/gif", "gif"), ("image/webp", "webp")];
const DOC_EXTS: [&str; 4] = ["pdf", "docx", "xlsx", "pptx"];
const TEXT_EXTS: [&str; 31] = [
    "txt", "md", "csv", "tsv", "json", "js", "jsx", "ts", "tsx", "py", "rb", "go", "java", "c", "h", "cpp", "cs", "php", "swift", "kt", "rs",
    "html", "css", "yaml", "yml", "xml", "toml", "ini", "log", "sql", "sh",
];
pub const UNSUPPORTED: &str = "this kind of file can't be attached (images, PDF, Word, Excel, PowerPoint, text and code files can)";

fn ext_alt() -> String {
    let mut all: Vec<&str> = IMAGE_TYPES.iter().map(|(_, e)| *e).collect();
    all.extend(DOC_EXTS);
    all.extend(TEXT_EXTS);
    all.join("|")
}

static NAME_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^[0-9a-f]{{32}}\\.(?:{})$", ext_alt())).unwrap());
/// `REF_RE`: the UI URL or an absolute path into an attachments folder (`\b` after the name, ASCII like JS).
static REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("(?:/api/attachments/|/attachments/)([0-9a-f]{{32}}\\.(?:{}))(?-u:\\b)", ext_alt())).unwrap());

pub fn attachments_dir(root: &Path) -> PathBuf {
    root.join("attachments")
}

pub fn is_attachment_name(name: &str) -> bool {
    NAME_RE.is_match(name)
}

fn ext_of(name: &str) -> String {
    name.rsplit('.').next().unwrap_or("").to_lowercase()
}

/// `attachmentType`: what a stored attachment is served as; text and code always as plain text.
pub fn attachment_type(name: &str) -> Option<&'static str> {
    if !is_attachment_name(name) {
        return None;
    }
    let ext = ext_of(name);
    if let Some((t, _)) = IMAGE_TYPES.iter().find(|(_, e)| *e == ext) {
        return Some(t);
    }
    Some(match ext.as_str() {
        "pdf" => "application/pdf",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => "text/plain; charset=utf-8",
    })
}

/// `opensInline`: images, PDF and text open in the browser; Office files download.
pub fn opens_inline(name: &str) -> bool {
    !["docx", "xlsx", "pptx"].contains(&ext_of(name).as_str())
}

/// `looksLike`: the file's first bytes match its type.
fn looks_like(ext: &str, b: &[u8]) -> bool {
    let at = |i: usize, xs: &[u8]| xs.iter().enumerate().all(|(k, x)| b.get(i + k) == Some(x));
    match ext {
        "png" => at(0, &[0x89, 0x50, 0x4e, 0x47]),
        "jpg" => at(0, &[0xff, 0xd8, 0xff]),
        "gif" => at(0, &[0x47, 0x49, 0x46, 0x38]),
        "webp" => at(0, &[0x52, 0x49, 0x46, 0x46]) && at(8, &[0x57, 0x45, 0x42, 0x50]),
        "pdf" => at(0, &[0x25, 0x50, 0x44, 0x46]),
        "docx" | "xlsx" | "pptx" => at(0, &[0x50, 0x4b, 0x03, 0x04]),
        _ => TEXT_EXTS.contains(&ext) && !b[..b.len().min(8192)].contains(&0),
    }
}

/// `uploadExt`: from the file name when there is one, else from an image content type.
pub fn upload_ext(content_type: &str, file_name: Option<&str>) -> Option<String> {
    let ext = file_name.filter(|n| n.contains('.')).map(ext_of).unwrap_or_default();
    if !ext.is_empty() {
        if DOC_EXTS.contains(&ext.as_str()) || TEXT_EXTS.contains(&ext.as_str()) {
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

pub fn is_image_type(t: &str) -> bool {
    IMAGE_TYPES.iter().any(|(x, _)| *x == t)
}

/// `saveAttachment`: checked, then saved under a new `<32 hex>.<ext>` name.
pub fn save_attachment(dir: &Path, ext: Option<&str>, bytes: &[u8]) -> Result<String, Refusal> {
    let Some(ext) = ext.filter(|e| is_attachment_name(&format!("{}.{e}", "0".repeat(32)))) else { return Err((415, UNSUPPORTED.into())) };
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
    let mut raw = [0u8; 16];
    getrandom::fill(&mut raw).map_err(|e| (500, e.to_string()))?;
    let name = format!("{}.{ext}", raw.iter().map(|b| format!("{b:02x}")).collect::<String>());
    std::fs::write(dir.join(&name), bytes).map_err(|e| (500, e.to_string()))?;
    Ok(name)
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

// ---- Photos in a question form (ask_questions `images`) ----

/// The most photos one question may carry.
pub const MAX_QUESTION_IMAGES: usize = 8;

/// What one entry of a question's `images` names: a stored board photo (its attachment name), an absolute path on
/// this Mac (the MCP tool copies it into the attachments), or something that is neither.
#[derive(Debug, PartialEq, Eq)]
pub enum ImageRef {
    Board(String),
    Local(String),
    Bad,
}

/// `![alt](url)`, `![alt](<url with spaces>)`, with an optional `"title"`.
static MD_IMAGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\s*\)$"#).unwrap());
/// A board photo link: the path, or a full URL of any board address (localhost, a phone access address), with an
/// optional query or fragment.
static BOARD_LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:[hH][tT][tT][pP][sS]?://[^/\s?#]+)?/api/attachments/([^/?#\s]+)(?:[?#]\S*)?$").unwrap());

/// An `images` entry without spaces round it and without its markdown `![..](..)`.
pub fn unwrap_image(raw: &str) -> &str {
    let t = raw.trim();
    match MD_IMAGE.captures(t) {
        Some(c) => c.get(1).or(c.get(2)).map_or("", |m| m.as_str()).trim(),
        None => t,
    }
}

/// A full URL round an absolute path (`http://localhost:7777/Users/...`): the scheme and address.
static URL_HOST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[hH][tT][tT][pP][sS]?://[^/\s?#]+/").unwrap());

/// The attachment an `images` entry names by its file in the board's attachments folder `dir` (prompts show board
/// links as those paths, `localize_attachments`), also wrapped in a full URL: the name of a stored-photo file, or None.
/// Only a file directly in `dir` (no `.` or `..` step) with a valid image attachment name counts.
pub fn attachment_photo_at(raw: &str, dir: &Path) -> Option<String> {
    let t = unwrap_image(raw);
    let t = match URL_HOST.find(t) {
        Some(m) => &t[m.end() - 1..],
        None => t,
    };
    let path = Path::new(t);
    if !t.starts_with('/') || t.split('/').any(|step| step == "." || step == "..") {
        return None;
    }
    let name = path.file_name()?.to_str()?;
    (path.parent() == Some(dir) && attachment_type(name).is_some_and(is_image_type)).then(|| name.to_string())
}

/// `images` entry → what it names. Markdown is unwrapped first. A board link must name an image attachment (png,
/// jpg, gif, webp); anything that isn't a board link and doesn't start with `/` is `Bad`.
pub fn image_ref(raw: &str) -> ImageRef {
    let t = unwrap_image(raw);
    if let Some(c) = BOARD_LINK.captures(t) {
        let name = &c[1];
        return if attachment_type(name).is_some_and(is_image_type) { ImageRef::Board(name.to_string()) } else { ImageRef::Bad };
    }
    // A board path that isn't a photo link (`/api/attachments/../x`) is never read as a file on this Mac.
    if t.starts_with('/') && !t.starts_with("//") && !t.starts_with("/api/") { ImageRef::Local(t.to_string()) } else { ImageRef::Bad }
}

/// The attachment extension of a local photo's name (`jpeg` → `jpg`), or None when it isn't a png, jpg, gif or webp.
pub fn image_ext(path: &str) -> Option<&'static str> {
    let file = path.rsplit('/').next().unwrap_or("");
    if !file.contains('.') {
        return None;
    }
    let ext = ext_of(file);
    let ext = if ext == "jpeg" { "jpg" } else { ext.as_str() };
    IMAGE_TYPES.iter().map(|(_, e)| *e).find(|e| *e == ext)
}

/// The image type for an attachment extension (`png` → `image/png`).
pub fn image_type_of(ext: &str) -> Option<&'static str> {
    IMAGE_TYPES.iter().find(|(_, e)| *e == ext).map(|(t, _)| *t)
}

/// Whether the first bytes are those of an image of this extension (png, jpg, gif, webp).
pub fn looks_like_image(ext: &str, bytes: &[u8]) -> bool {
    image_type_of(ext).is_some() && looks_like(ext, bytes)
}

/// The line the ask_questions tool adds to its result for each photo it copied; the chat reads it back
/// (`saved_photos`) to show the copy in place of the path.
pub const PHOTO_SAVED: &str = "Photo saved: ";
const PHOTO_ARROW: &str = " -> /api/attachments/";

pub fn photo_saved_line(path: &str, name: &str) -> String {
    format!("{PHOTO_SAVED}{path}{PHOTO_ARROW}{name}")
}

/// The `Photo saved:` lines of a tool result: (local path, attachment name), only valid image names.
pub fn saved_photos(result: &str) -> Vec<(String, String)> {
    result
        .lines()
        .filter_map(|l| {
            let (path, name) = l.trim_end().strip_prefix(PHOTO_SAVED)?.rsplit_once(PHOTO_ARROW)?;
            attachment_type(name).is_some_and(is_image_type).then(|| (path.to_string(), name.to_string()))
        })
        .collect()
}

/// A question's `images` as the chat shows them: every entry a `/api/attachments/<name>` link. Local paths become
/// the copy the tool saved (from `saved`); anything else (a path with no copy, a link to no image) is left out, so
/// the page never gets a path on this Mac. None when nothing is left.
pub fn shown_images(raw: &Value, saved: &[(String, String)]) -> Option<Value> {
    let list: Vec<Value> = raw
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .filter_map(|r| {
            // A photo the tool named by its own line: a copied file, or one already in the attachments folder (also
            // inside a full URL, which isn't a `Local` path).
            if let Some((_, n)) = saved.iter().find(|(sp, _)| sp == unwrap_image(r)) {
                return Some(n.clone());
            }
            match image_ref(r) {
                ImageRef::Board(n) => Some(n),
                ImageRef::Local(_) | ImageRef::Bad => None,
            }
        })
        .take(MAX_QUESTION_IMAGES)
        .map(|n| Value::String(format!("/api/attachments/{n}")))
        .collect();
    (!list.is_empty()).then_some(Value::Array(list))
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

fn avatars_file(root: &Path) -> PathBuf {
    root.join("avatars.json")
}

/// The saved looks, cleaned on every read (the file itself only changes on a save).
pub fn list_avatars(root: &Path) -> Map<String, Value> {
    match std::fs::read_to_string(avatars_file(root)).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
        Some(v) => clean_avatars(&v),
        None => Map::new(),
    }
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
            let map = list_avatars(root);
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

fn snippets_file(root: &Path) -> PathBuf {
    root.join("snippets.json")
}

fn read_snippets(root: &Path) -> Vec<Value> {
    match std::fs::read_to_string(snippets_file(root)).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
        Some(Value::Array(a)) => a,
        _ => Vec::new(),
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

/// The starter snippets, shown as phone buttons above a ticket chat's reply box: (name, text).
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

/// Adds the starter snippets once per data folder (global, as buttons), skipping a name the user already has on all
/// boards. A small fixed list, so this stays cheap on the list's read path. Nothing to add: false.
pub fn add_starter_snippets(root: &Path, bus: &crate::bus::Bus) -> bool {
    static ONCE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _g = ONCE.lock().unwrap_or_else(|e| e.into_inner());
    if starters_file(root).exists() {
        return false;
    }
    let mut list = read_snippets(root);
    let at = now();
    let mut added = false;
    for (name, text) in STARTER_SNIPPETS {
        if list.iter().any(|s| s_str(s, "scope") == "global" && s_str(s, "name") == name) {
            continue;
        }
        list.push(json!({ "id": new_id(), "name": name, "text": text, "scope": "global", "button": true, "createdAt": at, "updatedAt": at }));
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

/// `Snippets.create`.
pub fn create_snippet(root: &Path, input: &Value, bus: &crate::bus::Bus) -> Result<Value, Refusal> {
    let mut list = read_snippets(root);
    let (name, text, scope) = validate_snippet(root, input, &list, None)?;
    let at = now();
    let mut s = json!({ "id": new_id(), "name": name, "text": text, "scope": scope, "createdAt": at, "updatedAt": at });
    // "Show as button" (a phone button above a ticket chat's reply box): only when asked, so files stay as they were.
    if let Some(b) = input.get("button").and_then(Value::as_bool) {
        s["button"] = b.into();
    }
    list.push(s.clone());
    write_snippets(root, &list, bus)?;
    Ok(s)
}

/// `Snippets.update`.
pub fn update_snippet(root: &Path, id: &str, patch: &Value, bus: &crate::bus::Bus) -> Result<Value, Refusal> {
    let mut list = read_snippets(root);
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
    let list = read_snippets(root);
    if !list.iter().any(|s| s_str(s, "id") == id) {
        return Err((404, "snippet not found".into()));
    }
    let kept: Vec<Value> = list.into_iter().filter(|s| s_str(s, "id") != id).collect();
    write_snippets(root, &kept, bus)
}

/// `Snippets.dropScope`: a deleted board's own snippets go with it.
pub fn drop_snippet_scope(root: &Path, profile: &str, bus: &crate::bus::Bus) {
    let list = read_snippets(root);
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

    #[test]
    fn question_photo_refs() {
        let png = format!("{}.png", "a".repeat(32));
        let b = |n: &str| ImageRef::Board(n.to_string());
        assert_eq!(image_ref(&format!("/api/attachments/{png}")), b(&png));
        assert_eq!(image_ref(&format!(" http://127.0.0.1:7777/api/attachments/{png}?name=x.png ")), b(&png));
        assert_eq!(image_ref(&format!("https://mac.tail1.ts.net/api/attachments/{png}#top")), b(&png));
        assert_eq!(image_ref(&format!("![cat](/api/attachments/{png})")), b(&png));
        assert_eq!(image_ref(&format!("![](<http://localhost:7777/api/attachments/{png}> \"t\")")), b(&png));
        assert_eq!(image_ref("![x](/Users/me/My Photos/a.png)"), ImageRef::Bad);
        assert_eq!(image_ref("![x](</Users/me/My Photos/a.png>)"), ImageRef::Local("/Users/me/My Photos/a.png".into()));
        assert_eq!(image_ref("/Users/me/shot.JPEG"), ImageRef::Local("/Users/me/shot.JPEG".into()));
        // Not an image attachment, not a board link, not absolute.
        assert_eq!(image_ref(&format!("/api/attachments/{}.pdf", "b".repeat(32))), ImageRef::Bad);
        assert_eq!(image_ref("/api/attachments/../../etc/passwd"), ImageRef::Bad);
        assert_eq!(image_ref("https://example.com/cat.png"), ImageRef::Bad);
        assert_eq!(image_ref("//example.com/cat.png"), ImageRef::Bad);
        assert_eq!(image_ref("shots/a.png"), ImageRef::Bad);
        assert_eq!(image_ext("/x/a.JPEG"), Some("jpg"));
        assert_eq!(image_ext("/x/a.webp"), Some("webp"));
        assert_eq!(image_ext("/x/a.pdf"), None);
        assert_eq!(image_ext("/x.y/png"), None);
        assert!(looks_like_image("png", &[0x89, 0x50, 0x4e, 0x47, 0]));
        assert!(!looks_like_image("png", b"%PDF-1.4"));
        assert!(!looks_like_image("pdf", b"%PDF-1.4"));
    }

    #[test]
    fn photos_in_the_attachments_folder() {
        let png = format!("{}.png", "a".repeat(32));
        let dir = Path::new("/Users/me/.claude-kanban/attachments");
        let at = |r: &str| attachment_photo_at(r, dir);
        assert_eq!(at(&format!("/Users/me/.claude-kanban/attachments/{png}")), Some(png.clone()));
        assert_eq!(at(&format!(" ![x](/Users/me/.claude-kanban/attachments/{png}) ")), Some(png.clone()));
        assert_eq!(at(&format!("http://localhost:7777/Users/me/.claude-kanban/attachments/{png}")), Some(png.clone()));
        assert_eq!(at(&format!("https://mac.tail1.ts.net/Users/me/.claude-kanban/attachments/{png}")), Some(png.clone()));
        // Elsewhere, a `..` or `.` step, a sub-folder, a name that isn't an attachment's, or not an image.
        assert_eq!(at(&format!("/Users/me/other/attachments/{png}")), None);
        assert_eq!(at(&format!("/Users/me/.claude-kanban/attachments/../attachments/{png}")), None);
        assert_eq!(at(&format!("/Users/me/.claude-kanban/attachments/./{png}")), None);
        assert_eq!(at(&format!("/Users/me/.claude-kanban/attachments/x/{png}")), None);
        assert_eq!(at("/Users/me/.claude-kanban/attachments/cat.png"), None);
        assert_eq!(at(&format!("/Users/me/.claude-kanban/attachments/{}.pdf", "b".repeat(32))), None);
        assert_eq!(at(&format!("Users/me/.claude-kanban/attachments/{png}")), None);
        assert_eq!(at(&format!("/api/attachments/{png}")), None);
    }

    #[test]
    fn question_photos_shown_as_board_links_only() {
        let png = format!("{}.png", "a".repeat(32));
        let jpg = format!("{}.jpg", "c".repeat(32));
        let result = format!("Shown to the user as a form.\n{}\nPhoto saved: /x/evil.png -> /api/attachments/../secret.png", photo_saved_line("/Users/me/a b.jpg", &jpg));
        let saved = saved_photos(&result);
        assert_eq!(saved, vec![("/Users/me/a b.jpg".to_string(), jpg.clone())]);
        let raw = json!(["/Users/me/a b.jpg", format!("![x](/api/attachments/{png})"), "/Users/me/not-copied.png", "https://example.com/x.png", 5]);
        assert_eq!(shown_images(&raw, &saved), Some(json!([format!("/api/attachments/{jpg}"), format!("/api/attachments/{png}")])));
        // Before the result arrives: only the board link; never a local path.
        assert_eq!(shown_images(&raw, &[]), Some(json!([format!("/api/attachments/{png}")])));
        assert_eq!(shown_images(&json!(["/Users/me/x.png"]), &[]), None);
        assert_eq!(shown_images(&json!("nope"), &[]), None);
        // A photo the tool named by its attachments-folder path, also inside a full URL (`attachment_photo_at`).
        let url = format!("http://localhost:7777/Users/me/.claude-kanban/attachments/{png}");
        let saved = saved_photos(&photo_saved_line(&url, &png));
        assert_eq!(shown_images(&json!([format!("![x]({url})")]), &saved), Some(json!([format!("/api/attachments/{png}")])));
        assert_eq!(shown_images(&json!([url]), &[]), None);
        let many: Vec<String> = (0..10).map(|_| format!("/api/attachments/{png}")).collect();
        assert_eq!(shown_images(&json!(many), &[]).unwrap().as_array().unwrap().len(), MAX_QUESTION_IMAGES);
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
    fn snippet_starters_once_and_button_flag() {
        let d = tempfile::tempdir().unwrap();
        let bus = crate::bus::Bus::new();
        // A user's own global "continue" stays; the other three are added as buttons.
        let mine = create_snippet(d.path(), &json!({ "name": "continue", "text": "go on" }), &bus).unwrap();
        assert!(mine.get("button").is_none(), "no button field unless asked");
        assert!(add_starter_snippets(d.path(), &bus));
        let list = list_snippets(d.path(), None);
        let names: Vec<&str> = list.iter().map(|s| s_str(s, "name")).collect();
        assert_eq!(names, ["continue", "land-it", "run-the-tests", "what-is-left"]);
        assert_eq!(s_str(&list[0], "text"), "go on");
        assert!(list[1..].iter().all(|s| s["button"] == json!(true) && s_str(s, "scope") == "global"));
        // A deleted starter doesn't come back.
        remove_snippet(d.path(), s_str(&list[1], "id"), &bus).unwrap();
        assert!(!add_starter_snippets(d.path(), &bus));
        assert_eq!(list_snippets(d.path(), None).len(), 3);
        // The switch: patched on and off, other fields kept.
        let on = update_snippet(d.path(), s_str(&mine, "id"), &json!({ "button": true }), &bus).unwrap();
        assert_eq!((on["button"].clone(), s_str(&on, "text")), (json!(true), "go on"));
        let off = update_snippet(d.path(), s_str(&mine, "id"), &json!({ "text": "keep going", "button": false }), &bus).unwrap();
        assert_eq!(off["button"], json!(false));
        let made = create_snippet(d.path(), &json!({ "name": "x", "text": "y", "button": true }), &bus).unwrap();
        assert_eq!(made["button"], json!(true));
    }
}
