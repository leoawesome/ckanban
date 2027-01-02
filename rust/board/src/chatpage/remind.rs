//! A one-time reminder that is due: a line in the chat it was made in, and a phone alert. No AI. The reminder itself is a
//! job (`crates/schedules/src/schedules/reminders.rs`), the alert is the helper's (`helper/reminders.rs`); the hook
//! between them is set in `rust/src/board_mode.rs`. A reminder comes also while the page is off: the user asked for it.

use super::{ChatPage, Place, lines::Line};

impl ChatPage {
    /// `(teammate's id, its name)` when chat `id` on this board is a chat of this page; None while the page is off.
    pub fn chat_of(&self, board: &str, id: &str) -> Option<(String, String)> {
        let bot = id.strip_prefix("home")?;
        if self.home()? != board {
            return None;
        }
        let known = self.d.chats.page_bots().ok()?.0.into_iter().find(|b| b.id == bot)?;
        Some((known.id, known.profile.label))
    }

    /// Where a reminder or news for `bot`'s chat stands: there, or in the main teammate's chat while `bot` is hidden or
    /// deleted. Its own chat isn't on the page then, so nobody would see it.
    pub fn seen_place(&self, home: &str, bot: &str) -> Place {
        let hidden = self.d.chats.page_bots().is_ok_and(|(bots, _)| !bots.iter().any(|b| b.id == bot));
        let to = hidden.then(|| self.main_chat()).flatten();
        Place { home: home.into(), bot: to.unwrap_or_else(|| bot.into()) }
    }

    /// The main teammate of this page, else the first one there is.
    pub(super) fn main_chat(&self) -> Option<String> {
        let (bots, default) = self.d.chats.page_bots().ok()?;
        let main = self.main_of(&bots, default);
        let main = bots.iter().find(|b| Some(&b.id) == main.as_ref());
        main.or(bots.first()).map(|b| b.id.clone())
    }

    /// The line of a reminder; `job` is its id, so a second fire after a restart writes nothing.
    pub fn reminder_line(&self, at: &Place, job: &str, text: &str, words: &str) -> Result<Value, String> {
        self.write_line(at, Line { what: "reminder".into(), text: text.into(), key: Some(format!("reminder:{job}")),
            reminder: Some((job.into(), words.into())), ..Line::default() })
    }
}

use serde_json::{Value, json};
use super::Fail;

pub(super) fn file(at: &Place, id: &str) -> String {
    format!("{}/{}/reminders/{id}.json", at.home, at.bot)
}

impl ChatPage {
    // Only the delivered line's own file supplies the words. Old lines have no such file.
    fn reminder_record(&self, at: &Place, id: &str) -> Result<Value, Fail> {
        if [&at.home, &at.bot, id].into_iter().all(super::lines::safe) {
            let v = self.object(&file(at, id))?;
            if v["text"].is_string() && v["rev"].is_u64() {
                return Ok(v);
            }
        }
        Err((404, "No such reminder".into()))
    }

    fn state_of(&self, at: &Place, v: &Value) -> Result<Value, Fail> {
        let mut state = json!({"rev":v["rev"], "state":if v["done"] == true {"done"} else {"open"}});
        if let Some(job) = v["job"].as_str() {
            // The pointer is saved first. Until the job exists nothing is promised.
            let Some(j) = self.d.schedules.repeat_job(&at.home, job)? else {
                state["rev"] = json!(v["rev"].as_u64().unwrap().saturating_sub(1));
                return Ok(state);
            };
            match j["state"].as_str() {
                Some("scheduled") => {
                    state["state"] = "waiting".into();
                    state["until"] = j["at"].clone();
                    state["job"] = job.into();
                }
                Some("cancelled" | "failed") => {}
                _ => state["state"] = "returned".into(),
            }
        }
        Ok(state)
    }

    pub(super) fn reminder_state(&self, at: &Place, id: &str) -> Result<Value, Fail> {
        let _guard = self.reminder_press.lock();
        self.state_of(at, &self.reminder_record(at, id)?)
    }

    /// Suppress only a matching delivery we know is no longer open.
    pub fn skip_held_reminder(&self, alert: &Value) -> bool {
        let Some(id) = alert["uuid"].as_str() else { return false };
        let Some(job) = alert["job"].as_str() else { return false };
        let at = Place { home: alert["board"].as_str().unwrap_or("").into(), bot: alert["bot"].as_str().unwrap_or("").into() };
        let _guard = self.reminder_press.lock();
        let Ok(record) = self.reminder_record(&at, id) else { return false };
        record["deliveredBy"] == job && self.state_of(&at, &record).is_ok_and(|s| s["state"] != "open")
    }

    pub(super) fn press_reminder(&self, at: &Place, id: &str, what: &str, body: &Value) -> Result<Value, Fail> {
        let _guard = self.reminder_press.lock();
        let v = self.reminder_record(at, id)?;
        let state = self.state_of(at, &v)?;
        let rev = state["rev"].as_u64().unwrap();
        if body["rev"] != state["rev"] {
            return Err((409, "This reminder changed. Check it again.".into()));
        }
        let mut next = json!({"text":v["text"],"rev":rev+1});
        if let Some(job) = v.get("deliveredBy") {
            next["deliveredBy"] = job.clone();
        }
        let save = |record: &Value| self.files.save(&file(at,id),record).map_err(|e| (500,e));
        match (what, state["state"].as_str()) {
            ("done", Some("open")) => {
                next["done"] = true.into();
                save(&next)?;
            }
            ("undo", Some("done")) => save(&next)?,
            ("undo", Some("waiting")) => {
                // The cancellation IS the undo. The lock at the scheduler checks again against a concurrent fire.
                self.d.schedules.undo_repeat(&at.home, state["job"].as_str().unwrap())?;
                next = v;
            }
            ("later", Some("open")) => {
                let label = self.chat_of(&at.home,&format!("home{}",at.bot)).map(|p|p.1).unwrap_or_else(||at.bot.clone());
                let job = ckanban_core::atomic::new_id();
                next["job"] = json!(job);
                self.d.schedules.repeat_reminder(&at.home, &job, json!({"bot":at.bot,"name":label}), &v["text"], &body["until"], || save(&next))?;
            }
            _ => return Err((409,"This reminder has already changed.".into())),
        }
        self.d.core.bus.emit_json(json!({"type":"chatpage.updated","bot":at.bot,"reminder":id}));
        self.state_of(at,&next)
    }
}
