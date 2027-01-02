//! The phone alert of a one-time reminder the user asked for in a chat on the Chat page. It is no wait: nothing of it
//! stands in Need me or the Inbox, and which kinds of ticket alerts are on doesn't matter. The channels do, and so do
//! the user's night hours: held then, in `<root>/held-reminders.json`, until the morning or until night alerts are on.

use ckanban_core::datafile::{self, Format, Layout, Replace};
use serde_json::{Value, json};

use super::channels::send_all;
use super::core::{HelperCore, OutBody};
use crate::runs::js::head16;
use crate::tickets::files::encode_uri_component as enc;

const FILE: &str = "held-reminders.json";
const COMPACT: Format = Format { layout: Layout::Compact, newline: true, replace: Replace::Atomic, private: false };
/// The most a phone notification carries here (a push holds about 4 KB); the chat has all of it.
const BODY: usize = 600;

/// `{board, bot, job, text, uuid?}`: the chats' home board, the teammate whose chat it is, the job and the words.
pub type Reminder = Value;

/// The held ones, read from the file at the first look.
pub type Held = parking_lot::Mutex<Option<Vec<Reminder>>>;

pub fn reminder(board: &str, bot: &str, job: &str, text: &str) -> Reminder {
    json!({ "board": board, "bot": bot, "job": job, "text": text })
}

/// Strip destinations before either preview is shortened. Bare URLs and line breaks stay.
pub fn plain(text: &str) -> String {
    static LINK: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)").unwrap());
    LINK.replace_all(text, "$1").into_owned()
}

impl HelperCore {
    /// Sends it now, or in the morning during the user's night hours. Some: the first channel's error.
    pub async fn remind(&self, r: Reminder) -> Option<String> {
        if self.night_hold(&self.settings()).is_some() {
            return self.with_held(|l| {
                l.retain(|x| x["job"] != r["job"]);
                l.push(r);
            });
        }
        self.send_reminder(&r).await
    }

    /// Once a second: the night is over (or night alerts were allowed), so what it held goes out.
    pub(super) async fn morning_reminders(&self) {
        if self.with_held_read(Vec::is_empty) || self.night_hold(&self.settings()).is_some() {
            return;
        }
        // At startup the Chat page may not be ready yet. Only newer alerts need its lookup.
        let skip = self.skip_held_reminder.get();
        if skip.is_none() && self.with_held_read(|held| held.iter().any(|r| r["uuid"].is_string())) {
            return;
        }
        let mut due = Vec::new();
        // Taken off the list first: a stop in between never sends one twice.
        if let Some(e) = self.with_held(|l| due = std::mem::take(l)) {
            eprintln!("helper: {e}");
        }
        // One whose board was deleted meanwhile went with it.
        for r in due.iter().filter(|r| self.board.has_profile(r["board"].as_str().unwrap_or(""))) {
            if let Some(check) = skip.filter(|_| r["uuid"].is_string()) {
                let (check, alert) = (check.clone(), r.clone());
                if tokio::task::spawn_blocking(move || check(&alert)).await.unwrap_or(false) {
                    continue;
                }
            }
            if let Some(e) = self.send_reminder(r).await {
                eprintln!("helper: reminder {}: {e}", r["job"]);
            }
        }
    }

    async fn send_reminder(&self, r: &Reminder) -> Option<String> {
        let s = |k: &str| r[k].as_str().unwrap_or("");
        let text = &plain(s("text"));
        let body = if head16(text, BODY).len() < text.len() { format!("{}…", head16(text, BODY - 1)) } else { text.to_string() };
        let url = format!("{}/#/~chat/{}", self.board.base_url(), enc(s("bot")));
        // Not stored as a message, so a tap opens the chat. On every device, also one that shows the board.
        let mut out = OutBody::new("message", "Reminder", &body, text, None).with("everyDevice", true).with("tag", format!("reminder-{}", s("job"))).fields;
        out.insert("url".into(), url.into());
        let results = send_all(&self.sender, &out, &self.settings(), None).await;
        super::watch::first_error(&results)
    }

    fn with_held_read<T>(&self, f: impl FnOnce(&Vec<Reminder>) -> T) -> T {
        f(self.held_reminders.lock().get_or_insert_with(|| self.load_held()))
    }

    /// Changes the list and saves it. Some: it couldn't be saved (it is still held until a restart).
    fn with_held(&self, f: impl FnOnce(&mut Vec<Reminder>)) -> Option<String> {
        let mut g = self.held_reminders.lock();
        let l = g.get_or_insert_with(|| self.load_held());
        f(l);
        datafile::write_json(&self.root.join(FILE), &Value::Array(l.clone()), COMPACT).err().map(|e| format!("{FILE} couldn't be saved: {e}"))
    }

    fn load_held(&self) -> Vec<Reminder> {
        datafile::read_json(&self.root.join(FILE)).ok().flatten().and_then(|v: Value| v.as_array().cloned()).unwrap_or_default()
    }
}
