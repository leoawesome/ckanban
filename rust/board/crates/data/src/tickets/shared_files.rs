//! Deleting a ticket deletes the pasted files it refers to, except those another ticket (on any board: the attachments
//! folder is shared) still refers to. A question form can show another ticket's photo, so deleting the ticket that
//! asked must not delete the photo the other ticket still shows.
//!
//! Kept fast on big boards: nothing is read unless the deleted ticket referred to a pasted file. Then the other
//! tickets' descriptions and waiting messages are checked in memory (the index), on the delete's own thread. What is
//! left goes to a background thread, one check at a time, stopping as soon as every name is known to be in use: each
//! other ticket's `comments.jsonl`, its chats (the current one and every `earlierSessions` one, each with its AI; Claude's
//! found through one listing of its projects folder) and, for a ticket with a lost session, its `activity.jsonl` (where
//! the chat shows that session from). Nothing is skipped by file time: copied data or a changed clock can't make a
//! still-shown file look unused. Just before deleting, the descriptions and waiting messages are checked again, for a
//! link added meanwhile. The delete waits for the check at most `WAIT` (a small board answers with the files gone).
//!
//! A name counts as used when it appears anywhere in the text (wider than `REF_RE`, so it never keeps too little).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::Value;

use super::files::{attachments_dir, delete_attachments, is_attachment_name};
use crate::index::store::Index;
use crate::provider::{CLAUDE, CODEX, GEMINI, GROK};

const OTHER_AIS: [&str; 3] = [CODEX, GEMINI, GROK];

/// How long a delete waits for the background check before it answers (the check goes on after).
const WAIT: Duration = Duration::from_millis(250);

/// Background checks run one at a time (deleting a feature deletes its tasks one after another).
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
static PENDING: AtomicUsize = AtomicUsize::new(0);

/// Drops from `left` every name `text` contains.
fn drop_found(left: &mut Vec<String>, text: &str) {
    left.retain(|n| !text.contains(n.as_str()));
}

/// Drops the names another ticket's description or waiting messages name (the index, in memory).
fn drop_in_memory(index: &Index, slug: &str, gone: &str, left: &mut Vec<String>) {
    for b in index.board_slugs() {
        for t in index.list(&b).tickets.iter() {
            if left.is_empty() {
                return;
            }
            if b == slug && t.id == gone {
                continue;
            }
            drop_found(left, &t.body);
            if let Some(Value::Array(q)) = t.get("queued") {
                for m in q.iter().filter_map(|m| m.get("text").and_then(Value::as_str)) {
                    drop_found(left, m);
                }
            }
        }
    }
}

/// Another ticket's files that may name a pasted file: comments, run log (only with a lost session) and chats.
struct Other {
    comments: PathBuf,
    log: Option<PathBuf>,
    /// (its AI when known, session id): an `earlierSessions` entry without `provider` (a fresh chat, a lost one, a
    /// Branch copy) may be any AI's, as the chat view finds it by id across all of them.
    chats: Vec<(Option<String>, String)>,
}

fn others(index: &Index, slug: &str, gone: &str) -> Vec<Other> {
    let mut out = Vec::new();
    for b in index.board_slugs() {
        for t in index.list(&b).tickets.iter() {
            if b == slug && t.id == gone {
                continue;
            }
            let dir = index.ticket_dir(&b, &t.id);
            let mut chats: Vec<(Option<String>, String)> = Vec::new();
            let mut lost = false;
            if let Some(Value::Array(earlier)) = t.get("earlierSessions") {
                for e in earlier {
                    if let Some(sid) = e.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        let ai = e.get("provider").and_then(Value::as_str).filter(|p| crate::provider::known_provider(p));
                        chats.push((ai.map(str::to_string), sid.to_string()));
                    }
                    lost |= e.get("lost").and_then(Value::as_bool) == Some(true);
                }
            }
            if let Some(sid) = t.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                let ai = crate::provider::conversation_provider(&t.json).unwrap_or(CLAUDE);
                chats.push((Some(ai.to_string()), sid.to_string()));
            }
            out.push(Other { comments: dir.join("comments.jsonl"), log: lost.then(|| dir.join("activity.jsonl")), chats });
        }
    }
    out
}

/// The background half: drops the names the other tickets' files name, then deletes the rest.
fn check_files(index: &Index, slug: &str, gone: &str, mut left: Vec<String>, projects: &Path) {
    let _one = ONE_AT_A_TIME.lock();
    let read = |left: &mut Vec<String>, f: &Path| {
        if !left.is_empty()
            && let Ok(text) = std::fs::read_to_string(f)
        {
            drop_found(left, &text);
        }
    };
    let others = others(index, slug, gone);
    for o in &others {
        read(&mut left, &o.comments);
        if let Some(log) = &o.log {
            read(&mut left, log);
        }
    }
    if !left.is_empty() && others.iter().any(|o| !o.chats.is_empty()) {
        let claude = crate::provider::claude::history::files::scan_session_files(projects);
        for (ai, sid) in others.iter().flat_map(|o| o.chats.iter()) {
            if left.is_empty() {
                break;
            }
            let file = match ai.as_deref() {
                Some(CLAUDE) => claude.get(sid).cloned(),
                Some(ai) => crate::provider::transcript(ai, sid),
                // Unknown AI: Claude's first, then each other AI's.
                None => claude.get(sid).cloned().or_else(|| OTHER_AIS.iter().find_map(|ai| crate::provider::transcript(ai, sid))),
            };
            if let Some(f) = file {
                read(&mut left, &f);
            }
        }
    }
    // A link added to a description or a waiting message while this ran.
    drop_in_memory(index, slug, gone, &mut left);
    delete_attachments(index.root(), &left);
}

/// Deletes `names` (the files deleted ticket `gone` on board `slug` referred to) except those another ticket still
/// refers to. `projects` is Claude's projects folder. Blocking: call it from a blocking thread.
pub fn delete_unshared(index: &Arc<Index>, slug: &str, gone: &str, names: Vec<String>, projects: &Path) {
    let dir = attachments_dir(index.root());
    let mut left: Vec<String> = names.into_iter().filter(|n| is_attachment_name(n) && dir.join(n).is_file()).collect();
    drop_in_memory(index, slug, gone, &mut left);
    if left.is_empty() {
        return;
    }
    let (index, slug, gone, projects) = (index.clone(), slug.to_string(), gone.to_string(), projects.to_path_buf());
    let (done_tx, done) = std::sync::mpsc::channel::<()>();
    PENDING.fetch_add(1, Ordering::SeqCst);
    std::thread::spawn(move || {
        check_files(&index, &slug, &gone, left, &projects);
        PENDING.fetch_sub(1, Ordering::SeqCst);
        let _ = done_tx.send(());
    });
    let _ = done.recv_timeout(WAIT);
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
