//! The user's answer to a ticket's question, given on the Chat page: it reaches the ticket as if sent in its own chat
//! (`routes.rs`, `chat`). The caller (`rust/board/src/chatpage/answers.rs`) took the words from the user's own message.

use std::sync::Arc;

use super::board::{RunError, RunLoop};
use super::types::ChatOptions;
use super::writer::Writer;
use crate::index::ticket::Tk;

impl RunLoop {
    /// Blocking. `writer`: whether they typed it or tapped a suggested answer; only the ticket's log differs. `via`: whose
    /// chat it was, for the ticket's history. Never call it with a message the user didn't send.
    pub fn answer_from_chat(self: &Arc<Self>, slug: &str, id: &str, text: &str, writer: Writer, via: &str) -> Result<Arc<Tk>, RunError> {
        let target = self.tickets.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        let session = target.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| self.sessions.summary(s));
        let waited = !self.is_running(slug, id) && crate::index::attention::user_wait_reason(&target, session.as_ref()).is_some();
        // A message read by a run that already works closes no form by itself.
        let opts = ChatOptions { writer, closes_form: self.open_form_id(&target), ..Default::default() };
        // The user's own message: it ends any chain of runs that started each other.
        let t = self.chat_from(slug, id, text, opts, Some(None))?;
        self.user_replied(slug, id);
        self.tickets.end_snooze_by_user(slug, id);
        if let Some(main) = self.close_questions_about(slug, &t, waited) {
            self.emit_ticket(slug, &main);
        }
        if t.tool && t.kind.as_deref() != Some("with_you") {
            self.families.note_user_message(slug, id, text);
        }
        self.note(slug, id, &format!("Your answer from the Chat page, passed on by {via}."));
        Ok(self.tickets.get(slug, id).unwrap_or(t))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use crate::runloop::writer::{By, Writer};

    /// It waits in the queue as the user's own words: no "Message from ...", and `by` says typed or tapped.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn it_is_the_users_own_message() {
        is_theirs(By::User.into(), "user").await;
        is_theirs(By::Button.into(), "button").await;
    }

    async fn is_theirs(writer: Writer, by: &str) {
        let b = super::super::test_board::board();
        let id = super::super::test_board::ticket(&b, "Cakes", json!({ "status": "review", "outcome": "needs_input" }));
        // Resting at a limit, so the message stays in the queue to be looked at.
        b.core.tickets.patch("b", &id, json!({ "outcome": "limit", "limit": { "resetAt": "2099-01-01T00:00:00.000Z", "auto": true } }).as_object().unwrap().clone()).unwrap();
        let (runs, i) = (b.runs.clone(), id.clone());
        let t = tokio::task::spawn_blocking(move || runs.answer_from_chat("b", &i, "Blue, please", writer, "@pip")).await.unwrap().unwrap();
        let q = t.get("queued").and_then(Value::as_array).cloned().unwrap_or_default();
        assert_eq!(q.len(), 1);
        assert_eq!((q[0]["text"].as_str(), q[0]["by"].as_str(), q[0].get("from")), (Some("Blue, please"), Some(by), None));
        assert!(t.get("startedBy").is_none_or(Value::is_null));
    }
}
