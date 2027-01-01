//! `send_file` from a ticket's own run or chat (`POST .../tickets/:id/send-file`): a file from the ticket's outputs
//! folder or its working folder is copied into the board's attachments, and the tool answer carries the board link
//! the ticket chat shows as a file card or an inline photo (`sessions::markers::sent_file_text`). The route checks the
//! caller is this ticket's own run; here the file is checked: inside one of the two folders after links are resolved,
//! not hidden, a kind the chat can show, at most `MAX_ATTACHMENT_BYTES` (an mp4: any size, copied piece by piece).
//! Every refusal says where the file is and what to do instead, so a run can tell the user rather than retry. The Chat
//! page's teammate goes through the same
//! checks with folders of its own (`send_from`, called by `rust/board/src/chatpage/files.rs`).

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::board::{RunLoop, ts};
use crate::tickets::files;
use crate::tickets::writer::Refusal;

/// Where a file may come from, and the words of the refusals for whoever asks.
pub struct Folders {
    /// The folders a file may lie in.
    pub roots: Vec<PathBuf>,
    /// The one of them for files made for the user.
    pub outputs: PathBuf,
    /// A teammate's chat on the Chat page, not a ticket.
    pub chat: bool,
}

impl Folders {
    /// What the refusals end with: where the user can still find the file.
    fn fallback(&self, path: &str) -> String {
        if self.chat {
            return format!("Tell the user where the file is instead ({path}).");
        }
        format!(
            "Tell the user where the file is instead ({path}); files in this ticket's outputs folder ({}) also show in the ticket's Outputs tab.",
            self.outputs.display()
        )
    }

    fn outside(&self, path: &str) -> String {
        let out = self.outputs.display();
        let from = if self.chat {
            format!("only takes files from this chat's own folder ({out}), this board's folder and any ticket's outputs folder")
        } else {
            format!("only posts files from this ticket's own folders (its outputs folder {out} or its working folder)")
        };
        format!("send_file {from}, and {path} is outside them. Copy the file into {out} and call send_file again, or {}", self.fallback(path).replacen("Tell", "tell", 1))
    }
}

impl RunLoop {
    /// The ticket's working folder: its own folder, its copy of the project, else the project folder (runs edit it in place).
    fn work_folder(&self, slug: &str, id: &str) -> Option<PathBuf> {
        let t = self.get(slug, id)?;
        let dir = ts(&t, "workdir").or_else(|| ts(&t, "worktree")).map(str::to_string);
        let dir = dir.or_else(|| self.profile(slug)?.get("path").and_then(Value::as_str).map(str::to_string))?;
        (!dir.is_empty()).then(|| PathBuf::from(dir))
    }

    /// Copies `path` into the attachments: `{ name, url, bytes, image }`. Blocking (file reads).
    pub fn send_file(&self, slug: &str, id: &str, path: &str) -> Result<Value, Refusal> {
        let outputs = self.outputs_dir(slug, id);
        let roots = [Some(outputs.clone()), self.work_folder(slug, id)].into_iter().flatten().collect();
        self.send_from(path, &Folders { roots, outputs, chat: false })
    }

    /// `send_file` for a file in one of `from`'s folders. The caller has checked who asks. Blocking.
    pub fn send_from(&self, path: &str, from: &Folders) -> Result<Value, Refusal> {
        let path = path.trim();
        if path.is_empty() {
            return Err((400, "path is required: the absolute path of the file to show the user".into()));
        }
        if !Path::new(path).is_absolute() {
            return Err((400, format!("path must be an absolute path, like {}", from.outputs.join("quote.pdf").display())));
        }
        copy_checked(path, from, &files::attachments_dir(&self.root), &|| {})
    }
}

/// The checks and the copy of `send_file`; `between` runs after the checks and before the read (tests swap the
/// file there).
fn copy_checked(path: &str, from: &Folders, attach: &Path, between: &dyn Fn()) -> Result<Value, Refusal> {
    let Ok(real) = std::fs::canonicalize(path) else {
        return Err((404, format!("send_file found no such file: {path}. Check the path; files you made for the user belong in {}.", from.outputs.display())));
    };
    let roots: Vec<PathBuf> = from.roots.iter().filter_map(|r| std::fs::canonicalize(r).ok()).collect();
    let Some(inside) = roots.iter().find(|r| real.starts_with(r) && real != **r) else {
        return Err((403, from.outside(path)));
    };
    let rest = real.strip_prefix(inside).unwrap_or(&real);
    if rest.components().any(|c| c.as_os_str().to_string_lossy().starts_with('.')) {
        return Err((403, format!("Hidden files (like .env) and files in hidden folders aren't posted to the chat: {path}.")));
    }
    let Ok(meta) = std::fs::metadata(&real) else { return Err((404, format!("send_file found no such file: {path}"))) };
    if !meta.is_file() {
        return Err((400, format!("{path} is a folder, not a file: pass the path of one file.")));
    }
    let name = files::clean_file_name(&real.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
    let Some(ext) = files::upload_ext("application/octet-stream", Some(&name)) else {
        return Err((415, format!("The chat can't show this kind of file ({} can). {}", files::KINDS, from.fallback(path))));
    };
    if files::is_video(&ext) {
        between();
        let mut file = open_same_file(&real, &meta, path)?;
        let (stored, bytes) = files::save_video(attach, &mut file).map_err(|(s, m)| (s, format!("{m}. {}", from.fallback(path))))?;
        return Ok(json!({ "name": name, "url": format!("/api/attachments/{stored}"), "bytes": bytes, "image": false }));
    }
    if meta.len() as usize > files::MAX_ATTACHMENT_BYTES {
        return Err((
            413,
            format!("The file is {:.1} MB; the chat takes 25 MB at most. {}", meta.len() as f64 / 1_048_576.0, from.fallback(path)),
        ));
    }
    between();
    let bytes = read_same_file(&real, &meta, path, from)?;
    let stored = files::save_attachment(attach, Some(&ext), &bytes).map_err(|(s, m)| (s, format!("{m}. {}", from.fallback(path))))?;
    let image = files::IMAGE_TYPES.iter().any(|(_, e)| *e == ext);
    Ok(json!({ "name": name, "url": format!("/api/attachments/{stored}"), "bytes": bytes.len(), "image": image }))
}

/// Opens the file that was checked: one a run may have swapped in since the check (a link out of its folders, a pipe, a
/// device, another file) is refused. Only this handle is read from then on.
fn open_same_file(real: &Path, checked: &std::fs::Metadata, path: &str) -> Result<std::fs::File, Refusal> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let changed = || (409, format!("{path} changed while send_file was copying it; call send_file again once the file is finished."));
    // No following a link at the last step and no waiting on a pipe; the handle is what gets checked and read.
    let file = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(real).map_err(|_| changed())?;
    let now = file.metadata().map_err(|_| changed())?;
    // The same file as checked (a folder on the way swapped for a link would open another one).
    if !now.is_file() || now.dev() != checked.dev() || now.ino() != checked.ino() {
        return Err(changed());
    }
    Ok(file)
}

/// Reads the file that was checked; at most the cap plus one byte is read.
fn read_same_file(real: &Path, checked: &std::fs::Metadata, path: &str, from: &Folders) -> Result<Vec<u8>, Refusal> {
    use std::io::Read;
    let file = open_same_file(real, checked, path)?;
    let mut bytes = Vec::new();
    file.take(files::MAX_ATTACHMENT_BYTES as u64 + 1).read_to_end(&mut bytes).map_err(|e| (500, format!("couldn't read {path}: {e}")))?;
    if bytes.len() > files::MAX_ATTACHMENT_BYTES {
        return Err((413, format!("The file is over 25 MB; the chat takes 25 MB at most. {}", from.fallback(path))));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PDF: &[u8] = b"%PDF-1.4\nours\n%%EOF\n";
    const SECRET: &[u8] = b"%PDF-1.4\nsomeone else's\n%%EOF\n";

    fn of(outputs: &Path) -> Folders {
        Folders { roots: vec![outputs.to_path_buf()], outputs: outputs.to_path_buf(), chat: false }
    }

    /// An mp4 with a picture track and `data` bytes of pictures.
    fn video(data: usize) -> Vec<u8> {
        let part = |name: &[u8; 4], body: &[u8]| [&(body.len() as u32 + 8).to_be_bytes()[..], name, body].concat();
        let track = part(b"trak", &part(b"mdia", &part(b"hdlr", &[&[0; 8][..], b"vide", &[0; 12]].concat())));
        [part(b"ftyp", b"isom"), part(b"moov", &track), part(b"mdat", &vec![7; data])].concat()
    }

    /// The names in the attachments folder, without the place copies arrive in, which must be empty.
    fn kept(attach: &Path) -> Vec<String> {
        assert_eq!(std::fs::read_dir(attach.join(".arriving")).map(|d| d.count()).unwrap_or(0), 0, "a partial file stayed");
        std::fs::read_dir(attach).map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n != ".arriving").collect()).unwrap_or_default()
    }

    #[test]
    fn a_video_over_25_mb_is_copied_whole() {
        let tmp = tempfile::tempdir().unwrap();
        let (outputs, attach) = (tmp.path().join("outputs"), tmp.path().join("attachments"));
        std::fs::create_dir_all(&outputs).unwrap();
        let film = video(files::MAX_ATTACHMENT_BYTES + 3);
        std::fs::write(outputs.join("film.MP4"), &film).unwrap();
        let r = copy_checked(&outputs.join("film.MP4").to_string_lossy(), &of(&outputs), &attach, &|| {}).unwrap();
        assert_eq!((&r["name"], &r["bytes"], &r["image"]), (&json!("film.MP4"), &json!(film.len()), &json!(false)));
        let names = kept(&attach);
        assert_eq!(names.len(), 1);
        assert_eq!(r["url"], format!("/api/attachments/{}", names[0]));
        assert!(names[0].ends_with(".mp4"));
        assert!(std::fs::read(attach.join(&names[0])).unwrap() == film);
    }

    #[test]
    fn words_called_mp4_are_refused_and_so_is_a_swapped_video() {
        let tmp = tempfile::tempdir().unwrap();
        let (outputs, attach) = (tmp.path().join("outputs"), tmp.path().join("attachments"));
        std::fs::create_dir_all(&outputs).unwrap();
        let file = outputs.join("film.mp4");
        std::fs::write(&file, "just words").unwrap();
        let (status, why) = copy_checked(&file.to_string_lossy(), &of(&outputs), &attach, &|| {}).unwrap_err();
        assert_eq!(status, 400);
        assert!(why.starts_with("file is not a valid MP4 video") && why.contains(&*file.to_string_lossy()), "{why}");
        std::fs::write(&file, video(50)).unwrap();
        std::fs::write(tmp.path().join("other.mp4"), video(90)).unwrap();
        let swap = || {
            std::fs::remove_file(&file).unwrap();
            std::os::unix::fs::symlink(tmp.path().join("other.mp4"), &file).unwrap();
        };
        assert_eq!(copy_checked(&file.to_string_lossy(), &of(&outputs), &attach, &swap).map_err(|e| e.0), Err(409));
        assert!(kept(&attach).is_empty());
    }

    /// A run swaps its checked file for a link to a file outside its folders after the check: nothing is copied.
    #[test]
    fn a_file_swapped_after_the_check_is_not_copied() {
        let tmp = tempfile::tempdir().unwrap();
        let (outputs, outside, attach) = (tmp.path().join("outputs"), tmp.path().join("other"), tmp.path().join("attachments"));
        std::fs::create_dir_all(&outputs).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let file = outputs.join("quote.pdf");
        std::fs::write(&file, PDF).unwrap();
        std::fs::write(outside.join("secret.pdf"), SECRET).unwrap();
        let swap = || {
            std::fs::remove_file(&file).unwrap();
            std::os::unix::fs::symlink(outside.join("secret.pdf"), &file).unwrap();
        };
        let r = copy_checked(&file.to_string_lossy(), &of(&outputs), &attach, &swap);
        let copied: Vec<Vec<u8>> = std::fs::read_dir(&attach).map(|d| d.flatten().map(|e| std::fs::read(e.path()).unwrap()).collect()).unwrap_or_default();
        assert!(!copied.iter().any(|b| b == SECRET), "the outside file was copied: {r:?}");
        assert!(r.is_err(), "a swapped file must be refused: {r:?}");
    }

    /// A file that grows past the cap after the check is refused, and at most the cap plus one byte is read.
    #[test]
    fn a_file_that_grows_after_the_check_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let (outputs, attach) = (tmp.path().join("outputs"), tmp.path().join("attachments"));
        std::fs::create_dir_all(&outputs).unwrap();
        let file = outputs.join("quote.pdf");
        std::fs::write(&file, PDF).unwrap();
        let grow = || {
            let mut big = PDF.to_vec();
            big.resize(files::MAX_ATTACHMENT_BYTES + 10, b'x');
            std::fs::write(&file, big).unwrap();
        };
        let r = copy_checked(&file.to_string_lossy(), &of(&outputs), &attach, &grow);
        assert_eq!(r.map_err(|e| e.0), Err(413));
    }

    #[test]
    fn a_plain_file_inside_is_copied() {
        let tmp = tempfile::tempdir().unwrap();
        let (outputs, attach) = (tmp.path().join("outputs"), tmp.path().join("attachments"));
        std::fs::create_dir_all(&outputs).unwrap();
        std::fs::write(outputs.join("quote.pdf"), PDF).unwrap();
        let r = copy_checked(&outputs.join("quote.pdf").to_string_lossy(), &of(&outputs), &attach, &|| {}).unwrap();
        assert_eq!(r["name"], "quote.pdf");
        assert_eq!(r["bytes"], PDF.len());
    }
}
