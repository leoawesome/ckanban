//! A teammate the user told to decide on its tickets' questions. When a ticket such a teammate handed out asks something,
//! the board wakes it (`wake.rs`) and holds the question back from the user meanwhile: no line, no count and no alert, on no
//! page (`held`, asked by the data crate's `attention_of` and the helper's watch). The teammate answers (`decide`), or leaves
//! it: once its turn is over, or after `HOLD_MS`, the question is the user's as any other.
//!
//! - Nothing is lost: a hold is worked out from what was told (`told.hold` in `handed.json`) and the time, so a restart, a
//!   failed wake or a teammate that lost the permission only ends it.
//! - The permission is a kept line of the teammate's chat (`DECIDES`), which the user sees, changes and takes out there. Only a
//!   reply to a message of the user can write it; an AI can't give it to itself.
//! - An answer is the teammate's, in its name, never the user's. What only the user may say (`only_user`), a card, a key or a
//!   sign-in is never held and can't be answered here. The words are looked at in English only; for any other language the
//!   teammate's rule and what the ticket is told with every decision hold that line.

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use ckanban_core::time;
use parking_lot::Mutex;
use serde_json::{Value, json};

use super::handed::{Entry, Key};
use super::news::{Now, Seen, identity, now_from};
use super::wake::{QUESTIONS_MAX_IN_ROW, next_in_row};
use super::{ChatPage, Fail, Place};
use crate::index::attention::{Attention, step_wait};
use crate::index::ticket::Tk;
use crate::tickets::send_cards;

/// The kept line that is the permission.
pub const DECIDES: &str = "Decide for the user on the questions of tickets you hand out.";
/// The longest decision.
const ANSWER_MAX: usize = 4000;
/// A permission is read from disk at most this often: every list of tickets asks.
const KNOWN_FOR: Duration = Duration::from_secs(2);

/// How long a question waits for the teammate at most. `CKANBAN_CHAT_DECIDE_MS`: another time, for tests.
static HOLD_MS: LazyLock<f64> = LazyLock::new(|| std::env::var("CKANBAN_CHAT_DECIDE_MS").ok().and_then(|v| v.trim().parse().ok()).filter(|n: &f64| *n >= 0.0).unwrap_or(10.0 * 60_000.0));

pub type Known = Mutex<HashMap<Place, (Instant, bool)>>;

const NOT_TOLD: &str = "The user hasn't told you to decide on tickets' questions. Leave this one to them.";
const NOT_YOURS: &str = "This chat didn't hand out that ticket, so its question isn't yours to decide. The user answers it.";
const ONLY_USER: &str = "Only the user can answer this: it asks for a yes to sending, paying, deleting or publishing, or for a sign-in or key. Leave it to them; it stands under Needs you by itself.";
const NOTHING: &str = "That ticket asks nothing you can decide now.";
const LATER: &str = "That ticket asked this after your turn began, so you may not have read it. The board wakes you for it.";

/// Whether the kept lines give the permission.
pub fn decides(text: &str) -> bool {
    text.lines().any(is_line)
}

/// Whether one line is the permission.
pub fn is_line(l: &str) -> bool {
    let plain = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ").trim_start_matches("- ").trim_end_matches('.').to_lowercase();
    plain(l) == plain(DECIDES)
}

/// Words that send, pay, delete, publish or can't be taken back, by their beginning.
const ACTS: [&str; 45] = [
    "send", "sent", "resend", "mail", "email", "message", "messag", "reply", "replie", "forward", "invit", "share", "shar", "pay", "paid", "payment", "buy", "bought", "purchas", "order", "book", "refund", "charg", "transfer", "donat", "subscrib",
    "unsubscrib", "renew", "sign", "delet", "eras", "wip", "drop", "remov", "discard", "overwrit", "cancel", "publish", "post", "releas", "deploy", "launch", "submit", "merg", "push",
];
/// How such a word may end.
const ENDS: [&str; 27] = ["", "e", "s", "es", "ed", "d", "ing", "al", "als", "ment", "ments", "ion", "ions", "ation", "ations", "ted", "ting", "led", "ling", "lation", "ped", "ping", "red", "ring", "ten", "off", "able"];
/// How a question asks for a go-ahead, also one that begins with "when" or "how".
const ASKS_LEAVE: [&str; 17] = ["shall i", "should i", "may i", "can i", "could i", "do i", "ok to", "okay to", "ready to", "want me to", "like me to", "go ahead", "are you sure", "allowed to", "approve", "confirm", "go live"];
const SECRETS: [&str; 10] = ["password", "passcode", "sign in", "sign-in", "log in", "login", "api key", "access token", "one-time code", "credit card"];

fn words(s: &str) -> Vec<String> {
    s.to_lowercase().split(|c: char| !c.is_alphanumeric() && c != '\'').filter(|w| !w.is_empty()).map(str::to_string).collect()
}

fn acts(w: &str) -> bool {
    matches!(w, "live" | "approve" | "approved") || ACTS.iter().filter_map(|a| w.strip_prefix(a)).any(|end| ENDS.contains(&end))
}

/// A question that is answered with a yes or a no, not with a choice ("Which ...?").
fn yes_or_no(q: &str) -> bool {
    let choice = ["which", "what", "how", "where", "who", "whose", "why", "when"];
    !words(q).first().is_some_and(|w| choice.contains(&w.as_str()))
}

/// The question asks for something only the user may say. `text`: a message that asks without a form, whole. Rather too
/// often than too seldom: then the user is asked, as without the permission.
fn only_user(questions: &[Value], text: &str) -> bool {
    let plain = |t: &str| t.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    let secret = |t: &str| SECRETS.iter().any(|s| t.contains(s));
    let acting = |t: &str| words(t).iter().any(|w| acts(w));
    let leave = |t: &str| ASKS_LEAVE.iter().any(|a| t.contains(a));
    let asks = |q: &str| secret(q) || acting(q) && (leave(q) || q.split_inclusive(['.', '!', '?', ':', ',']).any(|part| part.ends_with('?') && yes_or_no(part)) || !q.contains('?'));
    // "Yes, send it", "Delete the 14 photos", "Publish now".
    let does = |label: &str| {
        let w = words(label);
        w.iter().find(|w| !["yes", "ok", "okay", "sure", "please", "just", "go", "ahead", "and", "now", "i", "you", "we", "will", "let", "to"].contains(&w.as_str())).is_some_and(|w| acts(w))
    };
    if questions.is_empty() {
        return asks(&plain(text));
    }
    questions.iter().any(|q| {
        let options = || q["options"].as_array().into_iter().flatten();
        asks(&plain(q["question"].as_str().unwrap_or(""))) || options().any(|o| does(o["label"].as_str().unwrap_or("")) || does(o["description"].as_str().unwrap_or("")))
    })
}

/// Something only the user can deal with stands in this ticket: a message to send, a key or a connection to give.
fn has_card(t: &Tk, session: Option<&Value>, running: bool) -> bool {
    let waits = |k: &str| session.is_some_and(|s| match &s[k] {
        Value::Null | Value::Bool(false) => false,
        Value::Array(l) => !l.is_empty(),
        _ => true,
    });
    send_cards::waiting_label(&t.json, running).is_some() || waits("pendingKeys") || waits("pendingConnects")
}

/// A question a teammate may answer in words: never a card, a message to send, a key or a connection.
fn in_words(x: &Seen, a: &Attention) -> bool {
    matches!(a.kind.as_str(), "questions" | "reply") && !has_card(&x.t, x.session.as_ref(), x.running) && !identity(&x.t, x.session.as_ref(), x.running, a).starts_with("box:")
}

impl ChatPage {
    /// The user told this teammate to decide, and its chat is on the page. Read afresh.
    fn may_decide(&self, at: &Place) -> bool {
        self.home().as_ref() == Some(&at.home) && self.seen_place(&at.home, &at.bot) == *at && decides(&self.rules_text(&at.home, &at.bot))
    }

    /// `may_decide`, known for a moment.
    pub(super) fn decider(&self, at: &Place) -> bool {
        if let Some((when, yes)) = self.watch.deciders.lock().get(at)
            && when.elapsed() < KNOWN_FOR
        {
            return *yes;
        }
        let yes = self.may_decide(at);
        self.watch.deciders.lock().insert(at.clone(), (Instant::now(), yes));
        yes
    }

    /// The kept lines changed: the permission is looked at afresh.
    pub(super) fn forget_deciders(&self) {
        self.watch.deciders.lock().clear();
    }

    /// What is asked: the open form, and without one the whole message that asks. A task's, when that is what its main
    /// ticket waits for: then only a form counts, as nothing else says for sure what the task wants.
    fn asked_what(&self, slug: &str, x: &Seen, text: &str) -> Option<(Vec<Value>, String)> {
        let form = |s: Option<&Value>| s.and_then(|s| s["openForm"].as_array().cloned()).unwrap_or_default();
        let Some(step) = x.attention.as_ref().and_then(|a| a.step_id.as_deref()) else {
            let said = crate::index::routes::last_said(x.session.as_ref()).unwrap_or("");
            return Some((form(x.session.as_ref()), format!("{said}\n{text}")));
        };
        let board = &self.d.helper.core.board;
        let t = board.ticket(slug, step)?;
        let session = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| board.session(s));
        let form = form(session.as_ref());
        (!form.is_empty() && !has_card(&t, session.as_ref(), board.running(slug, step))).then(|| (form, text.to_string()))
    }

    /// What the ticket asks, when a teammate may answer it: its state, its questions and the board's line of it. From memory.
    pub(super) fn decidable(&self, slug: &str, x: &Seen) -> Option<(String, Vec<Value>, String)> {
        let Now::Tell { state, what: "asks", text } = now_from(x) else { return None };
        x.attention.as_ref().filter(|a| in_words(x, a))?;
        let (form, whole) = self.asked_what(slug, x, &text)?;
        // A plan that asks nothing besides waits for its start, which is no yes to anything else.
        (x.start && form.is_empty() && !whole.contains('?') || !only_user(&form, &whole)).then_some((state, form, text))
    }

    /// How often this question's ticket has woken its teammate in a row, with this time, when the question is new and goes
    /// to the teammate first. None: it is the user's at once.
    pub(super) fn first_to_teammate(&self, k: &Key, e: &Entry, x: &Seen, now: f64) -> Option<u64> {
        let n = next_in_row(&x.t, e.wakes, QUESTIONS_MAX_IN_ROW)?;
        let asked = time::parse_date(&x.attention.as_ref()?.since)?;
        // One from long ago (the board or the page was off) has waited enough.
        (now - asked < *HOLD_MS && self.decider(&e.at) && self.decidable(&k.0, x).is_some()).then_some(n)
    }

    /// Whether the question this ticket asks now is still with its teammate, so nothing of it is shown or told to the user.
    pub fn held(&self, board: &str, id: &str) -> bool {
        let k: Key = (board.into(), id.into());
        let Ok(record) = self.record() else { return false };
        let Some(e) = record.get(&k) else { return false };
        let now = time::now_ms();
        // Told, and not as held: the user's.
        if !e.hold && e.told.is_none() {
            return false;
        }
        let Some(x) = self.seen_now(board, id) else { return false };
        let Now::Tell { state, what: "asks", .. } = now_from(&x) else { return false };
        if e.told.as_ref() != Some(&state) {
            return self.first_to_teammate(&k, e, &x, now).is_some();
        }
        let Some(told) = time::parse_date(&e.told_at).filter(|_| e.hold) else { return false };
        // Its turn for this question is over.
        let over = self.d.chats.page_woke(&e.at.home, &e.at.bot) >= told && self.d.chats.page_waking(&e.at.home, &e.at.bot).is_none();
        !over && now - told < *HOLD_MS && self.decider(&e.at) && self.decidable(board, &x).is_some()
    }

    /// `POST .../chats/:bot/decide` `{board, ticketId, answer}`, from the teammate's reply: closes the ticket's question with
    /// the teammate's own decision. Blocking.
    pub fn decide(&self, at: &Place, body: &Value) -> Result<Value, Fail> {
        let no = |why: &str| (409, why.to_string());
        let (Some(slug), Some(id)) = (body["board"].as_str(), body["ticketId"].as_str()) else {
            return Err((400, "board and ticketId are required".into()));
        };
        let answer = body["answer"].as_str().map(str::trim).filter(|a| !a.is_empty()).ok_or((400, "answer is required: what you decided, for every question of the ticket".to_string()))?;
        if answer.chars().count() > ANSWER_MAX {
            return Err((400, format!("Keep the answer to at most {ANSWER_MAX} characters.")));
        }
        if !self.may_decide(at) {
            return Err((403, NOT_TOLD.into()));
        }
        let began = self.d.chats.page_waking(&at.home, &at.bot).map(|w| w.ms).or_else(|| self.d.chats.page_turn(&at.home, &at.bot).map(|t| t.ms)).ok_or_else(|| no(LATER))? as f64;
        // One decision at a time, so two calls at once can't answer the same question twice.
        let _one = self.watch.deciding.lock();
        let known = self.boards().iter().any(|b| b.0 == slug);
        let speaker = known.then(|| self.speaker(slug, id)).flatten().ok_or_else(|| (404, format!("ticket {id} not found on board {slug}")))?;
        let k: Key = (slug.into(), speaker.id.clone());
        let entry = self.record().map_err(|e| (500, e))?.get(&k).filter(|e| e.at == *at).cloned().ok_or_else(|| (403, NOT_YOURS.to_string()))?;
        let x = self.seen_now(slug, &speaker.id).ok_or_else(|| no(NOTHING))?;
        let Some((state, ..)) = self.decidable(slug, &x) else {
            let asks = now_from(&x).asks() && x.attention.as_ref().is_some_and(|a| in_words(&x, a));
            return Err(if asks { (403, ONLY_USER.into()) } else { no(NOTHING) });
        };
        let a = x.attention.as_ref().ok_or_else(|| no(NOTHING))?;
        let list = self.d.core.index.list(slug);
        let step: Option<Tk> = a.step_id.as_deref().and_then(|s| list.get(s)).map(|t| (**t).clone());
        let told_before = entry.told.as_ref() == Some(&state) && time::parse_date(&entry.told_at).is_some_and(|t| t <= began);
        let asked = match &step {
            Some(s) => step_wait(s, false).and_then(|w| time::parse_date(&w.since)),
            None => time::parse_date(x.session.as_ref().filter(|_| state.starts_with("form:")).and_then(|s| s["openFormAt"].as_str()).unwrap_or(&a.since)),
        };
        if !told_before && asked.is_none_or(|t| t > began) {
            return Err(no(LATER));
        }
        // A task that talks with the user gets the answer itself; for any other its main ticket does.
        let to = step.as_ref().filter(|s| s.with_you()).map_or(speaker.id.clone(), |s| s.id.clone());
        let own = step.as_ref().is_none_or(|s| s.id == to);
        let via = self.name_of(&at.bot);
        let by = json!({ "quickChat": crate::quickchat::service::page::home_id(&at.bot), "slug": at.home });
        let t = self.d.runs.decision_from_chat(slug, &to, answer, &via, by, own).map_err(|e| (e.status, e.message))?;
        // The answer is in: a record that can't be saved must not make it look refused.
        if let Err(e) = self.hand_out(at, slug, &speaker.id, &speaker.title, None) {
            eprintln!("[board] chat page: {slug}/{}: {e}", speaker.id);
        }
        Ok(json!({ "ok": true, "board": slug, "ticketId": to, "title": t.title }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn form(q: &str, options: &[&str]) -> Vec<Value> {
        vec![json!({ "question": q, "options": options.iter().map(|l| json!({ "label": l })).collect::<Vec<_>>() })]
    }

    #[test]
    fn a_yes_to_send_pay_delete_or_publish_and_a_secret_are_only_the_users() {
        for (q, o) in [
            ("Shall I send the reply to Nora?", &["Yes", "No"][..]),
            ("Is it OK to delete the 14 old photos?", &["Yes", "Keep them"]),
            ("Do you want me to pay the invoice now?", &["Yes", "Later"]),
            ("Ready to publish the page?", &["Yes", "No"]),
            ("What now?", &["Yes, send it", "Change it first"]),
            ("What should happen to the old photos?", &["Delete the 14 photos", "Keep them"]),
            ("What is the password of the shop?", &["I'll type it"]),
            ("Send it now?", &["Yes", "No"]),
            ("The page is ready. Can we publish?", &["Yes", "No"]),
            ("Is it fine if I email Nora?", &["Yes", "No"]),
            ("Should the old photos be deleted?", &["Yes", "No"]),
            ("Do you approve the payment?", &["Yes", "No"]),
            ("When should I send it?", &["Today", "Tomorrow"]),
            ("How shall we go on?", &["Approve", "Wait"]),
            ("How shall we go on?", &["Go live", "Wait"]),
            ("Merge it into the shop's main copy?", &["Yes", "No"]),
        ] {
            assert!(only_user(&form(q, o), ""), "{q}");
        }
        for (q, o) in [
            ("Which colour should the cakes have?", &["Red", "Blue"][..]),
            ("Where should the Delete button stand?", &["At the top", "At the bottom"]),
            ("How should a sent message look?", &["Grey", "White"]),
            ("Which header do you like?", &["Status on top", "Two rows"]),
            ("Should the header be blue?", &["Yes", "No"]),
        ] {
            assert!(!only_user(&form(q, o), ""), "{q}");
        }
        // What a choice does stands in its description too.
        assert!(only_user(&[json!({ "question": "How shall we go on?", "options": [{ "label": "Option A", "description": "Sends the mail to Nora" }] })], ""));
        // One of several is enough, and a question without a form counts by the whole message.
        assert!(only_user(&[form("Which colour?", &["Red"]), form("Shall I publish it?", &["Yes"])].concat(), ""));
        assert!(only_user(&[], "All set. Shall I send it?") && only_user(&[], "The mail to Nora is ready. OK?"));
        assert!(!only_user(&[], "I looked at both. Which colour do you want?"));
    }

    #[test]
    fn a_key_or_a_connection_beside_a_question_is_the_users() {
        let t = Tk::from_json(json!({ "id": "a" }).as_object().unwrap().clone(), false);
        assert!(!has_card(&t, Some(&json!({ "pendingKeys": null, "pendingConnects": [] })), false));
        assert!(has_card(&t, Some(&json!({ "pendingKeys": [{ "name": "SHOP" }] })), false));
        assert!(has_card(&t, Some(&json!({ "pendingConnects": [{ "name": "mail" }] })), false));
    }

    #[test]
    fn the_permission_is_that_line_and_no_other() {
        assert!(decides(&format!("- Website work goes to Rex\n- {DECIDES}")));
        assert!(decides("decide for the user on the questions of  tickets you hand out"));
        for t in ["", "- Decide for the user", "- Never decide for the user on the questions of tickets you hand out."] {
            assert!(!decides(t), "{t}");
        }
    }
}
