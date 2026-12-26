//! Answers to a ticket's question typed in the chat. The teammate says only which ticket; the board takes the words from
//! the user's own message of this very turn (`QuickChats::page_turn`) and gives them to the ticket as the user's answer
//! (`RunLoop::answer_from_chat`). Nothing the teammate sends is ever used as words: other fields are not even read.

use std::collections::{HashMap, HashSet};

use ckanban_core::time;
use serde_json::{Value, json};

use super::handed::Key;
use super::news::{Seen, identity, open_form};
use super::{ChatPage, Fail, Place};
use crate::index::attention::step_wait;
use crate::index::ticket::Tk;
use crate::tickets::send_cards;

/// Per chat: the turn (`Turn::ms`), and which tickets got its message.
pub type Passed = HashMap<Place, (u64, HashSet<Key>)>;

pub const NOT_TYPED: &str = "This reply wasn't started by a message the user typed or tapped, so there is no answer of theirs to pass on.";
pub const COMMAND: &str = "The user's message starts with \"/\", which a ticket would run as a command. Ask them to write the answer as plain words.";
pub const SEND_CARD: &str = "That ticket waits for the user's Send on a message to someone else. Only the Send button on the card in the ticket sends it.";
pub const BOX: &str = "That ticket waits for keys or a connection, which the user adds in the box in the ticket.";
pub const NO_QUESTION: &str = "That ticket asks the user nothing now.";
pub const NOT_THIS_CHAT: &str = "That ticket wasn't handed out by this chat and the user's message doesn't name it. Ask the user whether they mean it.";
pub const ASKED_LATER: &str = "That ticket asked its question after the user wrote this message. Tell them what it asks and let them answer.";
pub const TWICE: &str = "This message was already passed on to that ticket.";

/// A question that waits: the ticket its answer goes to, when it was asked, and which one it is.
struct Question {
    to: String,
    asked: f64,
    state: String,
}

fn no(status: u16, why: &str) -> Fail {
    (status, why.to_string())
}

/// The message has the ticket's id, or its whole title, as words of their own.
fn names(message: &str, t: &Tk) -> bool {
    let words = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    let (text, title) = (words(message), words(&t.title));
    let has = |x: &str| {
        text.match_indices(x).any(|(i, _)| {
            let side = |c: Option<char>| c.is_none_or(|c| !c.is_alphanumeric() && c != '_');
            side(text[..i].chars().next_back()) && side(text[i + x.len()..].chars().next())
        })
    };
    has(&t.id.to_lowercase()) || title.chars().count() >= 4 && has(&title)
}

fn ended(t: &Tk) -> f64 {
    time::value_ms(t.get("runEndedAt")).unwrap_or(0.0)
}

/// When the open form was asked. A summary saved by an older version doesn't say: then as late as can be, so that only
/// a question the chat was told of before the message counts (`told_before`).
fn form_asked(s: Option<&Value>) -> f64 {
    s.and_then(|s| time::parse_date(s["openFormAt"].as_str()?)).unwrap_or(f64::INFINITY)
}

impl ChatPage {
    fn question(&self, slug: &str, x: &Seen) -> Result<Question, Fail> {
        let t = &x.t;
        let none = || no(409, NO_QUESTION);
        if t.tool {
            // A task the user named: the same rule as its main ticket's card.
            let w = step_wait(t, x.running).filter(|w| w.attention == "questions").ok_or_else(none)?;
            return Ok(Question { to: t.id.clone(), asked: ended(t), state: format!("step:{}:{}", t.id, w.since) });
        }
        if send_cards::waiting_key(&t.json).is_some() {
            return Err(no(409, SEND_CARD));
        }
        let form = open_form(t, x.session.as_ref());
        let Some(a) = x.attention.as_ref().filter(|a| a.kind == "questions") else {
            // A run that another message or a follow-up started leaves the form open: it still waits for the user.
            return form.filter(|_| x.running).map(|state| Question { to: t.id.clone(), asked: form_asked(x.session.as_ref()), state }).ok_or_else(none);
        };
        let state = identity(t, x.session.as_ref(), x.running, a);
        if state.starts_with("box:") {
            return Err(no(409, BOX));
        }
        if let Some(step) = a.step_id.as_deref().and_then(|id| self.d.core.index.list(slug).get(id).cloned()) {
            // A task that talks with the user gets the answer itself; for any other its main ticket does.
            let to = if step.with_you() { step.id.clone() } else { t.id.clone() };
            return Ok(Question { to, asked: ended(&step), state });
        }
        // The run may still work, or have worked on after it asked: its end says nothing about the form.
        let asked = if form.as_ref() == Some(&state) { form_asked(x.session.as_ref()) } else { ended(t) };
        Ok(Question { to: t.id.clone(), asked, state })
    }

    /// `POST .../chats/:bot/answer` `{board, ticketId}`, from the teammate's reply: gives the user's message of this turn
    /// to that ticket as the user's answer. Blocking.
    pub fn answer(&self, at: &Place, body: &Value) -> Result<Value, Fail> {
        let (Some(slug), Some(id)) = (body["board"].as_str(), body["ticketId"].as_str()) else {
            return Err(no(400, "board and ticketId are required"));
        };
        let turn = self.d.chats.page_turn(&at.home, &at.bot).ok_or_else(|| no(409, NOT_TYPED))?;
        let known = self.boards().iter().any(|b| b.0 == slug);
        let seen = known.then(|| self.seen_now(slug, id)).flatten().ok_or_else(|| (404, format!("ticket {id} not found on board {slug}")))?;
        if turn.text.trim_start().starts_with('/') {
            return Err(no(409, COMMAND));
        }
        // Before the question: the message itself has cleared it by now.
        let k: Key = (slug.into(), id.into());
        if self.passed.lock().get(at).is_some_and(|(ms, l)| *ms == turn.ms && l.contains(&k)) {
            return Err(no(409, TWICE));
        }
        let q = self.question(slug, &seen)?;
        let speaker = self.speaker(slug, id).unwrap_or_else(|| seen.t.clone());
        let record = self.record().map_err(|e| (500, e))?;
        let before = |when: &str| time::parse_date(when).is_some_and(|m| m <= turn.typed as f64);
        let entry = record.get(&(slug.to_string(), speaker.id.clone())).filter(|e| e.at == *at);
        let named = names(&turn.text, &seen.t);
        if entry.is_none() && !named {
            return Err(no(409, NOT_THIS_CHAT));
        }
        // Answered a message since, the same question still stands: the chat was told of it before the user wrote.
        let told_before = entry.is_some_and(|e| e.told.as_deref() == Some(&q.state) && before(&e.told_at));
        if q.asked > turn.typed as f64 && !told_before {
            return Err(no(409, ASKED_LATER));
        }
        // It became this chat's in this very reply: a message to the ticket can't stand in for the user naming it.
        if !named && !entry.is_some_and(|e| before(&e.since)) {
            return Err(no(409, NOT_THIS_CHAT));
        }
        // Taken before it is sent, so two calls at once send it once; given back when it didn't go in.
        {
            let mut p = self.passed.lock();
            let l = p.entry(at.clone()).or_default();
            if l.0 != turn.ms {
                *l = (turn.ms, HashSet::new());
            }
            let to: Key = (slug.into(), q.to.clone());
            if l.1.contains(&to) || !l.1.insert(k.clone()) {
                return Err(no(409, TWICE));
            }
            l.1.insert(to);
        }
        let via = self.name_of(&at.bot);
        let t = self.d.runs.answer_from_chat(slug, &q.to, &turn.text, turn.writer.clone(), &via).map_err(|e| {
            if let Some((_, l)) = self.passed.lock().get_mut(at) {
                l.remove(&k);
                l.remove(&(slug.to_string(), q.to.clone()));
            }
            (e.status, e.message)
        })?;
        // It reports here from now on. The answer is in: a record that can't be saved must not make it look refused.
        if let Err(e) = self.hand_out(at, slug, &speaker.id, &speaker.title) {
            eprintln!("[board] chat page: {slug}/{}: {e}", speaker.id);
        }
        Ok(json!({ "ok": true, "board": slug, "ticketId": q.to, "title": t.title, "text": turn.text }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_form_whose_time_is_unknown_counts_as_asked_later() {
        assert_eq!(form_asked(Some(&json!({ "openFormId": "f1", "openFormAt": "1970-01-01T00:00:05.000Z" }))), 5000.0);
        for s in [Some(json!({ "openFormId": "f1" })), Some(json!({ "openFormAt": null })), None] {
            assert_eq!(form_asked(s.as_ref()), f64::INFINITY);
        }
    }

    #[test]
    fn a_message_names_a_ticket_by_its_id_or_whole_title() {
        let t = |title: &str| Tk::from_json(json!({ "id": "t_20261201_ab", "title": title }).as_object().unwrap().clone(), false);
        assert!(names("For t_20261201_ab: blue", &t("Cakes")));
        assert!(!names("For t_20261201_abc: blue", &t("Cakes")));
        assert!(names("the  spring CAKES: blue", &t("Spring cakes")));
        assert!(!names("Spring: blue", &t("Spring cakes")));
        assert!(!names("pancakes, blue", &t("cakes")));
        // Too short a title is in many messages.
        assert!(!names("no, go on", &t("Go")));
        assert!(!names("", &t("")));
    }
}
