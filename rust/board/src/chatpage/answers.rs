//! Answers to a ticket's question typed in the chat. The teammate says only which ticket; the board takes the words from
//! the user's own message of this very turn (`QuickChats::page_turn`) and gives them to the ticket as the user's answer
//! (`RunLoop::answer_from_chat`). Nothing the teammate sends is ever used as words: other fields are not even read.
//!
//! Four things let a message through to a ticket: this chat handed it out, its teammate works on it and the question stands
//! here (`stands_here` in `desk.rs`; the ticket stays the other chat's then), the message names it, or the teammate's reply
//! right above the message asked about that ticket alone (`asked_above`), so a plain "Gold" can only mean it. The board
//! finds the last one out itself, from the saved reply, the chat's lines and the ticket. What it can't be sure of counts
//! as no. That a yes to sending, paying, deleting or publishing doesn't go this way is the teammate's rule (`PAGE_RULE`),
//! but for what waits on a card of its own, which is refused here.

use std::collections::{HashMap, HashSet};

use ckanban_core::time;
use serde_json::{Value, json};

use super::handed::Key;
use super::news::{Seen, identity, open_form};
use super::{ChatPage, Fail, Place};
use crate::index::attention::{card_waiting, step_wait};
use crate::index::ticket::Tk;
use crate::quickchat::service::page::Turn;
use crate::tickets::send_cards;

/// Per chat: the turn (`Turn::ms`), and which tickets got its message.
pub type Passed = HashMap<Place, (u64, HashSet<Key>)>;

pub const NOT_TYPED: &str = "This reply wasn't started by a message the user typed or tapped, so there is no answer of theirs to pass on.";
pub const COMMAND: &str = "The user's message starts with \"/\", which a ticket would run as a command. Ask them to write the answer as plain words.";
pub const SEND_CARD: &str = "That ticket waits for the user's Send on a message to someone else. Only the Send button on the card in the ticket sends it.";
pub const BOX: &str = "That ticket waits for keys or a connection, which the user adds in the box in the ticket.";
pub const NO_QUESTION: &str = "That ticket asks the user nothing now.";
pub const NOT_THIS_CHAT: &str = "Nothing was passed on: this chat didn't start that ticket and the user's message doesn't have its title. Don't explain that to them. When it is clear which ticket they mean, write only \"Tap to send it to <title>.\" and suggest one answer: the whole title, a colon, their own words. More than one ticket was refused: one answer with all of them, \"Tap to send all three.\" A yes to sending, paying, deleting or publishing is never put together with others: ask for it alone, in a full sentence. When it isn't clear, ask which ticket they mean.";
pub const SAVED_QUESTION: &str = "Nothing was passed on: this message answers a question you saved, not that ticket. Ask the user about the ticket on its own.";
pub const ASKED_LATER: &str = "That ticket asked its question after the user wrote this message. Tell them what it asks and let them answer.";
pub const TWICE: &str = "This message was already passed on to that ticket.";

/// A question that waits: the ticket its answer goes to, when it was asked, and which one it is.
struct Question {
    to: String,
    /// The ticket whose words it is: a task's, when its main ticket speaks for it.
    by: String,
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
    has(&text, &t.id.to_lowercase()) || has_words(&text, &title)
}

/// `x` stands in the text as words of their own.
fn has(text: &str, x: &str) -> bool {
    text.match_indices(x).any(|(i, _)| {
        let side = |c: Option<char>| c.is_none_or(|c| !c.is_alphanumeric() && c != '_');
        side(text[..i].chars().next_back()) && side(text[i + x.len()..].chars().next())
    })
}

/// `has` for a title; one that is too short is in many texts.
fn has_words(text: &str, title: &str) -> bool {
    title.chars().count() >= 4 && has(text, title)
}

fn ended(t: &Tk) -> f64 {
    time::value_ms(t.get("runEndedAt")).unwrap_or(0.0)
}

/// When the open form was asked. A summary saved by an older version doesn't say: then as late as can be, so that only
/// a question the chat was told of before the message counts (`told_before`).
fn form_asked(s: Option<&Value>) -> f64 {
    s.and_then(|s| time::parse_date(s["openFormAt"].as_str()?)).unwrap_or(f64::INFINITY)
}

/// A reply or a title as the user reads it: without the signs of bold, code and quotes, in one line, in small letters.
fn plain(s: &str) -> String {
    let s: String = s.chars().filter(|c| !matches!(c, '*' | '`' | '"' | '\u{201C}' | '\u{201D}')).collect();
    s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// Everything in a text that looks like a ticket's id ("t_20261201_ab"), also inside a link or a longer word.
fn ids(text: &str) -> HashSet<&str> {
    text.match_indices("t_")
        .filter_map(|(i, _)| {
            let rest = &text[i + 2..];
            let digits = rest.len() > 9 && rest.as_bytes()[..8].iter().all(u8::is_ascii_digit) && rest.as_bytes()[8] == b'_';
            let end = digits.then(|| 9 + rest[9..].bytes().take_while(u8::is_ascii_alphanumeric).count())?;
            (end > 9).then(|| &text[i..i + 2 + end])
        })
        .collect()
}

/// A reply that names this ticket and no other by id, at least once as the page makes a link of it: the whole title with
/// the id in brackets right after it. What is left of the reply without that, to look for other tickets in; None: it isn't so.
fn names_only(reply: &str, title: &str, id: &str) -> Option<String> {
    let (reply, title, id) = (plain(reply), plain(title), id.to_lowercase());
    if title.is_empty() || ids(&reply).iter().any(|x| *x != id) {
        return None;
    }
    let link = format!("{title} ({id})");
    let (mut rest, mut from) = (String::new(), 0);
    for (i, _) in reply.match_indices(&link) {
        // The end of a longer title is another ticket's.
        if reply[..i].chars().next_back().is_none_or(|c| !c.is_alphanumeric() && c != '_') {
            rest.push_str(&reply[from..i]);
            rest.push_str(" | ");
            from = i + link.len();
        }
    }
    rest.push_str(&reply[from..]);
    (from > 0).then_some(rest)
}

impl ChatPage {
    /// Whether the teammate's reply right above the user's message asked about this ticket alone, and `q`, what the ticket
    /// asks now, is what it asked before that reply began. Reads the reply and at most a few months of lines; the titles of
    /// every ticket are looked through in memory. Err: which check said no, one word for the board's log. Blocking.
    fn asked_above(&self, at: &Place, slug: &str, x: &Seen, q: &Question, turn: &Turn) -> Result<(), &'static str> {
        let Some(above) = self.d.chats.page_above(&at.home, &at.bot, turn) else { return Err("reply") };
        if q.asked > above.began {
            return Err("asked-later");
        }
        // The ticket said or heard nothing since either, and no card waits in it: a yes to that is given on the card.
        let index = &self.d.core.index;
        let session = |t: &Tk| t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| self.d.helper.core.board.session(s));
        let list = index.list(slug);
        let quiet = |t: &Tk| {
            let s = session(t);
            let last = s.as_ref().and_then(|s| time::parse_date(s["lastMessage"]["at"].as_str()?));
            last.is_some_and(|m| m <= above.began) && card_waiting(t, s.as_ref(), None).is_none()
        };
        if !quiet(&x.t) || q.by != x.t.id && !list.get(&q.by).is_some_and(|t| quiet(t)) {
            return Err("not-quiet");
        }
        // News, or a ticket the reply itself started or wrote to: its row stands under the reply.
        let Some(lines) = self.lines.between_sure(at, above.began - 1.0, turn.typed as f64) else { return Err("lines") };
        let other = |l: &Value| l["what"] == "handed" && (l["board"] != slug || l["ticketId"] != x.t.id.as_str());
        if lines.iter().any(|l| other(l) || super::lines::is_row(l) && l["what"] != super::lines::ASKED && super::lines::ms(l) > above.done) {
            return Err("news");
        }
        let Some(rest) = names_only(&above.text, &x.t.title, &x.t.id) else { return Err("names") };
        // Another ticket named by its title only, or one whose title holds this one's id. The same id on another board
        // counts as another ticket.
        let id = x.t.id.to_lowercase();
        for (board, _) in self.boards() {
            let list = index.list(&board);
            for t in list.newest().iter().map(|&i| list.at(i)).filter(|t| board != slug || t.id != x.t.id) {
                if t.id == x.t.id || t.title.to_lowercase().contains(&id) || t.status != "done" && has_words(&rest, &plain(&t.title)) {
                    return Err("other-title");
                }
            }
        }
        // A card to delete tickets that are still there, however old: its Delete button is the yes. A card the user turned
        // down isn't known here, so such a ticket costs one more tap.
        let there = |id: &Value| id.as_str().is_some_and(|id| self.boards().iter().any(|(b, _)| index.list(b).get(id).is_some()));
        let deletes = |t: &Tk| {
            let l = t.s("sessionId").map(|s| self.d.runs.sessions.entries(s)).unwrap_or_default();
            // Not readable: a card may wait in it.
            if l.is_empty() {
                return Err("no-transcript");
            }
            if l.iter().any(|e| e["deletion"]["ids"].as_array().is_some_and(|ids| ids.iter().any(&there))) { Err("delete-card") } else { Ok(()) }
        };
        deletes(&x.t)?;
        if q.by != x.t.id {
            list.get(&q.by).ok_or("no-ticket").and_then(|t| deletes(t))?;
        }
        // Nor may another ticket's question hold it: its words may stand in the reply without its name.
        let (_, Value::Array(waiting)) = self.d.core.reads.inbox() else { return Err("inbox") };
        let held = waiting.iter().filter_map(|r| Some((r["profile"].as_str()?, r["id"].as_str()?))).filter(|r| *r != (slug, x.t.id.as_str()) && r.1 != q.by).any(|(b, i)| {
            let s = index.list(b).get(i).and_then(|t| session(t));
            s.is_some_and(|s| format!("{}{}", s["openForm"], s["lastMessage"]).to_lowercase().contains(&id))
        });
        if held { Err("other-question") } else { Ok(()) }
    }

    fn question(&self, slug: &str, x: &Seen) -> Result<Question, Fail> {
        let t = &x.t;
        let none = || no(409, NO_QUESTION);
        if t.tool {
            // Its message to send waits on its main ticket's card.
            if self.speaker(slug, &t.id).is_some_and(|m| send_cards::asks_for(&m.json, &m.id, &t.id)) {
                return Err(no(409, SEND_CARD));
            }
            // A task the user named: the same rule as its main ticket's card.
            let w = step_wait(t, x.running).filter(|w| w.attention == "questions").ok_or_else(none)?;
            return Ok(Question { to: t.id.clone(), by: t.id.clone(), asked: ended(t), state: format!("step:{}:{}", t.id, w.since) });
        }
        if send_cards::waiting_key(&t.json).is_some() {
            return Err(no(409, SEND_CARD));
        }
        let form = open_form(t, x.session.as_ref());
        let Some(a) = x.attention.as_ref().filter(|a| a.kind == "questions") else {
            // A run that another message or a follow-up started leaves the form open: it still waits for the user.
            return form.filter(|_| x.running).map(|state| Question { to: t.id.clone(), by: t.id.clone(), asked: form_asked(x.session.as_ref()), state }).ok_or_else(none);
        };
        let state = identity(t, x.session.as_ref(), x.running, a);
        if state.starts_with("box:") {
            return Err(no(409, BOX));
        }
        if let Some(step) = a.step_id.as_deref().and_then(|id| self.d.core.index.list(slug).get(id).cloned()) {
            // A task that talks with the user gets the answer itself; for any other its main ticket does.
            let to = if step.with_you() { step.id.clone() } else { t.id.clone() };
            return Ok(Question { to, by: step.id.clone(), asked: ended(&step), state });
        }
        // The run may still work, or have worked on after it asked: its end says nothing about the form.
        let asked = if form.as_ref() == Some(&state) { form_asked(x.session.as_ref()) } else { ended(t) };
        Ok(Question { to: t.id.clone(), by: t.id.clone(), asked, state })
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
        // Said to a question the teammate saved itself: a "Yes" there is none for a ticket that waits too.
        if turn.question && !names(&turn.text, &seen.t) {
            return Err(no(409, SAVED_QUESTION));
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
        let here = self.stands_here(&(slug.to_string(), speaker.id.clone()), at);
        let named = names(&turn.text, &seen.t);
        // At its teammate's own desk only the very question that stands here is known to be the one they mean.
        // One that became this chat's in this very reply doesn't count: a message to the ticket can't stand in for the
        // user naming it.
        let own = entry.is_some_and(|e| before(&e.since)) || here.as_ref().is_some_and(|h| h.state == q.state && before(&h.told_at));
        let theirs = named || own || self.asked_above(at, slug, &seen, &q, &turn).map_err(|why| eprintln!("[board] chat page: {slug}/{}: no plain answer ({why})", seen.t.id)).is_ok();
        if entry.is_none() && here.is_none() && !theirs {
            return Err(no(409, NOT_THIS_CHAT));
        }
        // Answered a message since, the same question still stands: the chat was told of it before the user wrote.
        let told_before = entry.is_some_and(|e| e.told.as_deref() == Some(&q.state) && before(&e.told_at)) || here.as_ref().is_some_and(|h| h.state == q.state && before(&h.told_at));
        if q.asked > turn.typed as f64 && !told_before {
            return Err(no(409, ASKED_LATER));
        }
        if !theirs {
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
        // At its teammate's own desk it goes on reporting to the chat that started it, if one did.
        let reports = match here.filter(|h| h.by.as_ref().is_some_and(|b| b != at)) {
            Some(_) => self.under_reply(at, &(slug.to_string(), speaker.id.clone()), &speaker.title, Some(turn.ms)),
            None => self.hand_out(at, slug, &speaker.id, &speaker.title, None),
        };
        if let Err(e) = reports {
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
    fn a_reply_names_one_ticket_alone_only_by_its_whole_title_and_id() {
        let (title, id) = ("Garland \"Rose\"", "t_20261201_ab");
        let of = |reply: &str| names_only(reply, title, id);
        assert_eq!(of("**Garland \u{201C}Rose\u{201D}**  (t_20261201_ab): which colour?").as_deref(), Some(" | : which colour?"));
        assert_eq!(of("Garland Rose (T_20261201_AB)? See Garland rose (t_20261201_ab).").as_deref(), Some(" | ? see  | ."));
        assert!(of("Garland Rose (t_20261201_ab) waits, t_20261201_ab asks?").is_some());
        for no in [
            "Which colour?",
            "Garland Rose: which colour?",
            "t_20261201_ab: which colour?",
            "The garland (t_20261201_ab): which colour?",
            "[Garland Rose](#/one/t_20261201_ab): which colour?",
            "NoGarland Rose (t_20261201_ab): which colour?",
            "Garland Rose (t_20261201_abc): which colour?",
            "Garland Rose (t_20261201_ab) and Cakes (t_20261201_cd): which colour?",
            "Garland Rose (t_20261201_ab): see http://localhost/#/two/t_20261201_cd?",
            "Garland Rose (t_20261201_ab): xt_20261201_cd?",
        ] {
            assert_eq!(of(no), None, "{no}");
        }
        assert_eq!(names_only(" (t_20261201_ab): which?", "", id), None);
        assert!(ids("t_ t_2026 t_20261201 t_20261201_ t_2026120\u{e9}_ab \u{1f383}t_").is_empty());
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
