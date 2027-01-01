//! A teammate's own questions that wait for the user (`chat_questions`): they stand under Needs you on the Chat page until
//! they are answered, dismissed or closed, without a ticket and without an AI at work.
//!
//! - `chat-page/questions.json`: `{open, closed}`. `open` is every question that waits, of all chats; `closed` the last few of
//!   each chat, for the reminder and for Undo. It stays small, so the list reads it whole and no chat.
//! - `chat-page/<home>/<bot>/closed-questions.ndjson`: every question that was closed, only added to.
//! - An answer goes to the chat as the user's own message, with the question it answers beside it (`ANSWERED` in
//!   `quickchat/service/page.rs`). The question carries `sending` meanwhile: a stop in between is settled at the next look, by
//!   whether the message is in the chat.
//! - One of a hidden or deleted teammate, or of an earlier home of the chats, isn't listed and counts nowhere. It is there
//!   again when its chat is.
//! - A form (`ask_questions`) is one of them too, with `form: {uuid, count}`: its questions stand on its card in the chat
//!   (`cards.rs`), and how it ended is written there as well (`form_ended`). One form at a time in a chat.

use std::io::Write;

use ckanban_core::time;
use serde_json::{Value, json};

use super::news::quote;
use super::{ChatPage, Fail, Place, chats};
use crate::quickchat::service::cards::finish;

const FILE: &str = "questions.json";
const CLOSED_FILE: &str = "closed-questions.ndjson";
/// The closed ones kept for each chat in `questions.json`.
const CLOSED_KEPT: usize = 10;
const TITLE_MAX: usize = 120;
const QUESTION_MAX: usize = 1000;
const CHOICE_MAX: usize = 200;
const CHOICES_MAX: usize = 6;
/// A long mail fits; the page reads all open ones at once.
const BACKGROUND_MAX: usize = 20_000;
/// How many of them a turn is told by name.
const TOLD: usize = 20;
/// As a ticket's snooze (`SNOOZE_FOREVER`, `SNOOZE_HOURS` in `tickets/routes.rs`).
const FOREVER: &str = "9999-12-31T23:59:59.000Z";
const SNOOZE_HOURS: f64 = 24.0;

pub const CHANGED: &str = "This question has changed since. Look at it again, then answer. Your answer was not sent.";
pub const GONE: &str = "This question was answered or closed already. Your answer was not sent.";
const NOW_ANSWERED: &str = "This question is being answered right now.";
/// How many of a question's earlier replies are remembered (`was`).
const WAS_KEPT: usize = 20;

/// A question an answer is on its way for (`take`).
pub(super) struct Taken {
    pub id: String,
    /// What goes with the message.
    pub shown: Value,
}

fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A text of the teammate's call: none when it is missing or empty, an error when it is too long.
fn given(body: &Value, k: &str, max: usize, line: bool) -> Result<Option<String>, Fail> {
    let s = match &body[k] {
        Value::Null => return Ok(None),
        Value::String(s) if line => one_line(s),
        Value::String(s) => s.trim().to_string(),
        _ => return Err((400, format!("{k} must be text"))),
    };
    if s.chars().count() > max {
        return Err((400, format!("{k} is too long: at most {max} characters.")));
    }
    Ok(Some(s))
}

fn choices(body: &Value) -> Result<Option<Vec<String>>, Fail> {
    let l = match &body["choices"] {
        Value::Null => return Ok(None),
        Value::Array(l) => l,
        _ => return Err((400, "choices must be a list of texts".into())),
    };
    let mut out: Vec<String> = Vec::new();
    for c in l {
        let c = one_line(c.as_str().ok_or((400, "choices must be a list of texts".to_string()))?);
        if c.chars().count() > CHOICE_MAX {
            return Err((400, format!("A choice is too long: at most {CHOICE_MAX} characters.")));
        }
        if !c.is_empty() && !out.contains(&c) {
            out.push(c);
        }
    }
    if out.len() > CHOICES_MAX {
        return Err((400, format!("At most {CHOICES_MAX} choices.")));
    }
    Ok(Some(out))
}

/// Until when it is put off; None: it waits for the user now.
fn put_off(q: &Value, now: f64) -> Option<&str> {
    q["snoozedUntil"].as_str().filter(|u| time::parse_date(u).is_some_and(|t| t > now))
}

fn is_at(q: &Value, at: &Place) -> bool {
    q["home"] == at.home.as_str() && q["bot"] == at.bot.as_str()
}

fn list<'a>(v: &'a mut Value, k: &str) -> &'a mut Vec<Value> {
    if !v[k].is_array() {
        v[k] = json!([]);
    }
    v[k].as_array_mut().expect("made above")
}

/// The reply's `uuid` on the page (`back` in `chats.rs`).
fn reply_of(q: &Value) -> String {
    format!("{}-{}-reply", text(q, "bot"), q["row"].as_u64().unwrap_or(0))
}

/// One question as the page gets it.
fn shown(q: &Value, now: f64) -> Value {
    json!({
        "id": q["id"], "bot": q["bot"], "rev": q["rev"], "at": q["at"], "title": q["title"], "question": q["question"],
        "choices": q["choices"], "background": q["background"], "reply": reply_of(q), "snoozedUntil": put_off(q, now),
        "form": if q["form"].is_object() { json!({ "card": format!("{}.{}", q["row"].as_u64().unwrap_or(0), text(&q["form"], "uuid")), "count": q["form"]["count"] }) } else { Value::Null },
    })
}

/// How a closed one ended, for the teammate.
fn ended(q: &Value) -> &'static str {
    match text(q, "how") {
        "answered" => "answered",
        "dismissed" => "dismissed by the user",
        "replied" => "the user wrote a message instead",
        "replaced" => "a newer form took its place",
        _ => "closed by you",
    }
}

fn day(at: &Value) -> &str {
    at.as_str().and_then(|a| a.get(..10)).unwrap_or("")
}

/// The open ones, for every turn.
fn open_text(open: &[&Value], now: f64) -> String {
    let mut out: Vec<String> = open
        .iter()
        .take(TOLD)
        .map(|q| {
            let off = put_off(q, now).map(|u| if u == FOREVER { ", put off by the user".to_string() } else { format!(", put off by the user until {u}") }).unwrap_or_default();
            let what = match q["form"]["count"].as_u64() {
                Some(n) => format!("your form with {n} question{}", if n == 1 { "" } else { "s" }),
                None => quote(text(q, "question")),
            };
            format!("- {} {}: {what} (saved {}{off})", text(q, "id"), quote(text(q, "title")), day(&q["at"]))
        })
        .collect();
    if open.len() > TOLD {
        out.push(format!("- and {} more: chat_questions with action list has them all", open.len() - TOLD));
    }
    out.join("\n")
}

fn remind_text(closed: &[&Value], any_open: bool) -> String {
    let mut out = "A reminder of the board, not the user's words, and nothing to mention to them. Is there a question of yours in this chat that the user clearly hasn't answered, that still matters, and that work waits for? Then save it with chat_questions, besides answering their message as usual. Most of the time there is none.".to_string();
    if any_open {
        out.push_str(" Those under \"Your saved questions\" are saved already, also the ones put off.");
    }
    if !closed.is_empty() {
        out.push_str("\nClosed lately, so don't save these again:");
        for q in closed {
            out.push_str(&format!("\n- {}: {} ({} {})", quote(text(q, "title")), quote(text(q, "question")), ended(q), day(&q["closedAt"])));
        }
    }
    out
}

impl ChatPage {
    /// The file, with every answer settled that a stop of the board cut off. The caller holds `lock`.
    /// One whose chat can't be read stays marked: open again, it could be answered twice.
    fn questions_file(&self) -> Result<Value, Fail> {
        let mut v = self.object(FILE)?;
        let lost: Vec<Value> = v["open"].as_array().into_iter().flatten().filter(|q| q["sending"].is_u64() && !self.answering.lock().contains(text(q, "id"))).cloned().collect();
        for q in lost {
            match self.d.chats.page_has_answer(text(&q, "home"), text(&q, "bot"), text(&q, "id"), q["sending"].as_u64().unwrap_or(1)) {
                Ok(true) => drop(self.end(&mut v, text(&q, "id"), "answered", None)?),
                Ok(false) => self.unmark(&mut v, text(&q, "id"))?,
                Err(e) => eprintln!("[board] chat page: whether question {} was answered: {e}", text(&q, "id")),
            }
        }
        Ok(v)
    }

    /// The file for who only looks: as it is, nothing is settled by that. The caller holds `lock`.
    fn questions_for(&self, looks: bool) -> Result<Value, Fail> {
        if looks { self.object(FILE) } else { self.questions_file() }
    }

    /// An answer was cut off, and the chat can't say yet whether it went in (`questions_file`).
    fn unsure(&self, q: &Value) -> bool {
        q["sending"].is_u64() && !self.answering.lock().contains(text(q, "id"))
    }

    fn save_questions(&self, v: &Value) -> Result<(), Fail> {
        self.files.save(FILE, v).map_err(|e| (500, e))
    }

    fn unmark(&self, v: &mut Value, id: &str) -> Result<(), Fail> {
        if let Some(q) = list(v, "open").iter_mut().find(|q| q["id"] == id).and_then(Value::as_object_mut) {
            q.shift_remove("sending");
            q.shift_remove("request");
            q.shift_remove("said");
        }
        self.save_questions(v)
    }

    /// Takes an open one out, `how`: `answered`, `dismissed`, `closed` (by the teammate), for a form also
    /// `replied` (the user wrote a message instead) or `replaced` (by a newer one). The caller holds `lock`.
    fn end(&self, v: &mut Value, id: &str, how: &str, note: Option<&str>) -> Result<Value, Fail> {
        let open = list(v, "open");
        let i = open.iter().position(|q| q["id"] == id).ok_or((404, "This question isn't open any more.".to_string()))?;
        let mut q = open.remove(i);
        let said = q.as_object_mut().and_then(|o| {
            o.shift_remove("sending");
            o.shift_remove("said")
        });
        q["closedAt"] = time::iso(time::now_ms()).into();
        q["how"] = how.into();
        if let Some(n) = note {
            q["note"] = n.into();
        }
        let closed = list(v, "closed");
        closed.push(q.clone());
        let of_chat = |c: &Value| c["home"] == q["home"] && c["bot"] == q["bot"];
        if closed.iter().filter(|c| of_chat(c)).count() > CLOSED_KEPT
            && let Some(first) = closed.iter().position(of_chat)
        {
            closed.remove(first);
        }
        self.save_questions(v)?;
        // The record of all of them. The question is closed either way.
        let dir = self.files.dir.join(text(&q, "home")).join(text(&q, "bot"));
        let added = std::fs::create_dir_all(&dir).and_then(|()| std::fs::OpenOptions::new().create(true).append(true).open(dir.join(CLOSED_FILE))).and_then(|mut f| f.write_all(format!("{q}\n").as_bytes()));
        if let Err(e) = added {
            eprintln!("[board] chat page: the record of closed questions: {e}");
        }
        self.form_ended(&q, said.as_ref().and_then(Value::as_str));
        Ok(q)
    }

    /// Writes on a form's card how it ended, as a ticket's chat says it. `said`: the answers.
    fn form_ended(&self, q: &Value, said: Option<&str>) {
        let Some(uuid) = q["form"]["uuid"].as_str() else { return };
        let mut done = json!({ "state": q["how"], "at": q["closedAt"] });
        if let Some(t) = said {
            done["text"] = t.into();
        }
        if q["note"].is_string() {
            done["why"] = q["note"].clone();
        }
        if let Err((_, e)) = self.d.chats.page_card(text(q, "home"), text(q, "bot"), q["row"].as_u64().unwrap_or(0), uuid, |c| finish(c, done)) {
            eprintln!("[board] chat page: the form of question {}: {e}", text(q, "id"));
        }
    }

    /// A form stands in the chat with its reply `row`: it waits under Needs you from now on. The same card again does
    /// nothing, but for one whose end wasn't written on it.
    pub(super) fn ask_form(&self, at: &Place, row: u64, card: &Value) -> Result<(), Fail> {
        let (uuid, count) = (text(card, "uuid"), card["questions"].as_array().map_or(0, Vec::len));
        let _l = self.lock.lock();
        let mut v = self.questions_file()?;
        let same = |q: &Value| q["form"]["uuid"] == uuid;
        if list(&mut v, "open").iter().any(same) {
            return Ok(());
        }
        if let Some(q) = list(&mut v, "closed").iter().rfind(|q| same(q)).cloned() {
            self.form_ended(&q, None);
            return Ok(());
        }
        let older: Vec<String> = list(&mut v, "open").iter().filter(|q| is_at(q, at) && q["form"].is_object() && !q["sending"].is_u64()).map(|q| text(q, "id").to_string()).collect();
        for id in older {
            self.end(&mut v, &id, "replaced", None)?;
        }
        let first = one_line(text(&card["questions"][0], "question"));
        let title = Some(one_line(text(card, "title"))).filter(|t| !t.is_empty()).unwrap_or_else(|| first.clone());
        let id = format!("q_{}", uuid.replace('-', "").get(..10).unwrap_or_default());
        list(&mut v, "open").push(json!({
            "id": id, "home": at.home, "bot": at.bot, "at": time::iso(time::now_ms()), "rev": 1, "row": row, "title": title.chars().take(TITLE_MAX).collect::<String>(),
            "question": first.chars().take(QUESTION_MAX).collect::<String>(), "choices": [], "background": "", "form": { "uuid": uuid, "count": count },
        }));
        self.save_questions(&v)
    }

    /// The user wrote a message instead of answering: the chat's open form is settled by it, as in a ticket.
    pub(super) fn form_replied(&self, at: &Place) -> Result<(), Fail> {
        let _l = self.lock.lock();
        let mut v = self.questions_file()?;
        let open: Vec<String> = list(&mut v, "open").iter().filter(|q| is_at(q, at) && q["form"].is_object() && !q["sending"].is_u64()).map(|q| text(q, "id").to_string()).collect();
        for id in open {
            self.end(&mut v, &id, "replied", None)?;
        }
        Ok(())
    }

    /// Gives the forms among these entries the question to answer (`ask: {id, rev}`), or to open again (`reopen`).
    pub(super) fn mark_forms(&self, at: &Place, entries: &mut [Value], looks: bool) {
        let forms = |e: &Value| e["cards"].as_array().is_some_and(|l| l.iter().any(|c| c["questions"].is_array()));
        if !entries.iter().any(forms) {
            return;
        }
        let v = {
            let _l = self.lock.lock();
            self.questions_for(looks)
        };
        let Ok(v) = v else { return };
        let of = |k: &str, uuid: &str| v[k].as_array().into_iter().flatten().rfind(|q| is_at(q, at) && uuid.ends_with(q["form"]["uuid"].as_str().unwrap_or("-"))).cloned();
        for c in entries.iter_mut().flat_map(|e| e["cards"].as_array_mut().into_iter().flatten()).filter(|c| c["questions"].is_array()) {
            let uuid = text(c, "uuid").to_string();
            if let Some(q) = of("open", &uuid) {
                c["ask"] = json!({ "id": q["id"], "rev": q["rev"], "sending": q["sending"].is_u64() });
            } else if let Some(q) = of("closed", &uuid).filter(|q| q["how"] == "dismissed") {
                c["reopen"] = q["id"].clone();
            }
        }
    }

    /// `GET /api/chat-page/questions`: `{questions}`, newest first: those whose chat is on the page now.
    pub fn questions(&self) -> Result<Value, Fail> {
        self.questions_to(false)
    }

    /// `questions`; `looks`: for a teammate that only looks at the page.
    pub(super) fn questions_to(&self, looks: bool) -> Result<Value, Fail> {
        let home = self.home();
        let known: Vec<String> = self.d.chats.page_bots().map_err(|e| (500, e.to_string()))?.0.into_iter().map(|b| b.id).collect();
        let v = {
            let _l = self.lock.lock();
            self.questions_for(looks)?
        };
        let now = time::now_ms();
        let l: Vec<Value> = v["open"].as_array().into_iter().flatten().rev().filter(|q| q["home"].as_str() == home.as_deref() && !self.unsure(q) && known.iter().any(|b| q["bot"] == b.as_str())).map(|q| shown(q, now)).collect();
        Ok(json!({ "questions": l }))
    }

    /// `GET .../chats/:bot/questions`, for the teammate: its own open ones whole.
    pub fn own_questions(&self, at: &Place) -> Result<Value, Fail> {
        let _l = self.lock.lock();
        let v = self.questions_file()?;
        let now = time::now_ms();
        Ok(json!({ "questions": v["open"].as_array().into_iter().flatten().filter(|q| is_at(q, at)).map(|q| shown(q, now)).collect::<Vec<_>>() }))
    }

    /// `POST .../chats/:bot/questions`, from the teammate's reply: `{title, question, choices?, background?}` saves one,
    /// with `id` it changes that one (what is left out stays), `{id, close: true, note?}` closes it.
    pub fn save_question(&self, at: &Place, body: &Value) -> Result<Value, Fail> {
        let title = given(body, "title", TITLE_MAX, true)?.filter(|t| !t.is_empty());
        let question = given(body, "question", QUESTION_MAX, true)?.filter(|t| !t.is_empty());
        let background = given(body, "background", BACKGROUND_MAX, false)?;
        let (choices, note) = (choices(body)?, given(body, "note", QUESTION_MAX, true)?);
        let row = self.d.chats.page_reply_row(&at.home, &at.bot);
        let out = {
            let _l = self.lock.lock();
            let mut v = self.questions_file()?;
            match body["id"].as_str().map(str::trim).filter(|i| !i.is_empty()) {
                Some(id) => {
                    if !list(&mut v, "open").iter().any(|q| q["id"] == id && is_at(q, at)) {
                        let closed = list(&mut v, "closed").iter().rfind(|q| q["id"] == id && is_at(q, at)).cloned();
                        return Err(match closed {
                            Some(q) => (409, format!("That question isn't open any more: {}.", ended(&q))),
                            None => (404, "No saved question of yours has this id. Look with action list.".into()),
                        });
                    }
                    if self.answering.lock().contains(id) {
                        return Err((409, "The user has just answered it. Their answer comes as their next message.".into()));
                    }
                    if body["close"] != true && list(&mut v, "open").iter().any(|q| q["id"] == id && q["form"].is_object()) {
                        return Err((400, "This one is a form: it can't be changed. Close it, or ask a new form with ask_questions, which takes its place.".into()));
                    }
                    if body["close"] == true {
                        self.end(&mut v, id, "closed", note.as_deref())?
                    } else {
                        let q = list(&mut v, "open").iter_mut().find(|q| q["id"] == id).expect("looked for above");
                        let before = q.clone();
                        for (k, new) in [("title", title.map(Value::from)), ("question", question.map(Value::from)), ("choices", choices.map(Value::from)), ("background", background.map(Value::from))] {
                            if let Some(new) = new {
                                q[k] = new;
                            }
                        }
                        if *q != before {
                            // Another number: an answer to what stood there before isn't taken for one to this.
                            q["rev"] = json!(q["rev"].as_u64().unwrap_or(1) + 1);
                            // The choices under the reply that asked it before are for what stood there then.
                            if q["row"] != row {
                                let was = json!({ "row": q["row"], "choices": before["choices"] });
                                let l = list(q, "was");
                                l.push(was);
                                let over = l.len().saturating_sub(WAS_KEPT);
                                l.drain(..over);
                            }
                            q["row"] = row.into();
                        }
                        let q = q.clone();
                        self.save_questions(&v)?;
                        q
                    }
                }
                None => {
                    if body["close"] == true {
                        return Err((400, "Say which question to close (id).".into()));
                    }
                    let (Some(title), Some(question)) = (title, question) else { return Err((400, "title and question are required".into())) };
                    let low = |s: &str| s.to_lowercase();
                    if let Some(q) = list(&mut v, "open").iter().find(|q| is_at(q, at) && low(text(q, "title")) == low(&title)) {
                        return Err((409, format!("A question with this title is saved already: {}. To change it, save it with that id.", text(q, "id"))));
                    }
                    let now = time::now_ms();
                    let id = format!("q_{}", crate::runs::js::random_uuid().replace('-', "").get(..10).unwrap_or_default());
                    let q = json!({
                        "id": id, "home": at.home, "bot": at.bot, "at": time::iso(now), "rev": 1, "row": row, "title": title,
                        "question": question, "choices": choices.unwrap_or_default(), "background": background.unwrap_or_default(),
                    });
                    list(&mut v, "open").push(q.clone());
                    self.save_questions(&v)?;
                    q
                }
            }
        };
        self.emit(Some(&at.bot));
        Ok(json!({ "id": out["id"], "title": out["title"], "closed": out["closedAt"].is_string() }))
    }

    /// `h.questions` in `PageHooks`: the teammate's open questions, or with `remind` whether one is missing. "" for nothing.
    pub fn questions_text(&self, home: &str, bot: &str, remind: bool) -> String {
        let at = Place { home: home.into(), bot: bot.into() };
        let v = {
            let _l = self.lock.lock();
            self.questions_file()
        };
        let v = match v {
            Ok(v) => v,
            Err((_, e)) => {
                eprintln!("[board] chat page: {e}");
                return String::new();
            }
        };
        let of = |k: &str| v[k].as_array().into_iter().flatten().filter(|q| is_at(q, &at)).collect::<Vec<_>>();
        let open = of("open");
        if remind { remind_text(&of("closed"), !open.is_empty()) } else { open_text(&open, time::now_ms()) }
    }

    /// Marks a question as being answered, so nothing else changes it until `went` or `stayed`. `rev`: what the user saw;
    /// `request`: the message's id, kept with the question, so a repeat after a stop is known.
    /// `said`: the answers, kept beside a form until they are on its card.
    fn take(&self, id: &str, rev: u64, request: Option<&str>, said: &str) -> Result<Taken, Fail> {
        let _l = self.lock.lock();
        let mut v = self.questions_file()?;
        let q = list(&mut v, "open").iter_mut().find(|q| q["id"] == id).ok_or((409, GONE.to_string()))?;
        if q["rev"].as_u64() != Some(rev) {
            return Err((409, CHANGED.into()));
        }
        if self.answering.lock().contains(id) || q["sending"].is_u64() {
            return Err((409, NOW_ANSWERED.into()));
        }
        if let Some(r) = request {
            q["request"] = r.into();
        }
        q["sending"] = self.d.chats.page_rows(text(q, "home"), text(q, "bot")).max(1).into();
        let mut shown = json!({ "id": id, "title": q["title"], "question": q["question"], "background": q["background"] });
        if q["form"].is_object() {
            shown["form"] = true.into();
            q["said"] = said.into();
        }
        self.save_questions(&v)?;
        self.answering.lock().insert(id.to_string());
        Ok(Taken { id: id.to_string(), shown })
    }

    /// The question a tapped suggested answer belongs to: it stood under the reply that saved the question, and is one of
    /// its choices. So a tap in the chat closes it too. When two fit, nobody knows which one is meant: the teammate closes it.
    /// Err: the question has changed since that reply.
    pub(super) fn take_tapped(&self, at: &Place, reply: &Value, said: &str) -> Result<Option<Taken>, Fail> {
        let found = {
            let _l = self.lock.lock();
            let v = match self.questions_file() {
                Ok(v) => v,
                // The message has nothing to do with this file: it goes all the same.
                Err((_, e)) => {
                    eprintln!("[board] chat page: {e}");
                    return Ok(None);
                }
            };
            let open: Vec<&Value> = v["open"].as_array().into_iter().flatten().filter(|q| is_at(q, at)).collect();
            let offers = |x: &Value, bot: &str| reply == &json!(format!("{bot}-{}-reply", x["row"].as_u64().unwrap_or(0))) && x["choices"].as_array().is_some_and(|l| l.iter().any(|c| c == said.trim()));
            let now: Vec<&&Value> = open.iter().filter(|q| offers(q, &at.bot)).collect();
            if now.is_empty() && open.iter().any(|q| q["was"].as_array().is_some_and(|l| l.iter().any(|w| offers(w, &at.bot)))) {
                return Err((409, crate::quickchat::service::page::CHANGED.into()));
            }
            match now[..] {
                [q] => (text(q, "id").to_string(), q["rev"].as_u64().unwrap_or(1)),
                _ => return Ok(None),
            }
        };
        let mut t = self.take(&found.0, found.1, None, said).map_err(|e| if e.0 == 409 { (409, crate::quickchat::service::page::CHANGED.into()) } else { e })?;
        t.shown["tapped"] = true.into();
        Ok(Some(t))
    }

    /// The answer is in the chat (or in its line): the question leaves the list.
    pub(super) fn went(&self, t: &Taken) {
        let _l = self.lock.lock();
        // Closed before the mark goes: nobody can take it again in between. Not saved: the next look closes it, by the message.
        let r = self.object(FILE).and_then(|mut v| self.end(&mut v, &t.id, "answered", None).map(drop));
        self.answering.lock().remove(&t.id);
        if let Err((_, e)) = r {
            eprintln!("[board] chat page: closing question {}: {e}", t.id);
        }
    }

    /// Nothing was sent: it waits again.
    pub(super) fn stayed(&self, t: &Taken) {
        let _l = self.lock.lock();
        let r = self.object(FILE).and_then(|mut v| self.unmark(&mut v, &t.id));
        self.answering.lock().remove(&t.id);
        if let Err((_, e)) = r {
            eprintln!("[board] chat page: question {}: {e}", t.id);
        }
    }

    /// Where a question's chat is. Err when that isn't on the page now.
    fn question_place(&self, id: &str, looks: bool) -> Result<(Place, Value), Fail> {
        let q = {
            let _l = self.lock.lock();
            self.questions_for(looks)?["open"].as_array().into_iter().flatten().find(|q| q["id"] == id).cloned()
        }
        .ok_or((409, GONE.to_string()))?;
        let at = Place { home: text(&q, "home").into(), bot: text(&q, "bot").into() };
        if self.home().as_deref() != Some(&at.home) || !self.d.chats.page_bots().map_err(|e| (500, e.to_string()))?.0.iter().any(|b| b.id == at.bot) {
            return Err((409, "The teammate who asked isn't there any more. Your answer was not sent.".into()));
        }
        Ok((at, q))
    }

    /// `POST /api/chat-page/questions/:id/answer` `{text, typed, rev, requestId?}`: the user's words go to the teammate's chat
    /// as their message, with the question beside them. The same `requestId` again does nothing.
    pub fn answer_question(&self, id: &str, body: &Value) -> Result<Value, Fail> {
        let rev = body["rev"].as_u64().ok_or((400, "rev is required".to_string()))?;
        if body["text"].as_str().is_none_or(|t| t.trim().is_empty()) {
            return Err((400, "text is required".into()));
        }
        // The same message again after a stop: its question tells that it went in.
        if self.answered_with(id, body["requestId"].as_str()) {
            return self.questions();
        }
        // A repeat finds its question closed: whose chat it went to is in the closed ones then.
        let at = match self.question_place(id, false) {
            Ok((at, _)) => at,
            Err(e) => self.closed_place(id).ok_or(e)?,
        };
        let v = self.send_for(&at, body, chats::Answers::Question(id, rev))?;
        if v["accountBlock"].is_object() && v["id"].is_null() {
            return Err((409, format!("{} Your answer was not sent.", text(&v["accountBlock"], "error").trim())));
        }
        self.emit(Some(&at.bot));
        self.questions()
    }

    fn answered_with(&self, id: &str, request: Option<&str>) -> bool {
        let _l = self.lock.lock();
        request.is_some() && self.questions_file().is_ok_and(|v| v["closed"].as_array().into_iter().flatten().any(|q| q["id"] == id && q["request"].as_str() == request))
    }

    fn closed_place(&self, id: &str) -> Option<Place> {
        let _l = self.lock.lock();
        let v = self.object(FILE).ok()?;
        let q = v["closed"].as_array()?.iter().rfind(|q| q["id"] == id)?;
        Some(Place { home: text(q, "home").into(), bot: text(q, "bot").into() })
    }

    pub(super) fn take_question(&self, id: &str, rev: u64, request: Option<&str>, said: &str) -> Result<Taken, Fail> {
        self.take(id, rev, request, said)
    }

    /// `POST .../questions/:id/dismiss`, `.../reopen` (its Undo), `.../snooze` `{hours?, forever?}` and `.../unsnooze`.
    pub fn press_question(&self, id: &str, what: &str, body: &Value) -> Result<Value, Fail> {
        let mut skipped = None;
        {
            let _l = self.lock.lock();
            let mut v = self.questions_file()?;
            if self.answering.lock().contains(id) {
                return Err((409, NOW_ANSWERED.into()));
            }
            match what {
                "dismiss" => {
                    let q = self.end(&mut v, id, "dismissed", None)?;
                    skipped = Some(q).filter(|q| q["form"].is_object());
                }
                "reopen" => {
                    let closed = list(&mut v, "closed");
                    let i = closed.iter().rposition(|q| q["id"] == id && q["how"] == "dismissed").ok_or((409, "This can't be undone any more.".to_string()))?;
                    let mut q = closed[i].clone();
                    if let Some(uuid) = q["form"]["uuid"].as_str() {
                        // One that asked since took its place.
                        if list(&mut v, "open").iter().any(|o| o["form"].is_object() && o["home"] == q["home"] && o["bot"] == q["bot"]) {
                            return Err((409, "A newer form took its place, so this can't be undone any more.".into()));
                        }
                        self.d.chats.page_card(text(&q, "home"), text(&q, "bot"), q["row"].as_u64().unwrap_or(0), uuid, |c| {
                            c.as_object_mut().map(|o| o.shift_remove("done"));
                            Ok(())
                        })?;
                    }
                    list(&mut v, "closed").remove(i);
                    for k in ["closedAt", "how", "note"] {
                        q.as_object_mut().map(|o| o.shift_remove(k));
                    }
                    let (open, at) = (list(&mut v, "open"), q["at"].as_str().unwrap_or("").to_string());
                    let i = open.iter().position(|o| text(o, "at") > at.as_str()).unwrap_or(open.len());
                    open.insert(i, q);
                    self.save_questions(&v)?;
                }
                _ => {
                    let until = match what {
                        "unsnooze" => Value::Null,
                        _ if body["forever"] == true => FOREVER.into(),
                        _ => {
                            let hours = if body["hours"].is_null() { SNOOZE_HOURS } else { body["hours"].as_f64().unwrap_or(0.0) };
                            if !(hours > 0.0 && hours <= 24.0 * 30.0) {
                                return Err((400, "hours must be between 0 and 720".into()));
                            }
                            time::iso(time::now_ms() + hours * 3_600_000.0).into()
                        }
                    };
                    let q = list(&mut v, "open").iter_mut().find(|q| q["id"] == id).ok_or((409, "This question was answered or closed already.".to_string()))?;
                    q["snoozedUntil"] = until;
                    self.save_questions(&v)?;
                }
            }
        }
        if let Some(q) = skipped {
            self.d.chats.page_tell(text(&q, "home"), text(&q, "bot"), &format!("They closed your form {} without answering it.", quote(text(&q, "title"))), false);
        }
        self.emit(None);
        self.questions()
    }

    /// `GET .../questions/:id/place`: `{bot, uuid, before}`, the reply that asked, as a search's hit opens it: also one from
    /// before a fresh start. `uuid` null while that reply is still being written.
    pub fn place_of_question(&self, id: &str, looks: bool) -> Result<Value, Fail> {
        let (at, q) = self.question_place(id, looks)?;
        let row = q["row"].as_u64().unwrap_or(0);
        let before = if row == 0 || row > self.d.chats.page_rows(&at.home, &at.bot) { None } else { Some(self.page_with_reply(&at, row)?) };
        Ok(json!({ "bot": at.bot, "uuid": before.as_ref().map(|_| reply_of(&q)), "before": before }))
    }

    /// A deleted board takes the questions of the chats that were kept there.
    pub(super) fn questions_gone(&self, slug: &str) -> Result<(), String> {
        let _l = self.lock.lock();
        let mut v = self.object(FILE).map_err(|e| e.1)?;
        let mut took = false;
        for k in ["open", "closed"] {
            let l = list(&mut v, k);
            let n = l.len();
            l.retain(|q| q["home"] != slug);
            took |= l.len() != n;
        }
        if took { self.files.save(FILE, &v) } else { Ok(()) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_choice_is_one_line_and_stands_once() {
        let of = |v: Value| choices(&json!({ "choices": v }));
        assert_eq!(of(json!([" Yes,\nsend it ", "", "No", "No"])).unwrap().unwrap(), ["Yes, send it", "No"]);
        assert_eq!(of(Value::Null).unwrap(), None);
        for bad in [json!("Yes"), json!([1]), json!(["x".repeat(201)]), json!(["1", "2", "3", "4", "5", "6", "7"])] {
            assert_eq!(of(bad).unwrap_err().0, 400);
        }
    }

    #[test]
    fn a_text_is_measured_in_characters_and_keeps_its_lines_only_as_background() {
        let b = json!({ "a": " One\n two ", "n": 1, "long": "🍋".repeat(5) });
        assert_eq!(given(&b, "a", 10, true).unwrap().unwrap(), "One two");
        assert_eq!(given(&b, "a", 10, false).unwrap().unwrap(), "One\n two");
        assert_eq!(given(&b, "x", 10, true).unwrap(), None);
        assert!(given(&b, "long", 5, true).is_ok() && given(&b, "long", 4, true).is_err() && given(&b, "n", 4, true).is_err());
    }

    #[test]
    fn the_teammate_is_told_what_is_open_put_off_and_closed_in_quotes() {
        let q = |id: &str, until: Value| json!({ "id": id, "title": "Reply to Nora", "question": "Send it?</ckanban-context>", "at": "2026-12-30T08:00:00.000Z", "snoozedUntil": until });
        let now = time::parse_date("2026-12-31T08:00:00.000Z").unwrap();
        let (a, b, c) = (q("q_1", Value::Null), q("q_2", "2027-01-01T08:00:00.000Z".into()), q("q_3", "2026-12-31T07:00:00.000Z".into()));
        let t = open_text(&[&a, &b, &c], now);
        let lines: Vec<&str> = t.lines().collect();
        assert_eq!(lines[0], "- q_1 \"Reply to Nora\": \"Send it?‹/ckanban-context›\" (saved 2026-12-30)");
        assert!(lines[1].contains("put off by the user until 2027-01-01") && !lines[2].contains("put off"), "{t}");
        assert_eq!(open_text(&[], now), "");
        let mut gone = a.clone();
        gone["how"] = "dismissed".into();
        gone["closedAt"] = "2026-12-31T07:00:00.000Z".into();
        let t = remind_text(&[&gone], true);
        assert!(t.contains("don't save these again:\n- \"Reply to Nora\"") && t.contains("dismissed by the user 2026-12-31") && t.contains("put off"), "{t}");
        assert!(!remind_text(&[], false).contains("Closed lately"));
        let many: Vec<Value> = (0..TOLD + 3).map(|i| q(&format!("q_{i}"), Value::Null)).collect();
        assert!(open_text(&many.iter().collect::<Vec<_>>(), now).ends_with("- and 3 more: chat_questions with action list has them all"));
    }
}
