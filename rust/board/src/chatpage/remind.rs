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
    pub fn reminder_line(&self, at: &Place, job: &str, text: &str) -> Result<(), String> {
        self.write_line(at, Line { what: "reminder".into(), text: text.into(), key: Some(format!("reminder:{job}")), ..Line::default() }).map(|_| ())
    }
}
