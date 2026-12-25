//! The files people add to a shared ticket: one total for the whole share, none while the disk is nearly full, and the
//! ones no message took go again (after a day, or when the share ends). All blocking.

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use ckanban_board::tickets::files;
use parking_lot::Mutex;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use super::{Note, Refused, Shares, Visitor, error, messages, refusal};

/// What the user's own work keeps free on the disk.
const DISK_KEEPS: u64 = 2 * 1024 * 1024 * 1024;

/// Files that come in at a time, each held whole in memory (up to 25 MB): one person's, and all shares' together.
const PERSON: usize = 2;
const TOGETHER: usize = 6;
/// One person's files on their way, those in line too. As many as they may send in ten minutes.
const OPEN: usize = 20;
/// Cloudflare gives up on a request whose bytes nobody takes for 30 seconds; this answer has to come before.
const WAIT: Duration = Duration::from_secs(20);

/// The line for a place, by share and person.
pub(super) struct Line {
    together: Arc<Semaphore>,
    people: Mutex<HashMap<(String, String), Arc<Semaphore>>>,
}

impl Default for Line {
    fn default() -> Line {
        Line { together: Arc::new(Semaphore::new(TOGETHER)), people: Mutex::default() }
    }
}

/// Held until the file is saved or given up.
pub(super) struct Place {
    _own: OwnedSemaphorePermit,
    _together: OwnedSemaphorePermit,
}

impl Line {
    /// A place for one file. None: too many of theirs wait already, or none came free in time.
    pub(super) async fn place(&self, who: &Visitor) -> Option<Place> {
        let own = {
            let mut all = self.people.lock();
            if all.len() > 256 {
                all.retain(|_, s| Arc::strong_count(s) > 1);
            }
            let own = all.entry((who.share.id.clone(), who.person.id.clone())).or_insert_with(|| Arc::new(Semaphore::new(PERSON)));
            // Each file of theirs holds it once, and so does the list.
            if Arc::strong_count(own) > OPEN {
                return None;
            }
            own.clone()
        };
        // Their own place first, so one person's files never fill the line everybody shares.
        let both = async { Some(Place { _own: own.acquire_owned().await.ok()?, _together: self.together.clone().acquire_owned().await.ok()? }) };
        tokio::time::timeout(WAIT, both).await.ok()?
    }
}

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
    /// Ends once this person isn't in any more: removed, left, or the share ended.
    pub(super) async fn until_out(&self, v: &Visitor) {
        let mut notes = self.notes.subscribe();
        while self.is_in(&v.share.id, &v.person.id) {
            loop {
                match notes.recv().await {
                    Ok(Note::Changed { share }) if share == v.share.id => break,
                    Ok(_) => {}
                    // Missed some: look.
                    Err(RecvError::Lagged(_)) => break,
                    Err(RecvError::Closed) => return,
                }
            }
        }
    }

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
