//! `send_file` from a ticket's own run or chat (`POST .../tickets/:id/send-file`): a file from the ticket's outputs
//! folder or its working folder is copied into the board's attachments, and the tool answer carries the board link
//! the ticket chat shows as a file card or an inline photo (`sessions::markers::sent_file_text`). The route checks the
//! caller is this ticket's own run; here the file is checked: inside one of the two folders after links are resolved,
//! not hidden, a kind the chat can show, at most `MAX_ATTACHMENT_BYTES`. Every refusal says where the file is and
//! what to do instead, so a run can tell the user rather than retry.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::board::{RunLoop, ts};
use crate::tickets::files;
use crate::tickets::writer::Refusal;

/// What the refusals end with: where the user can still find the file.
fn fallback(path: &str, outputs: &Path) -> String {
    format!(
        "Tell the user where the file is instead ({path}); files in this ticket's outputs folder ({}) also show in the ticket's Outputs tab.",
        outputs.display()
    )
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
        let path = path.trim();
        if path.is_empty() {
            return Err((400, "path is required: the absolute path of the file to show the user".into()));
        }
        if !Path::new(path).is_absolute() {
            return Err((400, format!("path must be an absolute path, like {}", outputs.join("quote.pdf").display())));
        }
        let Ok(real) = std::fs::canonicalize(path) else {
            return Err((404, format!("send_file found no such file: {path}. Check the path; files you made for the user belong in {}.", outputs.display())));
        };
        let roots: Vec<PathBuf> = [Some(outputs.clone()), self.work_folder(slug, id)].into_iter().flatten().filter_map(|r| std::fs::canonicalize(r).ok()).collect();
        let Some(inside) = roots.iter().find(|r| real.starts_with(r) && real != **r) else {
            return Err((
                403,
                format!(
                    "send_file only posts files from this ticket's own folders (its outputs folder {} or its working folder), and {path} is outside them. Copy the file into {} and call send_file again, or {}",
                    outputs.display(),
                    outputs.display(),
                    fallback(path, &outputs).replacen("Tell", "tell", 1)
                ),
            ));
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
            return Err((415, format!("The chat can't show this kind of file (images, PDF, Word, Excel, PowerPoint, text and code files can). {}", fallback(path, &outputs))));
        };
        if meta.len() as usize > files::MAX_ATTACHMENT_BYTES {
            return Err((
                413,
                format!("The file is {:.1} MB; the chat takes 25 MB at most. {}", meta.len() as f64 / 1_048_576.0, fallback(path, &outputs)),
            ));
        }
        let bytes = std::fs::read(&real).map_err(|e| (500, format!("couldn't read {path}: {e}")))?;
        let stored = files::save_attachment(&files::attachments_dir(&self.root), Some(&ext), &bytes).map_err(|(s, m)| (s, format!("{m}. {}", fallback(path, &outputs))))?;
        let image = files::IMAGE_TYPES.iter().any(|(_, e)| *e == ext);
        Ok(json!({ "name": name, "url": format!("/api/attachments/{stored}"), "bytes": bytes.len(), "image": image }))
    }
}
