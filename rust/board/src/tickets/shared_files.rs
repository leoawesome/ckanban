//! Deleting a ticket deletes the pasted files it refers to, except those another ticket (on any board: the attachments
//! folder is shared) still refers to. A question form can show another ticket's photo, so deleting the ticket that
//! asked must not delete the photo the other ticket still shows.
//!
//! Kept fast on big boards: nothing is read unless the deleted ticket referred to a pasted file. Then, in order, and
//! stopping as soon as every name is known to be still in use:
//! - the other tickets' descriptions and waiting messages, from the index in memory;
//! - their `comments.jsonl` and chats, but only those changed since the oldest of the files was saved (a text that
//!   names a file was written after the file existed), found by a stat each (Claude's chats through one listing of
//!   its projects folder);
//! - the chats that need reading, and other AIs' chats (found by a lookup each), on a background thread, one at a
//!   time. With nothing to read there, the files go before the delete answers.
//!
//! A name counts as used when it appears anywhere in the text (wider than `REF_RE`, so it never keeps too little).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime};

use parking_lot::Mutex;
use serde_json::Value;

use super::files::{attachments_dir, delete_attachments, is_attachment_name};
use crate::index::store::Index;

/// Mtimes can be coarse: a text written in the same second as the file still counts as newer.
const SLACK: Duration = Duration::from_secs(2);

/// Background checks run one at a time (deleting a feature deletes its tasks one after another).
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
static PENDING: AtomicUsize = AtomicUsize::new(0);

fn mtime(p: &Path) -> Option<SystemTime> {
    std::fs::metadata(p).ok().and_then(|m| m.modified().ok())
}

fn changed_since(p: &Path, floor: SystemTime) -> bool {
    mtime(p).is_some_and(|m| m >= floor)
}

/// Drops from `left` every name `text` contains.
fn drop_found(left: &mut Vec<String>, text: &str) {
    left.retain(|n| !text.contains(n.as_str()));
}

/// Deletes `names` (the files deleted ticket `gone` on board `slug` referred to) except those another ticket still
/// refers to. `projects` is Claude's projects folder. Blocking: call it from a blocking thread.
pub fn delete_unshared(index: &Arc<Index>, slug: &str, gone: &str, names: Vec<String>, projects: &Path) {
    let root = index.root().to_path_buf();
    let dir = attachments_dir(&root);
    let mut left: Vec<String> = names.into_iter().filter(|n| is_attachment_name(n) && dir.join(n).is_file()).collect();
    let Some(oldest) = left.iter().filter_map(|n| mtime(&dir.join(n))).min() else { return };
    let floor = oldest.checked_sub(SLACK).unwrap_or(oldest);

    let mut claude: Vec<String> = Vec::new();
    let mut other_ai: Vec<(String, String)> = Vec::new();
    for b in index.board_slugs() {
        let list = index.list(&b);
        for t in list.tickets.iter() {
            if left.is_empty() {
                return;
            }
            if b == slug && t.id == gone {
                continue;
            }
            drop_found(&mut left, &t.body);
            if let Some(Value::Array(q)) = t.get("queued") {
                for m in q.iter().filter_map(|m| m.get("text").and_then(Value::as_str)) {
                    drop_found(&mut left, m);
                }
            }
            let comments = index.ticket_dir(&b, &t.id).join("comments.jsonl");
            if !left.is_empty() && changed_since(&comments, floor) {
                if let Ok(text) = std::fs::read_to_string(&comments) {
                    drop_found(&mut left, &text);
                }
            }
            if let Some(sid) = t.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                match crate::provider::conversation_provider(&t.json).unwrap_or(crate::provider::CLAUDE) {
                    crate::provider::CLAUDE => claude.push(sid.to_string()),
                    p => other_ai.push((p.to_string(), sid.to_string())),
                }
            }
        }
    }
    if left.is_empty() {
        return;
    }
    let mut reads: Vec<PathBuf> = Vec::new();
    if !claude.is_empty() {
        let files = crate::provider::claude::history::files::scan_session_files(projects);
        reads.extend(claude.iter().filter_map(|sid| files.get(sid)).filter(|f| changed_since(f, floor)).cloned());
    }
    if reads.is_empty() && other_ai.is_empty() {
        delete_attachments(&root, &left);
        return;
    }
    PENDING.fetch_add(1, Ordering::SeqCst);
    std::thread::spawn(move || {
        {
            let _one = ONE_AT_A_TIME.lock();
            let others = other_ai.iter().filter_map(|(p, sid)| crate::provider::transcript(p, sid)).filter(|f| changed_since(f, floor));
            for f in reads.into_iter().chain(others) {
                if let Ok(text) = std::fs::read_to_string(&f) {
                    drop_found(&mut left, &text);
                }
                if left.is_empty() {
                    break;
                }
            }
            delete_attachments(&root, &left);
        }
        PENDING.fetch_sub(1, Ordering::SeqCst);
    });
}

/// Waits (at most `max`) for the background checks to finish. True when none is left.
pub fn settle(max: Duration) -> bool {
    let end = std::time::Instant::now() + max;
    while PENDING.load(Ordering::SeqCst) > 0 {
        if std::time::Instant::now() > end {
            return false;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    true
}
