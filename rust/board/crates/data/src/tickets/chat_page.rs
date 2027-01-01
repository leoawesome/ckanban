//! What the Chat page (`rust/board/src/chatpage/`, above this crate) hears from the ticket writes and the run loop: the
//! hook is set once by the server (`rust/src/board_mode.rs`) and does nothing until then.

use super::writer::Tickets;
use crate::runloop::live_pass::Live;

/// Called after the change is written, on a blocking thread, with no ticket lock held.
pub trait ChatPageHook: Send + Sync {
    /// `live` made, started or wrote to this ticket.
    fn handed_out(&self, live: &Live, slug: &str, id: &str);
    /// The user changed the ticket's state with their own hands on the board (moved it, skipped its question).
    fn user_changed(&self, slug: &str, id: &str);
    /// `live` moved the ticket to Done.
    fn closed(&self, live: &Live, slug: &str, id: &str);
    /// The user, or a chat for them (`by`), stops the ticket's run.
    fn stopped_by(&self, by: Option<&Live>, slug: &str, id: &str);
    /// The ticket's run only answered a message: the card goes back to where it was.
    fn only_replied(&self, slug: &str, id: &str);
    /// Who writes when `live` is a reply on the Chat page: the teammate, as "@pip". None for every other caller.
    fn writer(&self, live: &Live) -> Option<String>;
}

impl Tickets {
    pub fn handed_out(&self, live: Option<&Live>, slug: &str, id: &str) {
        if let Some(l) = live {
            self.look_noted(l, slug, id, false);
        }
        if let (Some(h), Some(l)) = (self.chat_page.get(), live) {
            h.handed_out(l, slug, id);
        }
    }
    pub fn user_changed(&self, slug: &str, id: &str) {
        if let Some(h) = self.chat_page.get() {
            h.user_changed(slug, id);
        }
    }
    pub fn closed(&self, live: Option<&Live>, slug: &str, id: &str) {
        if let (Some(h), Some(l)) = (self.chat_page.get(), live) {
            h.closed(l, slug, id);
        }
    }
    pub fn stopped_by(&self, by: Option<&Live>, slug: &str, id: &str) {
        if let Some(h) = self.chat_page.get() {
            h.stopped_by(by, slug, id);
        }
    }
    pub fn only_replied(&self, slug: &str, id: &str) {
        if let Some(h) = self.chat_page.get() {
            h.only_replied(slug, id);
        }
    }
    pub fn chat_page_writer(&self, live: Option<&Live>) -> Option<String> {
        self.chat_page.get()?.writer(live?)
    }
}
