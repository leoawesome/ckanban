//! The user's answer to a ticket's question, given on the Chat page: it reaches the ticket as if sent in its own chat
//! (`routes.rs`, `chat`). The caller (`rust/board/src/chatpage/answers.rs`) took the words from the user's own message.

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{RunError, RunLoop};
use super::types::ChatOptions;
use super::writer::{By, Writer};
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

    /// What a teammate the user told to decide answers to a ticket's question (`rust/board/src/chatpage/decide.rs`): a
    /// message in the teammate's own name, never the user's. `own`: the question is this ticket's (else its task's), so its
    /// form closes, with whose decision it was. `by`: who started what it sets going. Blocking.
    pub fn decision_from_chat(self: &Arc<Self>, slug: &str, id: &str, text: &str, via: &str, by: Value, own: bool) -> Result<Arc<Tk>, RunError> {
        let words = format!("Message from {via} on the Chat page: I decided this for the user, who lets me answer your questions. It is my decision, not the user's words, and no yes to sending, paying, deleting or publishing.\n\n{text}");
        self.decision(slug, id, text, via, &words, "on the Chat page", by, own)
    }

    /// `decision_from_chat` and `look_decide`: `words` is what the ticket reads, `place` where it was decided, for its
    /// history.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn decision(self: &Arc<Self>, slug: &str, id: &str, text: &str, via: &str, words: &str, place: &str, by: Value, own: bool) -> Result<Arc<Tk>, RunError> {
        let target = self.tickets.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        // Closed before the message goes, so the ticket isn't told that its form is still open.
        let mark = own.then(|| self.open_form_id(&target)).flatten();
        if let Some(m) = &mark {
            self.mark_decided(slug, &target, m, Some((via, text)))?;
        }
        // Kept in this conversation: only there is what was asked.
        let opts = ChatOptions { from_planner: true, chat_page: true, keep: true, writer: By::Ai.into(), ..Default::default() };
        let t = self.chat_from(slug, id, words, opts, Some(Some(by))).inspect_err(|_| {
            if let Some(m) = &mark {
                _ = self.mark_decided(slug, &target, m, None);
            }
        })?;
        // No run in Planning clears these by itself.
        let mut rest = Map::new();
        if own && target.status == "planning" && target.outcome_is("needs_input") {
            rest.insert("outcome".into(), Value::Null);
        }
        if own && target.is(crate::families::plan::ASKED_IN_WORDS) {
            rest.insert(crate::families::plan::ASKED_IN_WORDS.into(), Value::Null);
        }
        if !rest.is_empty()
            && let Err(e) = self.patch(slug, id, rest)
        {
            eprintln!("[board] {slug}/{id}: {}", e.message);
        }
        // A form of its main ticket about it stays open: that one is asked for itself.
        self.note(slug, id, &format!("{via} decided for you, {place}: {}", short(text, 300)));
        Ok(self.tickets.get(slug, id).unwrap_or(t))
    }

    /// Writes (or with None takes back) that this question was closed by a teammate's decision. By "ai", never "user".
    fn mark_decided(&self, slug: &str, t: &Tk, form: &str, by: Option<(&str, &str)>) -> Result<(), RunError> {
        let run = t.get("runEndedAt").cloned().filter(|v| !v.is_null()).unwrap_or_else(|| json!(""));
        let mark = by.map(|(via, text)| json!({ "at": super::board::now_iso(), "by": "ai", "why": format!("{via} decided: {}", short(text, 160)), "decidedBy": via, "run": run, "sessionId": t.s("sessionId").unwrap_or("") }));
        let form = form.to_string();
        let done = self.tickets.update_with(slug, &t.id, move |meta| {
            let mut c = meta.get("closedForms").and_then(Value::as_object).cloned().unwrap_or_default();
            match mark {
                Some(m) => _ = c.insert(form, m),
                None => _ = c.shift_remove(&form),
            }
            Ok(super::board::obj(json!({ "closedForms": if c.is_empty() { Value::Null } else { Value::Object(c) } })))
        });
        done.map(|_| ()).map_err(|(status, message)| RunError { status, message })
    }
}

/// The beginning of a text in one line.
fn short(text: &str, max: usize) -> String {
    let one = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let cut: String = one.chars().take(max).collect();
    if cut.len() < one.len() { format!("{cut}…") } else { cut }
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
