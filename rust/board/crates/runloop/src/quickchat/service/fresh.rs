//! `/clear` on the Chat page: the chat starts afresh. The teammate's next reply is a new session that gets no message from
//! before (`page_seed`), and the page puts the older ones behind a line. Nothing is deleted.
//!
//! - `homeFresh` in the chat's file is the list of fresh starts, oldest first: `{id, ms, back?}`. A message, or a reply,
//!   belongs to before one when it was sent, or finished, up to its `ms`. The line and the end of the session are one
//!   write. About 60 bytes each, and one for every `/clear`, so the list stays small for years; it is read whole.
//! - A fresh start goes in `homeQueue` like a message (`fresh: true`), so it waits for the reply that works and for what
//!   was sent before it, also over a restart and a usage limit.
//! - `back`, in the newest ones until the user's next message: the session as it was, for Undo. What the board made the
//!   teammate say in between isn't in that session, so `homeMissed` (the rows it knows) has it told.
use super::*;

const STARTS: &str = "homeFresh";
const MISSED: &str = "homeMissed";
/// What a fresh start ends and Undo brings back.
const SESSION: [&str; 9] = ["homeStamp", "sessionId", "started", "provider", "homeSize", "carryChat", "earlierSessions", "error", MISSED];
pub const TOO_LATE: &str = "A message was sent since, so this can't be undone. The older messages are still there above the line.";
const NOT_YET: &str = "The fresh start still waits its turn. Undo it once its line is there.";
/// The words that mean it when they are the whole message.
pub const COMMAND: &str = "/clear";

pub(super) fn starts(c: &Map<String, Value>) -> &[Value] {
    c.get(STARTS).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// Up to when (ms) the chat's messages are from before its newest fresh start; 0 without one.
pub(super) fn since(c: &Map<String, Value>) -> f64 {
    starts(c).last().and_then(|s| s["ms"].as_f64()).unwrap_or(0.0)
}

/// Whether a row's question and its reply came after the newest fresh start.
pub(super) fn after(row: &Value, since: f64) -> (bool, bool) {
    let done = ckanban_core::time::value_ms(row.get("at")).unwrap_or(0.0);
    let asked = row["sourceMs"].as_f64().filter(|m| *m > 0.0).unwrap_or(done);
    (asked > since, done > since)
}

/// The user wrote: from now on nothing is undone.
pub(super) fn wrote(c: &mut Map<String, Value>) {
    for s in c.get_mut(STARTS).and_then(Value::as_array_mut).into_iter().flatten().rev() {
        if s.as_object_mut().and_then(|s| s.shift_remove("back")).is_none() {
            break;
        }
    }
}

/// A fresh start, or its Undo, among what waits its turn.
pub fn is_start(item: &Value) -> bool {
    item["fresh"] == true || is_undo(item)
}

pub(super) fn is_undo(item: &Value) -> bool {
    item["undo"].is_string()
}

/// The rows the session doesn't know (`homeMissed`), as the first of them less one.
pub(super) fn missed(c: &Map<String, Value>) -> Option<u64> {
    c.get(MISSED).and_then(Value::as_u64)
}

fn begin(c: &mut Map<String, Value>, id: &Value) {
    let mut back = Map::new();
    for k in SESSION {
        if let Some(v) = c.get(k) {
            back.insert(k.into(), v.clone());
        }
    }
    back.insert("rows".into(), json!(home::rows(c)));
    back.insert("question".into(), c.get("homePending").map_or(Value::Null, |p| p["token"].clone()));
    // Whole milliseconds, as a question's `sourceMs`, and after every earlier one.
    let ms = (now_ms() as u64).max(since(c) as u64 + 1);
    // What a lost session carries as text goes back over the lost ones before it (`carry::chain`): not past this one.
    if let Some(Value::Array(l)) = c.get_mut("earlierSessions")
        && l.last().is_some_and(|e| e["lost"] == true)
    {
        l.push(json!({ "sessionId": back.get("sessionId"), "endedAt": now() }));
    }
    for k in ["homeStamp", "homeSize", MISSED] {
        c.shift_remove(k);
    }
    c.insert("error".into(), Value::Null);
    let mut l = starts(c).to_vec();
    l.push(json!({ "id": id, "ms": ms, "back": back }));
    c.insert(STARTS.into(), Value::Array(l));
}

/// False: there is nothing to undo any more.
fn undo(c: &mut Map<String, Value>, id: &str) -> bool {
    let mut l = starts(c).to_vec();
    let Some(back) = l.last().filter(|s| s["id"] == id).and_then(|s| s["back"].as_object()).cloned() else { return false };
    l.pop();
    if l.is_empty() {
        c.shift_remove(STARTS);
    } else {
        c.insert(STARTS.into(), Value::Array(l));
    }
    for k in SESSION {
        match back.get(k) {
            Some(v) => c.insert(k.into(), v.clone()),
            None => c.shift_remove(k),
        };
    }
    let rows = back["rows"].as_u64().unwrap_or(0);
    if home::rows(c) > rows && missed(c).is_none() {
        c.insert(MISSED.into(), json!(rows));
    }
    // A cut-off question got its own row meanwhile: a session that read it would answer it now (`archive_question`).
    if back["question"] != c.get("homePending").map_or(Value::Null, |p| p["token"].clone()) {
        c.shift_remove("homeStamp");
        c.insert("error".into(), Value::Null);
    }
    true
}

impl QuickChats {
    /// Whether there is anything below the newest line: a message, a reply, or what waits. `news`: when (ms) the board wrote
    /// its newest line, 0 for never. The caller holds `writes`.
    fn to_clear(&self, slug: &str, cid: &str, c: &Chat, news: f64) -> bool {
        if let Some(last) = page::queue(c).last() {
            return last["fresh"] != true;
        }
        let from = since(c);
        let n = home::shown_rows(c);
        let row = (n > 0).then(|| self.history_row(slug, cid, c, n).ok()).flatten();
        row.is_some_and(|r| { let (asked, done) = after(&r, from); asked || done }) || news > from
    }

    /// `/clear`. `done`: `now`; `waits` (a reply works, or a message sent before it has no answer yet); `nothing` to clear.
    /// Blocking.
    pub fn page_fresh(&self, slug: &str, bot: &str, news: f64) -> Result<Value, ChatError> {
        let cid = page::home_id(bot);
        let id = {
            let _w = self.writes.lock();
            let Some(c) = self.get(slug, &cid).filter(|c| self.to_clear(slug, &cid, c, news)) else { return Ok(json!({ "done": "nothing" })) };
            self.line_start(slug, &cid, &c, "fresh", json!(true))?
        };
        self.start_goes(slug, &cid, &id)
    }

    /// Undo of the newest fresh start, `start`. Refused once the user has written. Blocking.
    pub fn page_fresh_undo(&self, slug: &str, bot: &str, start: &str) -> Result<Value, ChatError> {
        let cid = page::home_id(bot);
        let id = {
            let _w = self.writes.lock();
            let c = self.get(slug, &cid);
            let line = c.as_deref().map_or(&[][..], page::queue);
            if line.last().is_some_and(|q| q["undo"] == start) {
                return Ok(json!({ "done": "waits" }));
            }
            if line.iter().any(|q| q["fresh"] == true && q["id"] == start) {
                return fail(409, NOT_YET);
            }
            let c = c.filter(|c| page::queue(c).is_empty() && starts(c).last().is_some_and(|s| s["id"] == start && s["back"].is_object()));
            let Some(c) = c else { return fail(409, TOO_LATE) };
            self.line_start(slug, &cid, &c, "undo", json!(start))?
        };
        self.start_goes(slug, &cid, &id)
    }

    /// Puts it at the end of the line, and ends a wake, as a message of the user does. The caller holds `writes`.
    fn line_start(&self, slug: &str, cid: &str, c: &Chat, what: &str, v: Value) -> Result<String, ChatError> {
        let id = text::random_uuid();
        let mut next = (**c).clone();
        let mut line = page::queue(c).to_vec();
        let mut item = json!({ "id": id, "text": COMMAND, "at": now(), "ms": now_ms() });
        item[what] = v;
        line.push(item);
        next.insert("homeQueue".into(), Value::Array(line));
        next.insert("updatedAt".into(), json!(now()));
        let next = Arc::new(next);
        self.write_chat(slug, &next, next.clone())?;
        let run = self.runs.lock().get(&key(slug, cid)).cloned();
        if let Some(run) = run {
            self.yield_wake(&run);
        }
        Ok(id)
    }

    fn start_goes(&self, slug: &str, cid: &str, id: &str) -> Result<Value, ChatError> {
        self.page_next(slug, cid, true);
        let c = self.get_or_404(slug, cid)?;
        self.emit(slug, &c);
        let waits = page::queue(&c).iter().any(|q| q["id"] == id);
        Ok(json!({ "done": if waits { "waits" } else { "now" }, "id": id }))
    }

    /// The fresh starts and Undos that stand first in line take effect, in one write. None: the chat stays as it is, also
    /// when it can't be saved. The caller holds `writes`, and nothing runs.
    pub(super) fn starts_first(&self, slug: &str, c: &Chat) -> Option<Chat> {
        let line = page::queue(c);
        let n = line.iter().take_while(|q| is_start(q)).count();
        if n == 0 {
            return None;
        }
        let mut next = (**c).clone();
        for item in &line[..n] {
            match item["undo"].as_str() {
                Some(id) => _ = undo(&mut next, id),
                None => begin(&mut next, &item["id"]),
            }
        }
        if n == line.len() {
            next.shift_remove("homeQueue");
        } else {
            next.insert("homeQueue".into(), Value::Array(line[n..].to_vec()));
        }
        next.insert("updatedAt".into(), json!(now()));
        let next = Arc::new(next);
        if let Err(e) = self.write_chat(slug, &next, next.clone()) {
            eprintln!("[board] the fresh start of {slug}: {}", e.message);
            return None;
        }
        self.emit(slug, &next);
        Some(next)
    }

    /// The chat's fresh starts, oldest first: `{id, ms, undo}`.
    pub fn page_starts(&self, slug: &str, bot: &str) -> Vec<Value> {
        let c = self.get(slug, &page::home_id(bot));
        let l = c.as_deref().map_or(&[][..], starts);
        // Only the newest one is undone: an earlier one's turn comes after it.
        l.iter().enumerate().map(|(i, s)| json!({ "id": s["id"], "ms": s["ms"], "undo": i + 1 == l.len() && s["back"].is_object() })).collect()
    }

    /// Up to when (ms) this chat's messages are from before its newest fresh start; 0 without one.
    pub fn page_fresh_since(&self, slug: &str, bot: &str) -> f64 {
        self.get(slug, &page::home_id(bot)).map_or(0.0, |c| since(&c))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat() -> Map<String, Value> {
        obj(json!({ "id": "home1", "homeStamp": ["s"], "sessionId": "a", "started": true, "homeSize": { "turns": 3 }, "homeTurns": 4, "homeTrips": [{ "chat": "trip1" }],
            "earlierSessions": [{ "sessionId": "z", "lost": true }] }))
    }

    #[test]
    fn undo_brings_back_the_chat_as_it_was() {
        let mut c = chat();
        let was = c.clone();
        begin(&mut c, &json!("one"));
        assert!(!c.contains_key("homeStamp") && !c.contains_key("homeSize") && c.contains_key("homeTrips"));
        assert!(undo(&mut c, "one") && !undo(&mut c, "one"));
        assert_eq!(c.get("error"), None);
        assert_eq!(c, was);
    }

    #[test]
    fn a_message_ends_every_undo_and_two_starts_go_back_one_by_one() {
        let mut c = chat();
        begin(&mut c, &json!("one"));
        begin(&mut c, &json!("two"));
        assert!(starts(&c)[1]["ms"].as_f64() > starts(&c)[0]["ms"].as_f64());
        let mut wrote_since = c.clone();
        wrote(&mut wrote_since);
        assert!(!undo(&mut wrote_since, "two") && starts(&wrote_since).iter().all(|s| s["back"].is_null()));
        assert!(!undo(&mut c, "one"), "the newest first");
        assert!(undo(&mut c, "two") && undo(&mut c, "one"));
        assert_eq!(c["sessionId"], "a");
    }

    #[test]
    fn a_lost_session_after_the_line_carries_none_from_before_it() {
        let mut c = chat();
        begin(&mut c, &json!("one"));
        let mut l = c["earlierSessions"].as_array().unwrap().clone();
        l.push(json!({ "sessionId": "new", "lost": true }));
        assert_eq!(crate::sessions::carry::chain(&l, "new"), ["new"]);
    }

    #[test]
    fn undo_after_the_teammate_spoke_tells_the_old_session_and_not_one_that_read_a_cut_off_question() {
        let mut c = chat();
        begin(&mut c, &json!("one"));
        c.insert("homeTurns".into(), json!(6));
        let mut cut = c.clone();
        assert!(undo(&mut c, "one"));
        assert_eq!((missed(&c), c.contains_key("homeStamp")), (Some(4), true));
        cut[STARTS][0]["back"]["question"] = json!("t");
        assert!(undo(&mut cut, "one"));
        assert!(!cut.contains_key("homeStamp"));
    }
}
