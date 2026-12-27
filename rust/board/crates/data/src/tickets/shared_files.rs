//! Deleting a ticket deletes the pasted files it refers to, except those another ticket, a chat, a schedule, a job, an
//! automation or a huddle (on any board: the attachments folder is shared) still refers to. A question form can show another ticket's photo, so deleting the ticket
//! that asked must not delete the photo the other ticket still shows; and a photo sent in a chat is in the ticket made
//! from that message by the same name.
//!
//! Kept fast on big boards: nothing is read unless the deleted ticket referred to a pasted file. Then the other
//! tickets' descriptions and waiting messages are checked in memory (the index), on the delete's own thread. What is
//! left goes to a background thread, one check at a time, stopping as soon as every name is known to be in use: each
//! other ticket's `comments.jsonl` and `guest-turns.jsonl` (a visiting teammate's answers), then its chats (the current
//! one and every `earlierSessions` one, each with its AI; Claude's found through one listing of its projects folder).
//!
//! Between the tickets' comments and the conversations come the chats of every board (`profiles/<board>/chats`, also of
//! boards the Chat page was on before):
//! - a home chat: `home<id>.json` (the open question, the messages in line), then every file in `home<id>.turns`. Not its
//!   run log: that is large, and all the page shows is in these files.
//! - a floating chat: `<id>.json` and its conversations, as a ticket's; its run log where the chat shows one from there.
//!
//! After the conversations: every board's schedules, jobs, automations and huddles (`BOARD_FILES`). Last, and only while
//! a name is still open, the run logs (`activity.jsonl`, plain or compressed) the tickets' chats show from: of a ticket
//! with a lost session, without any session's id, or whose transcript is gone (Claude deletes its own after 30 days).
//!
//! A year of a busy chat is about 4,400 small turn files, read for each deleted ticket that has a photo of its own: a
//! feature with many tasks, each with its own photo, reads them once per task. That is fine here in the background; it is
//! no pattern for a request.
//!
//! What is there but can't be read, or a chat's file that is damaged, counts as naming every file: a photo too many costs
//! little, a lost one can't be brought back. Only run logs are skipped by file time, with `SPARE` between, so copied data
//! or a changed clock doesn't make a still-shown file look unused. Just before deleting, all but the tickets' own
//! conversations and the run logs is looked at again (what is new or changed since the first look: a message can come in,
//! or move from the line into a turn), the descriptions and waiting messages last. The delete waits for the check at most
//! `WAIT` (a small board answers with the files gone).
//!
//! A name counts as used when it appears anywhere in the text (wider than `REF_RE`, so it never keeps too little).

use std::collections::{BTreeSet, HashMap};
use std::io::{self, ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime};

use parking_lot::Mutex;
use serde_json::{Map, Value};

use super::files::{attachments_dir, delete_attachments, is_attachment_name};
use crate::index::store::Index;
use crate::provider::{CLAUDE, CODEX, GEMINI, GROK};
use crate::runs::run_log;

const OTHER_AIS: [&str; 3] = [CODEX, GEMINI, GROK];

/// How long a delete waits for the background check before it answers (the check goes on after).
const WAIT: Duration = Duration::from_millis(250);

/// The files of a board (in `profiles/<board>/`) whose text can show a photo: the folder and the names' endings. Not a
/// schedule's `*.history.jsonl`: what it did is no reason to keep a file.
const BOARD_FILES: [(&str, &[&str]); 4] = [("schedules", &[".json"]), ("jobs", &[".json"]), ("loops", &[".json"]), ("huddles", &[".json", ".messages.jsonl"])];

/// The most run log text read for one delete. A big board holds thousands of logs, many GB: a photo whose search needs
/// more than this stays, so on such a board an old photo of a deleted ticket is kept even when nobody shows it.
const LOGS_MAX: u64 = 200 << 20;

/// A run log last changed this long before the photo's file was made can't name it and isn't read. The spare day is for
/// data copied without its times (each file gets the moment it was copied) and a changed clock.
const SPARE: Duration = Duration::from_secs(86_400);

/// Background checks run one at a time (deleting a feature deletes its tasks one after another).
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
static PENDING: AtomicUsize = AtomicUsize::new(0);

/// Drops from `left` every name `text` contains.
fn drop_found(left: &mut Vec<String>, text: &str) {
    left.retain(|n| !text.contains(n.as_str()));
}

/// Drops the names another ticket's description, waiting messages or messages to visiting teammates name (the index, in
/// memory).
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
            if let Some(turns) = t.get("guestTurns") {
                drop_found(left, &turns.to_string());
            }
        }
    }
}

/// "Not there" is fine; every other error may hide a name.
fn there<T>(r: io::Result<T>) -> io::Result<Option<T>> {
    match r {
        Ok(x) => Ok(Some(x)),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(e),
    }
}

/// One look for the names in files.
struct Look {
    /// The names not found yet. Empty: nothing is left to look for, or something can't be read, so all of them stay.
    left: Vec<String>,
    /// The files read, as they were just before.
    read: HashMap<PathBuf, (Option<SystemTime>, u64)>,
}

impl Look {
    fn done(&self) -> bool {
        self.left.is_empty()
    }

    fn keep_all(&mut self) {
        self.left.clear();
    }

    fn list(&mut self, dir: &Path) -> Vec<String> {
        let names = |d: std::fs::ReadDir| d.map(|e| e.map(|e| e.file_name().to_string_lossy().into_owned())).collect::<io::Result<Vec<_>>>();
        match there(std::fs::read_dir(dir)).and_then(|d| d.map(names).transpose()) {
            Ok(names) => names.unwrap_or_default(),
            Err(_) => {
                self.keep_all();
                Vec::new()
            }
        }
    }

    /// Reads `f` and drops the names in it. A file the board or an AI is still writing may end inside a letter.
    fn file(&mut self, f: &Path) -> Option<Vec<u8>> {
        if self.done() {
            return None;
        }
        let before = std::fs::metadata(f).ok().map(|m| (m.modified().ok(), m.len()));
        match there(std::fs::read(f)) {
            Ok(Some(bytes)) => {
                drop_found(&mut self.left, &String::from_utf8_lossy(&bytes));
                if let Some(key) = before {
                    self.read.insert(f.to_path_buf(), key);
                }
                Some(bytes)
            }
            Ok(None) => None,
            Err(_) => {
                self.keep_all();
                None
            }
        }
    }

    /// `file`, unless this look read it already and it is still the same.
    fn unread(&mut self, f: &Path) {
        let same = self.read.get(f).is_some_and(|k| std::fs::metadata(f).is_ok_and(|m| *k == (m.modified().ok(), m.len())));
        if !same {
            self.file(f);
        }
    }
}

/// A conversation whose transcript may name a pasted file.
struct Talk {
    /// Its AI when known: an `earlierSessions` entry without `provider` (a fresh chat, a lost one, a Branch copy) may be
    /// any AI's, as the chat view finds it by id across all of them.
    ai: Option<String>,
    id: String,
    /// The run log the chat shows it from when it has no transcript.
    log: Log,
}

#[derive(Clone)]
enum Log {
    /// A floating chat's: read at once.
    Chat(PathBuf),
    /// A ticket's: read last (`look_in_logs`).
    Ticket(PathBuf),
}

/// The conversations of a ticket or a floating chat, the current one being `ai`'s, and whether one was lost.
fn talks(record: &Map<String, Value>, ai: &str, log: &Log) -> (Vec<Talk>, bool) {
    let id = |v: &Map<String, Value>| v.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    let talk = |ai: Option<&str>, id: String| Talk { ai: ai.map(str::to_string), id, log: log.clone() };
    let mut out = Vec::new();
    let mut lost = false;
    for e in record.get("earlierSessions").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object) {
        let ai = e.get("provider").and_then(Value::as_str).filter(|p| crate::provider::known_provider(p));
        out.extend(id(e).map(|id| talk(ai, id)));
        lost |= e.get("lost").and_then(Value::as_bool) == Some(true);
    }
    out.extend(id(record).map(|id| talk(Some(ai), id)));
    (out, lost)
}

/// The other tickets' comments and visitors' answers. Returns their conversations, and the run logs to read whatever
/// transcripts there are: of a ticket with a lost session, or with no session's id (its chat is all its log holds). A
/// second call with the same `look` reads only what is new or changed.
fn look_in_tickets(look: &mut Look, index: &Index, slug: &str, gone: &str) -> (Vec<Talk>, BTreeSet<PathBuf>) {
    let mut out = Vec::new();
    let mut logs = BTreeSet::new();
    for b in index.board_slugs() {
        for t in index.list(&b).tickets.iter() {
            if look.done() {
                return (out, logs);
            }
            if b == slug && t.id == gone {
                continue;
            }
            let dir = index.ticket_dir(&b, &t.id);
            let (talks, lost) = talks(&t.json, crate::provider::conversation_provider(&t.json).unwrap_or(CLAUDE), &Log::Ticket(dir.join("activity.jsonl")));
            if lost || talks.is_empty() {
                logs.insert(dir.join("activity.jsonl"));
            }
            out.extend(talks);
            look.unread(&dir.join("comments.jsonl"));
            look.unread(&dir.join("guest-turns.jsonl"));
        }
    }
    (out, logs)
}

/// Every board's schedules, jobs, automations and huddles, as text. A second call with the same `look` reads only what is
/// new or changed.
fn look_in_boards(look: &mut Look, root: &Path) {
    let profiles = root.join("profiles");
    for board in look.list(&profiles) {
        for (folder, ends) in BOARD_FILES {
            let dir = profiles.join(&board).join(folder);
            for name in look.list(&dir).iter().filter(|n| ends.iter().any(|e| n.ends_with(e))) {
                look.unread(&dir.join(name));
                if look.done() {
                    return;
                }
            }
        }
    }
}

/// The chats of every board, from the files on disk: no lock of theirs is taken. Returns the floating chats'
/// conversations. A chat's own file is read before its turns, since a message is written into a turn before it leaves that
/// file. A second call with the same `look` reads only the chats' own files and what is new or changed.
fn look_in_chats(look: &mut Look, root: &Path) -> Vec<Talk> {
    let mut out = Vec::new();
    let profiles = root.join("profiles");
    for board in look.list(&profiles) {
        let dir = profiles.join(board).join("chats");
        let names = look.list(&dir);
        // A chat's id has no dot: `<id>.context.json` and the like are not chats.
        for (name, id) in names.iter().filter_map(|n| Some((n, n.strip_suffix(".json").filter(|id| !id.contains('.'))?))) {
            let Some(bytes) = look.file(&dir.join(name)) else { continue };
            let Ok(chat) = serde_json::from_slice::<Map<String, Value>>(&bytes) else {
                look.keep_all();
                return out;
            };
            if chat.contains_key("botId") {
                continue;
            }
            let ai = chat.get("provider").and_then(Value::as_str).filter(|p| crate::provider::known_provider(p)).unwrap_or(CLAUDE);
            let log = dir.join(format!("{id}.activity.jsonl"));
            let (talks, lost) = talks(&chat, ai, &Log::Chat(log.clone()));
            out.extend(talks);
            if lost {
                look.unread(&log);
            }
        }
        for turns in names.iter().filter(|n| n.ends_with(".turns")).map(|n| dir.join(n)) {
            for f in look.list(&turns).iter().filter(|f| f.ends_with(".json")) {
                look.unread(&turns.join(f));
                if look.done() {
                    return out;
                }
            }
        }
    }
    out
}

/// The transcripts of `talks`, Claude's found through one listing of its projects folder. Returns the run logs of the
/// tickets with a transcript that isn't there.
fn look_in_transcripts(look: &mut Look, talks: &[Talk], projects: &Path) -> BTreeSet<PathBuf> {
    let mut logs = BTreeSet::new();
    if look.done() || talks.is_empty() {
        return logs;
    }
    let claude = crate::provider::claude::history::files::scan_session_files(projects);
    let mut listed = false;
    for t in talks {
        if look.done() {
            return logs;
        }
        let file = match t.ai.as_deref() {
            Some(CLAUDE) => claude.get(&t.id).cloned(),
            Some(ai) => crate::provider::transcript(ai, &t.id),
            // Unknown AI: Claude's first, then each other AI's.
            None => claude.get(&t.id).cloned().or_else(|| OTHER_AIS.iter().find_map(|ai| crate::provider::transcript(ai, &t.id))),
        };
        if let Some(f) = file {
            look.unread(&f);
            continue;
        }
        match &t.log {
            Log::Chat(log) => look.unread(log),
            Log::Ticket(log) => {
                logs.insert(log.clone());
            }
        }
        // Not found: gone, or in a folder of Claude's that can't be listed (the scan passes over those).
        if !listed && t.ai.as_deref().is_none_or(|ai| ai == CLAUDE) {
            listed = true;
            for d in look.list(projects) {
                if there(std::fs::read_dir(projects.join(d))).is_err() {
                    look.keep_all();
                }
            }
        }
    }
    logs
}

/// When the photo at `f` was made: the earlier of its two times (a copy or a restore can set either one anew). One without
/// them counts as older than every log.
fn made(f: &Path) -> SystemTime {
    let times = std::fs::metadata(f).map(|m| [m.created(), m.modified()]);
    times.ok().and_then(|t| t.into_iter().flatten().min()).unwrap_or(SystemTime::UNIX_EPOCH)
}

/// Reads one run log in pieces and drops the names in it. Returns how much text that was; an error past `max`.
fn look_in_log(left: &mut Vec<String>, log: &Path, max: u64) -> io::Result<u64> {
    // A name can lie across two pieces: the end of each is looked at again with the next.
    let over = left.iter().map(String::len).max().unwrap_or(1) - 1;
    let mut from = run_log::read_once(log)?;
    let mut buf = vec![0u8; 1 << 20];
    let (mut kept, mut total) = (0, 0);
    while !left.is_empty() {
        let n = match from.read(&mut buf[kept..]) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        total += n as u64;
        if total > max {
            return Err(io::Error::other("more run log text than one delete reads"));
        }
        let end = kept + n;
        drop_found(left, &String::from_utf8_lossy(&buf[..end]));
        let next = over.min(end);
        buf.copy_within(end - next..end, 0);
        kept = next;
    }
    Ok(total)
}

/// The run logs, newest first, at most `max` of text in all. A photo is looked for only in the logs that changed after it
/// was made; one whose logs can't all be read (too much, damaged, closed to the board) stays.
fn look_in_logs(look: &mut Look, attachments: &Path, logs: &BTreeSet<PathBuf>, max: u64) {
    if look.done() {
        return;
    }
    let mut stored = Vec::new();
    for log in logs {
        match run_log::stored(log) {
            Ok(Some((changed, bytes))) => stored.push((changed, bytes, log)),
            Ok(None) => {}
            Err(_) => return look.keep_all(),
        }
    }
    stored.sort_by_key(|l| std::cmp::Reverse(l.0));
    let since: HashMap<String, SystemTime> = look.left.iter().map(|n| (n.clone(), made(&attachments.join(n)).checked_sub(SPARE).unwrap_or(SystemTime::UNIX_EPOCH))).collect();
    // A log's text is hardly ever smaller than what is stored: what is too much already isn't started.
    look.left.retain(|n| stored.iter().filter(|l| l.0 >= since[n]).map(|l| l.1).sum::<u64>() <= max);
    let mut unnamed = Vec::new();
    let mut room = max;
    for (changed, _, log) in stored {
        // Made after this log and all that follow: looked for everywhere.
        unnamed.extend(look.left.extract_if(.., |n| since[n] > changed));
        if look.done() {
            break;
        }
        match look_in_log(&mut look.left, log, room) {
            Ok(read) => room -= read,
            Err(_) => look.keep_all(),
        }
    }
    look.left.extend(unnamed);
}

/// The background half: drops the names that anything else's files name, then deletes the rest.
fn check_files(index: &Index, slug: &str, gone: &str, left: Vec<String>, projects: &Path) {
    let _one = ONE_AT_A_TIME.lock();
    let mut look = Look { left, read: HashMap::new() };
    let (mut talks, mut logs) = look_in_tickets(&mut look, index, slug, gone);
    talks.extend(look_in_chats(&mut look, index.root()));
    logs.extend(look_in_transcripts(&mut look, &talks, projects));
    look_in_boards(&mut look, index.root());
    look_in_logs(&mut look, &attachments_dir(index.root()), &logs, LOGS_MAX);
    // What changed while this ran.
    if !look.done() {
        look_in_tickets(&mut look, index, slug, gone);
        look_in_boards(&mut look, index.root());
        let talks = look_in_chats(&mut look, index.root());
        look_in_transcripts(&mut look, &talks, projects);
    }
    // A link added to a description, a waiting message or one to a visitor while this ran.
    drop_in_memory(index, slug, gone, &mut look.left);
    delete_attachments(index.root(), &look.left);
}

/// Deletes `names` (the files deleted ticket `gone` on board `slug` referred to) except those something
/// else still refers to (see the top). `projects` is Claude's projects folder. Blocking: call it from a blocking thread.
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

#[cfg(test)]
mod tests {
    use super::*;

    /// One look through made-up logs for `n` (its file made now) with a limit of `max`: does the photo stay?
    fn stays(logs: &[(&str, Vec<u8>, u64)], n: &str, max: u64) -> bool {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(n), "x").unwrap();
        let paths = logs.iter().map(|(name, text, days)| {
            let f = d.path().join(name);
            std::fs::write(&f, text).unwrap();
            std::fs::File::options().write(true).open(&f).unwrap().set_modified(SystemTime::now() - SPARE * (*days as u32)).unwrap();
            f
        });
        let logs = paths.collect();
        let mut look = Look { left: vec![n.to_string()], read: HashMap::new() };
        look_in_logs(&mut look, d.path(), &logs, max);
        look.done()
    }

    #[test]
    fn run_logs_are_read_in_pieces_up_to_the_limit() {
        let n = format!("{}.png", "a".repeat(32));
        // The name anywhere, also across two pieces (1 MB each).
        for at in [0, (1 << 20) - 36, (1 << 20) - 17, 1 << 20, 3 << 20] {
            let mut text = vec![b'-'; 4 << 20];
            text[at..at + n.len()].copy_from_slice(n.as_bytes());
            assert!(stays(&[("one", text, 0)], &n, 4 << 20), "at {at}");
        }
        let empty = || vec![b'-'; 1000];
        assert!(!stays(&[("one", empty(), 0), ("two", empty(), 0)], &n, 2000), "nobody names it");
        assert!(stays(&[("one", empty(), 0), ("two", empty(), 0)], &n, 1999), "more left than the limit");
        assert!(!stays(&[("one", empty(), 0), ("old", empty(), 2)], &n, 1000), "the old one doesn't count");
        assert!(!stays(&[("old", n.clone().into_bytes(), 2)], &n, 1000), "nor is it read");
        assert!(stays(&[("today", n.clone().into_bytes(), 0)], &n, 1000));
    }

    #[test]
    fn the_limit_counts_a_compressed_log_as_text() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("activity.jsonl");
        std::fs::write(&f, vec![b'-'; 1 << 20]).unwrap();
        assert!(std::process::Command::new("gzip").arg(&f).status().unwrap().success());
        let mut left = vec!["a".repeat(36)];
        assert_eq!(look_in_log(&mut left, &f, 1 << 20).unwrap(), 1 << 20);
        assert!(look_in_log(&mut left, &f, (1 << 20) - 1).is_err());
        assert_eq!(left.len(), 1);
    }
}
