//! Attachment names and the photos of a question form (ask_questions `images`): what a stored attachment is, and
//! how a question's photos are shown. Here, in the base crate, because the providers' chat readers show question
//! photos; `ckanban-board-data` re-exports all of it at `tickets::files`.

use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

pub const IMAGE_TYPES: [(&str, &str); 4] = [("image/png", "png"), ("image/jpeg", "jpg"), ("image/gif", "gif"), ("image/webp", "webp")];
pub const DOC_EXTS: [&str; 4] = ["pdf", "docx", "xlsx", "pptx"];
pub const TEXT_EXTS: [&str; 31] = [
    "txt", "md", "csv", "tsv", "json", "js", "jsx", "ts", "tsx", "py", "rb", "go", "java", "c", "h", "cpp", "cs", "php", "swift", "kt", "rs",
    "html", "css", "yaml", "yml", "xml", "toml", "ini", "log", "sql", "sh",
];
/// Recordings and the type each is served as (Opus sound in a file is always inside Ogg).
pub const AUDIO_TYPES: [(&str, &str); 5] =
    [("mp3", "audio/mpeg"), ("m4a", "audio/mp4"), ("wav", "audio/wav"), ("ogg", "audio/ogg"), ("opus", "audio/ogg")];
/// Videos and the type each is served as.
pub const VIDEO_TYPES: [(&str, &str); 1] = [("mp4", "video/mp4")];
/// Every kind of file that can be attached, for the messages that refuse one.
pub const KINDS: &str = "images, PDF, Word, Excel, PowerPoint, audio, mp4 videos, text and code files";

pub fn is_audio(ext: &str) -> bool {
    AUDIO_TYPES.iter().any(|(e, _)| *e == ext)
}

pub fn is_video(ext: &str) -> bool {
    VIDEO_TYPES.iter().any(|(e, _)| *e == ext)
}

pub fn ext_alt() -> String {
    let mut all: Vec<&str> = IMAGE_TYPES.iter().map(|(_, e)| *e).collect();
    all.extend(DOC_EXTS);
    all.extend(AUDIO_TYPES.iter().map(|(e, _)| *e));
    all.extend(VIDEO_TYPES.iter().map(|(e, _)| *e));
    all.extend(TEXT_EXTS);
    all.join("|")
}

static NAME_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^[0-9a-f]{{32}}\\.(?:{})$", ext_alt())).unwrap());
pub fn is_attachment_name(name: &str) -> bool {
    NAME_RE.is_match(name)
}

pub fn ext_of(name: &str) -> String {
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
    if let Some((_, t)) = AUDIO_TYPES.iter().chain(&VIDEO_TYPES).find(|(e, _)| *e == ext) {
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

/// `looksLike`: the file's bytes match its type.
pub fn looks_like(ext: &str, b: &[u8]) -> bool {
    let at = |i: usize, xs: &[u8]| xs.iter().enumerate().all(|(k, x)| b.get(i + k) == Some(x));
    match ext {
        "png" => at(0, &[0x89, 0x50, 0x4e, 0x47]),
        "jpg" => at(0, &[0xff, 0xd8, 0xff]),
        "gif" => at(0, &[0x47, 0x49, 0x46, 0x38]),
        "webp" => at(0, &[0x52, 0x49, 0x46, 0x46]) && at(8, &[0x57, 0x45, 0x42, 0x50]),
        "pdf" => at(0, &[0x25, 0x50, 0x44, 0x46]),
        "docx" | "xlsx" | "pptx" => at(0, &[0x50, 0x4b, 0x03, 0x04]),
        _ if is_audio(ext) => super::audio::looks_like_audio(ext, b),
        _ if is_video(ext) => super::video::is_mp4_video(&mut std::io::Cursor::new(b)).unwrap_or(false),
        _ => TEXT_EXTS.contains(&ext) && !b[..b.len().min(8192)].contains(&0),
    }
}

pub fn is_image_type(t: &str) -> bool {
    IMAGE_TYPES.iter().any(|(x, _)| *x == t)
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

/// Whether a photo clearly stops before its end: a JPEG without its end mark, a PNG without its last chunk. Lengths come
/// from the file, so every read is checked; an odd file that isn't clearly cut is `false`, as is any other kind.
pub fn cut_off(ext: &str, b: &[u8]) -> bool {
    match ext {
        "jpg" => jpeg_cut_off(b),
        "png" => png_cut_off(b),
        _ => false,
    }
}

/// Walks the parts by their lengths to the main picture (a phone's photo carries a small preview in one of them, with an
/// end mark of its own), then looks for the end mark after it. Bytes after that mark are fine.
fn jpeg_cut_off(b: &[u8]) -> bool {
    if !b.starts_with(&[0xff, 0xd8]) {
        return false;
    }
    let mut at = 2;
    loop {
        match b.get(at) {
            None => return true,
            Some(0xff) => {}
            Some(_) => return false,
        }
        let Some(&mark) = b.get(at + 1) else { return true };
        match mark {
            // Filler before a mark.
            0xff => {
                at += 1;
                continue;
            }
            // Marks without a length don't belong before the picture.
            0x00 | 0x01 | 0xd0..=0xd9 => return false,
            _ => {}
        }
        let Some(len) = b.get(at + 2..at + 4).map(|l| usize::from(u16::from_be_bytes([l[0], l[1]]))) else { return true };
        if len < 2 {
            return false;
        }
        at += 2 + len;
        if at > b.len() {
            // A file that still has its end only has a damaged length.
            return !b.ends_with(&[0xff, 0xd9]);
        }
        // The picture itself: its data never holds the end mark.
        if mark == 0xda {
            return !b[at..].windows(2).any(|w| w == [0xff, 0xd9]);
        }
    }
}

/// Walks the chunks by their lengths to the last one, `IEND`.
fn png_cut_off(b: &[u8]) -> bool {
    if !b.starts_with(b"\x89PNG\r\n\x1a\n") {
        return false;
    }
    let mut at = 8usize;
    loop {
        let Some(head) = b.get(at..at + 8) else { return true };
        let (len, kind) = (u32::from_be_bytes([head[0], head[1], head[2], head[3]]), &head[4..]);
        if kind == b"IEND" {
            return false;
        }
        // No real chunk: a name is four letters, and a length stays under 2^31.
        if !kind.iter().all(u8::is_ascii_alphabetic) || len > i32::MAX as u32 {
            return false;
        }
        at = at.saturating_add(len as usize).saturating_add(12);
        if at > b.len() {
            // A file that still has its end only has a damaged length.
            return !b[b.len().saturating_sub(8)..].starts_with(b"IEND");
        }
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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

    /// A JPEG part: its mark, its length, its bytes.
    fn part(mark: u8, body: &[u8]) -> Vec<u8> {
        let len = (body.len() as u16 + 2).to_be_bytes();
        [&[0xff, mark, len[0], len[1]][..], body].concat()
    }
    /// A small JPEG as a phone makes it: the preview in its first part is a whole JPEG with its own end mark.
    fn phone_photo() -> Vec<u8> {
        let preview = [&[0xff, 0xd8][..], &part(0xda, &[1, 1, 0]), &[7; 20], &[0xff, 0xd9]].concat();
        [&[0xff, 0xd8][..], &part(0xe1, &preview), &part(0xdb, &[1; 65]), &part(0xda, &[1, 1, 0]), &[0x55, 0xff, 0x00, 0x66, 0xff, 0xd0], &[9; 200], &[0xff, 0xd9]].concat()
    }
    fn chunk(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        [&(body.len() as u32).to_be_bytes()[..], kind, body, &[0; 4]].concat()
    }
    fn small_png() -> Vec<u8> {
        [&b"\x89PNG\r\n\x1a\n"[..], &chunk(b"IHDR", &[0; 13]), &chunk(b"IDAT", &[3; 300]), &chunk(b"IEND", &[])].concat()
    }

    #[test]
    fn a_cut_jpeg_is_told_from_a_whole_one() {
        let whole = phone_photo();
        assert!(!cut_off("jpg", &whole));
        assert!(!cut_off("jpg", &[&whole[..], b"more bytes after the end"].concat()));
        // Cut in the picture itself, in a part before it, and right after a part: the preview's end mark doesn't count.
        for keep in [whole.len() - 2, whole.len() - 100, 90, 60, 20] {
            assert!(cut_off("jpg", &whole[..keep]), "{keep}");
        }
        let after_preview = 2 + part(0xe1, &[0; 33]).len();
        assert!(cut_off("jpg", &whole[..after_preview]));
    }

    #[test]
    fn a_cut_png_is_told_from_a_whole_one() {
        let whole = small_png();
        assert!(!cut_off("png", &whole));
        assert!(!cut_off("png", &[&whole[..], b"more"].concat()));
        // Only the last chunk's checksum is missing: the picture is all there.
        assert!(!cut_off("png", &whole[..whole.len() - 4]));
        for keep in [whole.len() - 12, whole.len() - 7, 200, 33, 20] {
            assert!(cut_off("png", &whole[..keep]), "{keep}");
        }
    }

    #[test]
    fn an_odd_photo_is_never_called_cut() {
        // A damaged length that runs past the end of a file that still has its end.
        let mut jpg = phone_photo();
        (jpg[4], jpg[5]) = (0xff, 0xff);
        assert!(!cut_off("jpg", &jpg));
        let mut png = small_png();
        png[8..12].copy_from_slice(&[0x7f, 0xff, 0xff, 0xff]);
        assert!(!cut_off("png", &png));
        png[8..12].copy_from_slice(&[0xff; 4]);
        assert!(!cut_off("png", &png));
        // A length smaller than itself, bytes where a mark should be, and kinds that aren't checked.
        assert!(!cut_off("jpg", &[0xff, 0xd8, 0xff, 0xe1, 0, 0, 1, 2, 3]));
        assert!(!cut_off("jpg", &[0xff, 0xd8, 0xff, 0xdb, 0, 3, 1, 0x41, 0x42]));
        assert!(!cut_off("gif", b"GIF89a"));
        assert!(!cut_off("webp", b"RIFF\0\0\0\0WEBP"));
        // Every length of every sample, and every byte of it damaged, gives an answer.
        for (ext, whole) in [("jpg", phone_photo()), ("png", small_png())] {
            for i in 0..whole.len() {
                cut_off(ext, &whole[..i]);
                let mut odd = whole.clone();
                odd[i] = 0xff;
                cut_off(ext, &odd);
            }
        }
    }
}
