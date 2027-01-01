//! What the user's own page sends goes in once, however often the page repeats it: a message, or a new ticket. The page
//! gives each an id (`requestId`) and keeps it for another try after an answer that never came. The ids that went in are
//! kept beside the chat (a ticket's `sent-ids.json`, a quick chat's `<id>.sent-ids.json`) or, for new tickets, in the
//! board's folder (`new-ticket-ids.json`), on disk because a board restart is a likely reason for a lost answer. Ids and
//! times only, never the words.
//!
//! An id is written only once its message or ticket was accepted: the other order could lose it.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use ckanban_core::{datafile, time};
use parking_lot::{Condvar, Mutex};
use serde_json::{Value, json};

/// A ticket's file.
pub const FILE: &str = "sent-ids.json";
/// A board's file for its new tickets.
pub const NEW_TICKETS: &str = "new-ticket-ids.json";
/// The page drops an unsent message or ticket after this long too (`MAX_AGE` in web/src/lib/drafts.ts).
const KEEP_MS: f64 = 7.0 * 24.0 * 3_600_000.0;
/// The file stays under about 25 KB, so a request reads and writes it whole.
const KEEP: usize = 200;
/// The page gives up after 30 s: a repeat has no use for a longer wait.
const WAIT: Duration = Duration::from_secs(30);

/// The answer to a repeat whose first try takes too long (503: the page keeps the message and its id).
pub const BUSY: &str = "This message is still being sent. Try again in a moment.";

type Key = (PathBuf, String);
/// Ids going in right now.
static GOING: LazyLock<(Mutex<HashSet<Key>>, Condvar)> = LazyLock::new(Default::default);
/// One write at a time: two messages to one chat (or tickets on one board) each keep their id.
static WRITE: Mutex<()> = Mutex::new(());

pub enum Sent {
    /// It went in before.
    Before(Before),
    /// It is new (or carries no id): send it, then call `accepted`.
    New(Claim),
    /// The same one is still going in.
    Busy,
}

/// What was kept of the first time: when it went in, and the visit it started (a message to a guest) or its ticket.
pub struct Before(Value);

impl Before {
    /// Marks the answer to a repeat, so the page can look whether the message is still there.
    pub fn mark(self, view: &mut Value) {
        if let Value::Object(m) = view {
            m.insert("sentBefore".into(), self.0["at"].as_str().unwrap_or_default().into());
            if let Some(turn) = self.0["guestTurn"].as_str() {
                m.insert("guestTurn".into(), turn.into());
            }
        }
    }

    /// The ticket a new ticket's id made.
    pub fn ticket(&self) -> &str {
        self.made("ticket")
    }

    /// The id of what it made, by the name it was `accepted` with.
    pub fn made(&self, what: &str) -> &str {
        self.0[what].as_str().unwrap_or_default()
    }
}

/// Holds an id while what it names goes in. Dropped without `accepted` (a refusal), the id stays free.
pub struct Claim(Option<Key>);

/// Blocks while the same one is going in: call it on a blocking thread.
pub fn claim(file: PathBuf, id: Option<&str>) -> Sent {
    claim_for(file, id, WAIT)
}

fn claim_for(file: PathBuf, id: Option<&str>, wait: Duration) -> Sent {
    let Some(id) = id.filter(|id| is_id(id)) else { return Sent::New(Claim(None)) };
    let key = (file, id.to_ascii_lowercase());
    let end = Instant::now() + wait;
    let (going, done) = &*GOING;
    let mut set = going.lock();
    while !set.insert(key.clone()) {
        if done.wait_until(&mut set, end).timed_out() {
            return Sent::Busy;
        }
    }
    drop(set);
    let claim = Claim(Some(key));
    match claim.before() {
        Some(e) => Sent::Before(Before(e)),
        None => Sent::New(claim),
    }
}

impl Claim {
    fn before(&self) -> Option<Value> {
        let (file, id) = self.0.as_ref()?;
        read(file).into_iter().find(|e| e["id"] == **id)
    }

    /// It went in. `more`: what a repeat needs back (`guestTurn`, `ticket` or `loop`, with its id). A failed write is only
    /// logged: a message can't be taken back.
    pub fn accepted(self, more: Option<(&str, &str)>) {
        let Some((file, id)) = &self.0 else { return };
        let _one = WRITE.lock();
        let mut list = read(file);
        let mut entry = json!({ "id": id, "at": time::iso(time::now_ms()) });
        if let Some((key, value)) = more {
            entry[key] = value.into();
        }
        list.push(entry);
        list.drain(..list.len().saturating_sub(KEEP));
        if let Err(e) = datafile::write_json(file, &Value::Array(list), datafile::formats::CONTEXT) {
            eprintln!("board: couldn't keep the id of what was sent in {}: {e}", file.display());
        }
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        if let Some(key) = self.0.take() {
            GOING.0.lock().remove(&key);
            GOING.1.notify_all();
        }
    }
}

/// The ids kept, oldest first. A missing or damaged file holds none: everything still goes in, and the next one writes it anew.
fn read(file: &Path) -> Vec<Value> {
    let Ok(Some(Value::Array(mut list))) = datafile::read_json(file) else { return vec![] };
    let oldest = time::now_ms() - KEEP_MS;
    list.retain(|e| e["id"].is_string() && e["at"].as_str().and_then(time::parse_date).is_some_and(|at| at >= oldest));
    list
}

/// A UUID.
pub fn is_id(id: &str) -> bool {
    id.len() == 36 && id.bytes().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0b6cf5a4-9f3e-4c43-8d0c-5a8f2f0a1b2c";

    fn new(file: &Path, id: &str) -> Claim {
        match claim(file.into(), Some(id)) {
            Sent::New(c) => c,
            _ => panic!("{id} is known"),
        }
    }

    #[test]
    fn keeps_a_week_and_at_most_200() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(FILE);
        let days = |n: f64| time::iso(time::now_ms() - n * 24.0 * 3_600_000.0);
        let old = ID.replace("0b6c", "aaaa");
        std::fs::write(&file, json!([{ "id": old, "at": days(7.1) }, { "id": ID, "at": days(6.9) }, "junk"]).to_string()).unwrap();
        assert!(matches!(claim(file.clone(), Some(&ID.to_uppercase())), Sent::Before(_)));
        new(&file, &old).accepted(None);
        for i in 0..KEEP {
            new(&file, &format!("{i:08x}{}", &ID[8..])).accepted(Some(("guestTurn", "g_1")));
        }
        let list = read(&file);
        assert_eq!((list.len(), list[0]["id"].as_str()), (KEEP, Some(&*format!("{:08x}{}", 0, &ID[8..]))));
        assert!(std::fs::metadata(&file).unwrap().len() < 25_000);
    }

    #[test]
    fn a_refusal_frees_the_id_for_the_one_that_waits() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(FILE);
        let first = new(&file, ID);
        assert!(matches!(claim_for(file.clone(), Some(ID), Duration::from_millis(10)), Sent::Busy));
        let waits = std::thread::spawn({ let file = file.clone(); move || new(&file, ID).accepted(None) });
        std::thread::sleep(Duration::from_millis(30));
        assert!(!waits.is_finished());
        drop(first);
        waits.join().unwrap();
        assert!(matches!(claim(file.clone(), Some(ID)), Sent::Before(_)));
        // Without a proper id nothing is remembered.
        assert!(matches!(claim(file, Some("../x")), Sent::New(Claim(None))));
    }
}
