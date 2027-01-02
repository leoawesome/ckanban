//! One-time reminders: a job of the kind `reminder`, made in a chat on the Chat page. At its time its words stand in
//! that chat and the phone gets an alert; no AI, no ticket and no command. The chat and the alert are above this crate,
//! so the server gives them as `Reminders` (`rust/src/board_mode.rs`).

use std::sync::Arc;

use serde_json::{Value, json};

use super::files::Obj;
use super::{Fail, Schedules, fail, now_iso, st};
use crate::runloop::followup::format_at;
use crate::runloop::live_pass::{Live, Seat};
use crate::runs::js;

/// Seen longer than this after its time, a reminder says when it was due (the timer looks every 30 s).
pub const SAY_DUE_AFTER_MS: f64 = 2.0 * 60_000.0;
/// The longest name made from a reminder's words.
const NAME: usize = 80;

pub const ELSEWHERE: &str = "A reminder can only be set from a chat on the Chat page, where it comes back: in a ticket use follow_up to go on later, or notify_user to alert the user now.";

/// A reminder that is due.
pub struct Due<'a> {
    /// The chats' home board and the teammate's id.
    pub home: &'a str,
    pub bot: &'a str,
    pub job: &'a str,
    /// Original words, before any late delivery note in text.
    pub words: &'a str,
    pub text: &'a str,
}

/// `(board, chat id)`: the teammate (id and name) whose chat on the Chat page this is; None for any other chat, or while
/// the page is off.
pub type ChatOf = Arc<dyn Fn(&str, &str) -> Option<(String, String)> + Send + Sync>;

pub struct Reminders {
    pub chat: ChatOf,
    /// For an alert due at this time (ms): when it goes out instead, because the user's night holds it. None: at its time.
    pub held: Arc<dyn Fn(f64) -> Option<f64> + Send + Sync>,
    /// Writes the line and sends the alert (off this thread). Err: the line couldn't be written; the alert still went.
    pub tell: Arc<dyn Fn(&Due) -> Result<(), String> + Send + Sync>,
}

pub fn is_reminder(action: Option<&Value>) -> bool {
    action.and_then(|a| a.get("kind")).and_then(Value::as_str) == Some("reminder")
}

/// The words, checked. `title` and `body` are for a version from before reminders, should the user go back to one: it
/// takes the job for a ticket, which then says the right thing. Nothing here reads them.
pub(super) fn action(text: Option<&str>) -> Result<Value, Fail> {
    match text.map(js::trim).filter(|t| !t.is_empty()) {
        Some(t) => Ok(json!({ "kind": "reminder", "text": t, "title": format!("Reminder: {}", short(t)), "body": format!("Only tell the user this, then end: {t}") })),
        None => Err(fail(400, "a reminder needs a text: what to remind the user of")),
    }
}

/// A name from the words of a reminder's action.
pub(super) fn name(action: &Value) -> String {
    short(action["text"].as_str().unwrap_or(""))
}

fn short(text: &str) -> String {
    let words = js::squash_ws(text);
    if js::len16(&words) > NAME { format!("{}…", js::head16(&words, NAME - 1).trim_end()) } else { words.to_string() }
}

/// Its words as the user gets them; a late one says when it was due.
fn told(j: &Obj, late: bool) -> String {
    let text = j["action"]["text"].as_str().unwrap_or("");
    if late { format!("{text} (was due {})", format_at(st(j, "at"))) } else { text.to_string() }
}

impl Schedules {
    pub fn set_reminders(&self, r: Reminders) {
        let _ = self.reminders.set(r);
    }

    /// When the phone alert of a waiting reminder comes, in words, if that is later than its time.
    pub(super) fn alert_when(&self, j: &Obj) -> Option<String> {
        if st(j, "state") != "scheduled" || !is_reminder(j.get("action")) {
            return None;
        }
        let ms = (self.reminders.get()?.held)(ckanban_core::time::parse_date(st(j, "at"))?)?;
        Some(format_at(&ckanban_core::time::iso(ms)))
    }

    /// Whether a due one can be told yet: right after a start the chats aren't there.
    pub(super) fn can_remind(&self) -> bool {
        self.reminders.get().is_some()
    }

    /// The chat a new reminder comes back to, as saved with the job: the caller's own, on this board.
    pub(super) fn reminder_chat(&self, slug: &str, live: Option<&Live>) -> Result<Value, Fail> {
        let l = live.filter(|l| l.proven() && l.seat == Seat::Quick);
        match l.and_then(|l| Some((l, (self.reminders.get()?.chat)(&l.board, &l.id)?))) {
            None => Err(fail(403, ELSEWHERE)),
            Some((l, _)) if l.board != slug => Err(fail(409, format!("this chat's reminders live on board {}: leave profile out", l.board))),
            Some((_, (bot, name))) => Ok(json!({ "bot": bot, "name": name })),
        }
    }

    /// Saved as running before it is told, so a second tick leaves it alone. A stop in between tells it again after the
    /// start: its line has a key and isn't written twice, and the alert takes the place of the first one on the phone.
    pub(super) fn fire_reminder(&self, slug: &str, j: Obj, late: bool) -> Obj {
        let mut r = j.clone();
        r.insert("state".into(), "running".into());
        r.insert("firedAt".into(), now_iso().into());
        r.insert("result".into(), Value::Null);
        // Its board was deleted: nobody is told.
        let Some(mut done) = self.save_kept(slug, &r) else { return r };
        let text = told(&j, late);
        let due = Due { home: slug, bot: j["chat"]["bot"].as_str().unwrap_or(""), job: st(&j, "id"), words: j["action"]["text"].as_str().unwrap_or(""), text: &text };
        let said = self.reminders.get().map_or_else(|| Err("the chats aren't ready".to_string()), |r| (r.tell)(&due));
        match said {
            Ok(()) => {
                done.insert("state".into(), "done".into());
            }
            Err(e) => {
                eprintln!("[jobs] reminder {slug}/{}: its line: {e}", st(&j, "id"));
                done.insert("state".into(), "failed".into());
                done.insert("result".into(), json!({ "message": format!("It couldn't be written in the chat: {e}") }));
            }
        }
        self.save_kept(slug, &done).unwrap_or(done)
    }
}
