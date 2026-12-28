//! What colleagues wrote on a shared ticket (`share/` in the server crate), passed on by the user: it goes into the
//! chat as the user's own message, once, whatever restart comes between.

use std::sync::Arc;

use super::board::{RunError, RunLoop};
use super::types::ChatOptions;
use crate::tickets::routes::Writes;
use crate::tickets::sent_ids::{self, Sent};

/// One Send of the user's.
pub struct PassedOn {
    /// The Send's own id (a UUID): the same one never goes in twice.
    pub request: String,
    /// What the AI gets, the people named and quoted by the board. Never starts with "/".
    pub text: String,
    /// The board's block with the messages' ids, after the text.
    pub tag: String,
    /// The people's own words, looked through for an AI teammate they mention; empty for answers to a form.
    pub words: String,
}

impl RunLoop {
    /// Blocking. Err: nothing went in.
    pub fn pass_on(self: &Arc<Self>, w: &Writes, slug: &str, id: &str, m: &PassedOn) -> Result<(), RunError> {
        let target = self.tickets.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        let ids = ckanban_core::DataDir::new(self.root.clone()).ticket_dir(slug, id).join(sent_ids::FILE);
        let sent = match sent_ids::claim(ids, Some(&m.request)) {
            Sent::New(claim) => claim,
            Sent::Before(_) => return Ok(()),
            Sent::Busy => return Err(RunError { status: 503, message: sent_ids::BUSY.into() }),
        };
        // A teammate they name that isn't here any more: the message is for the one at the desk then.
        if !m.words.is_empty()
            && let Ok(Some((pick, revision))) = self.guest_pick(slug, &target, &m.words, &[])
        {
            let turn = self.ask_guest(slug, id, &m.text, pick, revision)?;
            sent.accepted(Some(("guestTurn", &turn)));
            return Ok(());
        }
        let waited = !self.is_running(slug, id)
            && crate::index::attention::user_wait_reason(&target, target.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| self.sessions.summary(s)).as_ref()).is_some();
        let text = format!("{}{}", m.text, m.tag);
        let t = self.chat_from(slug, id, &text, ChatOptions::default(), Some(None))?;
        sent.accepted(None);
        self.user_replied(slug, id);
        self.tickets.end_snooze_by_user(slug, id);
        if let Some(main) = self.close_questions_about(slug, &t, waited) {
            self.emit_ticket(slug, &main);
        }
        if t.tool && t.kind.as_deref() != Some("with_you") {
            self.families.note_user_message(slug, id, &m.text);
        }
        w.carry_on_connect(slug, id);
        Ok(())
    }

    /// Whether this Send went in already, once this returns true for good. Blocking.
    pub fn passed_on(&self, slug: &str, id: &str, request: &str) -> bool {
        let ids = ckanban_core::DataDir::new(self.root.clone()).ticket_dir(slug, id).join(sent_ids::FILE);
        matches!(sent_ids::claim(ids, Some(request)), Sent::Before(_))
    }

    /// Whether this questions form still waits for its answers.
    pub fn form_is_open(&self, slug: &str, id: &str, form: &str) -> bool {
        self.get(slug, id).is_some_and(|t| self.open_form_id(&t).as_deref() == Some(form))
    }
}

impl RunLoop {
    /// Whether a message names an AI or a teammate of this board anywhere, the one at the desk too. Blocking.
    pub fn mentions_teammate(&self, slug: &str, id: &str, text: &str) -> bool {
        super::guest::parse_mentions(text).iter().any(|n| self.names_teammate(slug, id, n))
    }

    /// Whether "@<name>" in the user's message means an AI or a teammate of this board.
    pub fn names_teammate(&self, slug: &str, id: &str, name: &str) -> bool {
        // Read with each way people write a name of two words: a colleague can't take one that is close to it.
        let flat: String = name.to_lowercase().chars().filter(|c| c.is_alphanumeric() || matches!(c, '-' | '_')).collect();
        let dashed = name.to_lowercase().split_whitespace().collect::<Vec<_>>().join("-");
        let first = name.split_whitespace().next().unwrap_or_default().to_lowercase();
        // Also the one at the desk, whom an "@" doesn't ask as a visitor.
        let here = |n: &str| {
            crate::provider::choice::ai_id(n).is_some()
                || self.who(slug).is_some_and(|w| w.rows.iter().chain(w.archive.iter()).any(|r| ["name", "handle", "label"].iter().any(|k| r.get(*k).and_then(serde_json::Value::as_str).is_some_and(|v| v.to_lowercase() == n))))
        };
        if [name.to_lowercase(), flat.clone(), dashed.clone(), first.clone()].iter().any(|n| here(n)) {
            return true;
        }
        self.get(slug, id).is_some_and(|t| [name.to_string(), flat, dashed, first].iter().any(|n| !matches!(self.guest_pick(slug, &t, &format!("@{n}"), &[]), Ok(None))))
    }
}
