//! The files people add to a shared ticket: one total for the whole share, none while the disk is nearly full, and the
//! ones no message took go again (after a day, or when the share ends). All blocking.

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::sync::Arc;

use ckanban_board::tickets::files;

use super::{Refused, Shares, error, messages, refusal};

/// What the user's own work keeps free on the disk.
const DISK_KEEPS: u64 = 2 * 1024 * 1024 * 1024;

/// Bytes free where `dir` is; None when the system doesn't say. `CKANBAN_SHARE_DISK_FREE`: test hook.
fn disk_free(dir: &Path) -> Option<u64> {
    if let Some(n) = std::env::var("CKANBAN_SHARE_DISK_FREE").ok().and_then(|v| v.parse().ok()) {
        return Some(n);
    }
    let path = std::ffi::CString::new(dir.to_str()?).ok()?;
    let mut s = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: `path` ends with a 0 byte and `s` has room for the answer, read only when the call says it filled it.
    let s = unsafe { (libc::statvfs(path.as_ptr(), s.as_mut_ptr()) == 0).then(|| s.assume_init()) }?;
    #[allow(clippy::unnecessary_cast)] // Their widths differ between systems.
    Some((s.f_bavail as u64).saturating_mul(s.f_frsize as u64))
}

impl Shares {
    /// Whether a file of this size may come in now.
    pub(super) fn room_for(&self, sid: &str, size: u64) -> Result<(), Refused> {
        if disk_free(self.store.root()).is_some_and(|free| free < DISK_KEEPS.saturating_add(size)) {
            return Err(error(507, "the computer that shares this ticket is almost out of space; no file can be added now"));
        }
        self.store.share(sid).filter(|s| s.open()).ok_or_else(|| error(404, "not found"))?.room(size).map_err(refusal)
    }

    /// Saves a file that came in and counts it. Its name.
    pub(super) fn keep_upload(&self, sid: &str, ext: Option<&str>, bytes: &[u8]) -> Result<String, Refused> {
        let _one = self.adding.lock();
        self.room_for(sid, bytes.len() as u64)?;
        let lost = |status: u16, e: String| error(status, if status >= 500 { "the file couldn't be saved".into() } else { e });
        let name = files::save_attachment(&files::attachments_dir(self.store.root()), ext, bytes).map_err(|(status, e)| lost(status, e))?;
        // Not counted (the share ended meanwhile, or the disk is full): not kept.
        self.store.add_upload(sid, &name, bytes.len() as u64).map_err(|(status, e)| {
            files::delete_attachments(self.store.root(), std::slice::from_ref(&name));
            lost(status, e)
        })?;
        Ok(name)
    }

    /// Removes files no message took. Asked of the ticket's messages once more: a stop between a message and its note
    /// here must not cost it its file.
    pub(super) fn sweep_uploads(self: &Arc<Self>, now: f64) {
        for (s, mut names) in self.store.uploads_over(now) {
            let log = ckanban_core::DataDir::new(self.store.root().to_path_buf()).ticket_dir(&s.profile, &s.ticket_id).join(messages::FILE);
            let used = match named_in(&log, &names) {
                Ok(used) => used,
                Err(e) => {
                    eprintln!("[share] {}/{}: can't read the messages, added files stay for now: {e}", s.profile, s.ticket_id);
                    continue;
                }
            };
            self.store.uploads_used(&s.id, &used);
            names.retain(|n| !used.contains(n));
            files::delete_attachments(self.store.root(), &names);
            self.store.uploads_gone(&s.id, &names);
        }
    }
}

/// Which of these names the file holds, read line by line. A missing file holds none.
fn named_in(file: &Path, names: &[String]) -> std::io::Result<Vec<String>> {
    let f = match std::fs::File::open(file) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e),
    };
    let mut found: Vec<String> = vec![];
    for line in BufReader::new(f).split(b'\n') {
        let line = line?;
        let line = String::from_utf8_lossy(&line);
        for n in names {
            if !found.contains(n) && line.contains(n.as_str()) {
                found.push(n.clone());
            }
        }
    }
    Ok(found)
}
