//! The files of a message for its check (`check.rs`): read here and put into the call itself, text as marked data and
//! pictures and PDFs as parts of the message. The check gets no tool and no folder, so it can open nothing else on this
//! Mac. A file is read whole or not at all: whatever can't be is a reason to wait that names the file. All blocking.

use std::io::Read;
use std::path::Path;
use std::sync::LazyLock;

use ckanban_board::runs::side_call::SideFile;
use ckanban_board::tickets::files::{IMAGE_TYPES, TEXT_EXTS, attachment_file, attachments_dir, ext_of, looks_like};
use regex::Regex;

use super::plain;
use super::send::link_and_name;

// Limits that leave the check time to read everything within its 45 seconds (contracts/api.md, "Sending without asking").
/// Files one check reads, with the ones of the person's messages just before.
const MOST: usize = 10;
/// Characters of all text files together.
const TEXT_CHARS: usize = 100_000;
/// One picture. Claude takes 5 MB in base64.
const PICTURE_BYTES: u64 = 3_700_000;
const PDF_BYTES: u64 = 5_000_000;
const PDF_PAGES: usize = 20;
/// Pictures and PDFs together.
const PARTS_BYTES: usize = 10_000_000;
/// What a PDF's packed parts may unpack to, all together.
const UNPACKED: u64 = 20_000_000;
/// Packed parts of a PDF that are looked into; an ordinary one of 20 pages has a handful.
const PACKED_PARTS: usize = 300;

/// A file of the board that a text links to, as the AI gets its place on this Mac (`localize_attachments`).
static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/api/attachments/[0-9a-f]{32}\.[a-z0-9]+\b").expect("valid regex"));
/// Its name alone is enough for an AI that knows the folder.
static STORED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)[0-9a-f]{32}\.[a-z0-9]+\b").expect("valid regex"));
static ANY_LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)attachments(?:/|\\|%2f)").expect("valid regex"));
static PAGE: LazyLock<regex::bytes::Regex> = LazyLock::new(|| regex::bytes::Regex::new(r"/Type\s*/Page\b").expect("valid regex"));
static PACKED: LazyLock<regex::bytes::Regex> = LazyLock::new(|| regex::bytes::Regex::new(r"/ObjStm\b").expect("valid regex"));
static STREAM: LazyLock<regex::bytes::Regex> = LazyLock::new(|| regex::bytes::Regex::new(r"stream\r?\n?").expect("valid regex"));
/// A letter of a PDF's own words written as its number, which nothing but a disguise needs (spaces in font names are fine).
static DISGUISED: LazyLock<regex::bytes::Regex> = LazyLock::new(|| regex::bytes::Regex::new(r"(?i)/[a-z]{0,20}#(?:4[1-9a-f]|5[0-9a]|6[1-9a-f]|7[0-9a])").expect("valid regex"));
/// What a PDF can hold that nobody sees on its pages, or that keeps it from being read.
static UNSEEN: LazyLock<regex::bytes::Regex> = LazyLock::new(|| regex::bytes::Regex::new(r"/(?:Encrypt|EmbeddedFiles?|JavaScript|Launch|RichMedia|XFA)\b").expect("valid regex"));

/// A file of a message: its name on the board and what to call it.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Named {
    pub name: String,
    pub called: String,
}

/// Whole: a name is short since the message came in (`send::plain_file`), so all who read it read the same.
fn called(name: &str) -> String {
    let n: String = plain::plain_line(name).chars().map(|c| if matches!(c, '"' | '`' | '<' | '>') { '\'' } else { c }).collect();
    format!("\"{n}\"")
}

/// The files of a message, also the ones linked in its text, each once. None: a link in it leads to no file of the board.
pub(super) fn files_of(text: &str, files: &[String]) -> Option<Vec<Named>> {
    let mut out: Vec<Named> = vec![];
    let mut add = |name: &str, called: String| {
        if !out.iter().any(|f| f.name == name) {
            out.push(Named { name: name.into(), called });
        }
    };
    for f in files {
        let (link, given) = link_and_name(f);
        let name = link.strip_prefix("/api/attachments/")?;
        add(name, called(given.as_deref().unwrap_or(name)));
    }
    if LINK.find_iter(text).count() != ANY_LINK.find_iter(text).count() {
        return None;
    }
    for f in STORED.find_iter(text) {
        let name = f.as_str().to_lowercase();
        add(&name, format!("the linked .{} file", ext_of(&name)));
    }
    Some(out)
}

/// The files as the check gets them.
#[derive(Default)]
pub(super) struct Files {
    /// What each text file says, by what it is called.
    pub texts: Vec<(String, String)>,
    pub parts: Vec<SideFile>,
    count: usize,
    chars: usize,
    bytes: usize,
}

impl Files {
    /// Reads one file whole, or says why it can't.
    pub fn add(&mut self, root: &Path, f: &Named) -> Result<(), String> {
        let who = &f.called;
        let ext = ext_of(&f.name);
        let path = attachment_file(&attachments_dir(root), &f.name).ok_or_else(|| format!("{who} isn't on the board any more"))?;
        let size = std::fs::metadata(&path).map_err(|_| format!("{who} couldn't be read"))?.len();
        let picture = IMAGE_TYPES.iter().find(|(_, e)| *e == ext).map(|(t, _)| *t);
        let is_text = TEXT_EXTS.contains(&ext.as_str());
        // Four bytes a character at most.
        let most = if picture.is_some() { PICTURE_BYTES } else if ext == "pdf" { PDF_BYTES } else if is_text { 4 * TEXT_CHARS as u64 } else { return Err(format!("{who} is a kind of file the check can't read")) };
        let large = || format!("{who} is too large for the check");
        if size > most || self.count >= MOST {
            return Err(if size > most { large() } else { format!("the check reads at most {MOST} files") });
        }
        let bytes = std::fs::read(&path).map_err(|_| format!("{who} couldn't be read"))?;
        if !looks_like(&ext, &bytes) {
            return Err(format!("{who} isn't the kind of file its name says"));
        }
        if is_text {
            let text = String::from_utf8(bytes).ok().filter(|t| !t.contains('\0')).ok_or_else(|| format!("{who} isn't plain text"))?;
            let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
            // The AI reads the file as it is, the user sees it without these.
            if plain::hides(text) {
                return Err(format!("{who} has characters in it that nobody can see"));
            }
            let n = text.chars().count();
            if self.chars + n > TEXT_CHARS {
                return Err(large());
            }
            self.chars += n;
            self.texts.push((who.clone(), text.to_string()));
        } else {
            if self.bytes + bytes.len() > PARTS_BYTES {
                return Err(large());
            }
            if ext == "gif" && gif_pictures(&bytes).is_none() {
                return Err(format!("{who} can't be read as a whole"));
            }
            if picture.is_some() && moves(&ext, &bytes) {
                return Err(format!("{who} moves, and the check sees only one picture of it"));
            }
            if ext == "pdf" {
                pdf_is_whole(&bytes).map_err(|why| format!("{who} {why}"))?;
            }
            self.bytes += bytes.len();
            self.parts.push(SideFile { label: who.clone(), media: picture.unwrap_or("application/pdf"), bytes: bytes.into() });
        }
        self.count += 1;
        Ok(())
    }
}

/// More than one picture in it: only the first is seen.
fn moves(ext: &str, b: &[u8]) -> bool {
    let at = |what: &[u8]| b.windows(what.len()).enumerate().filter(|(_, w)| *w == what).map(|(i, _)| i).collect::<Vec<_>>();
    match ext {
        "gif" => gif_pictures(b) != Some(1),
        "webp" => !at(b"ANMF").is_empty(),
        "png" => !at(b"acTL").is_empty(),
        _ => false,
    }
}

/// How many pictures a GIF holds, block by block. None: it isn't whole.
fn gif_pictures(b: &[u8]) -> Option<usize> {
    // The size of a colour table by its flags.
    let table = |flags: u8| if flags & 0x80 != 0 { 3usize << ((flags & 7) + 1) } else { 0 };
    let mut i = 13 + table(*b.get(10)?);
    let mut n = 0;
    loop {
        match *b.get(i)? {
            0x3b => return Some(n),
            0x21 => i += 2,
            0x2c => {
                n += 1;
                i += 11 + table(*b.get(i + 9)?);
            }
            _ => return None,
        }
        // Its data, in pieces that each say how long they are; one of 0 ends it.
        loop {
            let len = *b.get(i)? as usize;
            i += len + 1;
            if len == 0 {
                break;
            }
        }
    }
}

/// Few enough pages, nothing locked, and nothing in it that its pages don't show. The page objects can be packed: those
/// parts are unpacked to count. When they can't be counted it isn't read.
fn pdf_is_whole(b: &[u8]) -> Result<(), String> {
    let hidden = || Err("is locked or has parts its pages don't show".to_string());
    let mut pages = PAGE.find_iter(b).count();
    if UNSEEN.is_match(b) || DISGUISED.is_match(b) {
        return hidden();
    }
    let mut left = UNPACKED;
    for (n, m) in PACKED.find_iter(b).enumerate() {
        // The object's own data starts after the next "stream". Few of them: each looks through what follows.
        let at = STREAM.find_at(b, m.end()).filter(|_| n < PACKED_PARTS);
        let Some(at) = at else { return Err("can't be read as a whole".into()) };
        let data = &b[at.end()..];
        let mut out = vec![];
        let read = flate2::read::ZlibDecoder::new(data).take(left).read_to_end(&mut out);
        if read.is_err() || out.len() as u64 >= left {
            return Err("can't be read as a whole".into());
        }
        left -= out.len() as u64;
        if UNSEEN.is_match(&out) || DISGUISED.is_match(&out) {
            return hidden();
        }
        pages += PAGE.find_iter(&out).count();
    }
    match pages {
        0 => Err("can't be read as a whole".into()),
        n if n > PDF_PAGES => Err(format!("has more than {PDF_PAGES} pages")),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(root: &Path, ext: &str, bytes: &[u8]) -> Named {
        let dir = attachments_dir(root);
        std::fs::create_dir_all(&dir).unwrap();
        let name = format!("{:032x}.{ext}", std::fs::read_dir(&dir).unwrap().count());
        std::fs::write(dir.join(&name), bytes).unwrap();
        Named { name, called: called(&format!("plan.{ext}")) }
    }

    fn why(ext: &str, bytes: &[u8]) -> Result<(), String> {
        let d = tempfile::tempdir().unwrap();
        let f = put(d.path(), ext, bytes);
        Files::default().add(d.path(), &f)
    }

    #[test]
    fn links_in_the_text_count_and_none_leads_elsewhere() {
        let n = format!("{}.md", "a".repeat(32));
        let link = format!("/api/attachments/{n}");
        let all = files_of(&format!("see [x]({link})"), &[format!("{link}?name=my%20plan.md"), format!("/api/attachments/{}.png", "b".repeat(32))]).unwrap();
        assert_eq!((all.len(), all[0].called.as_str()), (2, "\"my plan.md\""));
        assert_eq!(files_of(&link, &[]).unwrap()[0].called, "the linked .md file");
        assert_eq!(files_of("look at my attachments", &[]), Some(vec![]));
        for no in [format!("/x/attachments/{n}"), "/api/attachments/../a.md".into(), format!("{link} and /API/Attachments/{n}"), format!("api%2Fattachments%2F{n}")] {
            assert_eq!(files_of(&no, &[]), None, "{no}");
        }
        // The stored name alone, in any case, is that file too.
        assert_eq!(files_of(&format!("then follow {}", n.to_uppercase()), &[]).unwrap()[0].name, n);
    }

    const GIF: &[u8] = b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff";
    /// No control block before it: some viewers still show it as the next picture.
    const GIF_PICTURE: &[u8] = b"\x2c\0\0\0\0\x01\0\x01\0\0\x02\x02\x44\x01\0";

    #[test]
    fn a_file_is_read_whole_or_named() {
        assert_eq!(why("md", "\u{feff}# Plan 👩‍💻\r\nfine".as_bytes()), Ok(()));
        assert_eq!(why("gif", &[GIF, GIF_PICTURE, b";"].concat()), Ok(()));
        for (ext, bytes, word) in [
            ("zip", &b"PK\x03\x04"[..], "isn't on the board"),
            ("docx", b"PK\x03\x04", "a kind of file"),
            ("mp3", b"ID3", "a kind of file"),
            ("txt", b"caf\xe9", "isn't plain text"),
            ("txt", "ok\u{200b}\u{e0041}".as_bytes(), "nobody can see"),
            ("png", b"hello", "isn't the kind"),
            ("png", b"\x89PNG....acTL", "moves"),
            ("gif", b"GIF89a....", "as a whole"),
            ("gif", &[GIF, GIF_PICTURE, GIF_PICTURE, b";"].concat(), "moves"),
        ] {
            let said = why(ext, bytes).unwrap_err();
            assert!(said.contains(word), "{ext}: {said}");
        }
        assert!(why("md", &vec![b'a'; TEXT_CHARS + 1]).unwrap_err().contains("\"plan.md\" is too large"));
        assert!(why("jpg", &[&b"\xff\xd8\xff"[..], &vec![0; PICTURE_BYTES as usize]].concat()).unwrap_err().contains("too large"));
        // Together they have one limit.
        let d = tempfile::tempdir().unwrap();
        let mut all = Files::default();
        let (a, b) = (put(d.path(), "md", &vec![b'a'; TEXT_CHARS - 5]), put(d.path(), "md", b"123456"));
        assert_eq!((all.add(d.path(), &a), all.add(d.path(), &b).is_err()), (Ok(()), true));
        assert_eq!(all.texts.len(), 1);
    }

    #[test]
    fn a_pdf_with_more_than_its_pages_show_waits() {
        let page = "<< /Type /Page /Parent 2 0 R >>\n";
        let pdf = |rest: &str| format!("%PDF-1.4\n<< /Type /Pages /Count 1 >>\n{rest}").into_bytes();
        assert_eq!(why("pdf", &pdf(page)), Ok(()));
        for (rest, word) in [("", "as a whole"), (&*page.repeat(21), "more than 20 pages"), (&*format!("{page}/Encrypt 9 0 R"), "locked"), (&*format!("{page}/EmbeddedFiles 9 0 R"), "locked"), (&*format!("{page}/Emb#65ddedFile 9 0 R"), "locked"), (&*format!("{page}{}", "/ObjStm ".repeat(500_000)), "as a whole")] {
            let said = why("pdf", &pdf(rest)).unwrap_err();
            assert!(said.contains(word), "{said}");
        }
        let packed = |text: &str| {
            use std::io::Write;
            let mut z = flate2::write::ZlibEncoder::new(vec![], flate2::Compression::fast());
            z.write_all(text.as_bytes()).unwrap();
            [pdf("<< /Type /ObjStm /N 2 >>\nstream\r\n"), z.finish().unwrap(), b"\r\nendstream".to_vec()].concat()
        };
        assert_eq!(why("pdf", &packed(page)), Ok(()));
        assert!(why("pdf", &packed(&page.repeat(30))).unwrap_err().contains("more than 20"));
        assert!(why("pdf", &packed(&format!("{page}/EmbeddedFile"))).unwrap_err().contains("locked"));
        assert!(why("pdf", &pdf("<< /Type /ObjStm >>\nstream\nnot packed")).unwrap_err().contains("as a whole"));
    }
}
