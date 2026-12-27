//! Suggested work: at most three of the ideas runs leave behind, each checked, at the top of a board's Backlog with Start
//! and Not now (`contracts/api.md`, "Suggested work").
//!
//! A step of the night after Dreaming's normal work (`night.rs`), for the boards it is switched on for:
//! 1. `gather`: the open ideas written since the last night, from cards and tasks alike, and the good ones kept from before.
//! 2. An AI picks a few by their titles.
//! 3. An AI checks those in the project and the tickets (`lookup.rs`). Each it offers needs a line of the project that shows
//!    it is still true, and the board looks whether that line is really there (`proven`).
//! 4. A second AI tries to show that they are wrong. Only what both let through is offered.
//!
//! An idea that couldn't be checked isn't offered. Nothing is written before all of it is done, so a night that fails starts
//! at the same place the next time. No alert, no count and no message comes from any of this.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::{Arc, LazyLock};

use ckanban_core::time::{day_key, iso, now_ms, value_ms};
use serde_json::{Map, Value, json};

use super::ask::{Marks, RECORDS, pieces};
use super::lookup::{ABOUT, HOW, REPORTS};
use super::night::{Bad, Desk, LOOK_MAX, Took};
use super::read::{clip, one_line};
use super::store::{DAY_MS, list, s};
use super::{Dreaming, Fail};
use crate::extras::learn::{PLAIN, json_object};
use crate::index::ticket::Tk;
use crate::runloop::ideas;

/// What shows at a time.
pub const SHOWN: usize = 3;
/// Titles one night reads, the newest first: older ones are left out for good.
const TITLES: usize = 400;
/// Ideas checked in one night, beside the ones shown now.
const CHECKED: usize = 8;
/// Good ideas kept for a later night, and how long.
const KEPT: usize = 25;
const KEPT_DAYS: f64 = 30.0;
/// One nobody answered makes room after this long, and counts as not started.
const SHOWN_DAYS: f64 = 7.0;
/// How long Undo may take back a started card.
const UNDO_MS: f64 = 2.0 * 60_000.0;
/// Offers remembered: for the count, for Undo, and so that nothing comes twice.
const LOG: usize = 500;
/// Rounds of look-ups of the check and of the second look.
const CHECK_LOOKS: usize = 6;
const DOUBT_LOOKS: usize = 5;

/// An open idea on its ticket.
#[derive(Clone, Debug, PartialEq)]
struct Idea {
    id: String,
    at: String,
    title: String,
    why: String,
    ticket: String,
    from: String,
    /// What an earlier night found.
    note: String,
    /// It is on the board now.
    shown: bool,
}

impl Idea {
    fn from_saved(v: &Value, shown: bool) -> Idea {
        let t = |k: &str| s(v, k).to_string();
        // A shown one has the board's own words as its title; the idea's stay beside them.
        let title = if v["idea"].is_string() { t("idea") } else { t("title") };
        Idea { id: t("id"), at: t("ideaAt"), title, why: t("ideaWhy"), ticket: t("ticketId"), from: t("ticketTitle"), note: t("note"), shown }
    }
    fn save(&self) -> Value {
        json!({ "id": self.id, "ideaAt": self.at, "title": self.title, "ideaWhy": self.why, "ticketId": self.ticket, "ticketTitle": self.from })
    }
}

/// What one night starts from.
struct Start {
    new: Vec<Idea>,
    waiting: Vec<Idea>,
    shown: Vec<Idea>,
    /// Titles: what the user turned down or let pass, what they started, and what shows now.
    no: Vec<String>,
    started: Vec<String>,
    /// The project's version the last night checked.
    version: String,
}

fn name(slug: &str) -> String {
    format!("suggest/{slug}.json")
}

fn answer_of<'a>(t: &'a Tk, id: &str) -> Option<&'a str> {
    t.get("ideaCards")?.get(id).filter(|c| c.is_object()).map(|c| s(c, "state"))
}

/// What is worth a person's time.
const WORTH: &str = "Worth it: in ordinary use something goes wrong, gets lost, stays hidden when it is needed, says what isn't so about what the person will do next, or costs them waiting, searching or the same steps again; and who uses this most days would be glad to have it gone. Either somebody met it, or ordinary steps with a part that is used often lead there by themselves: then name those steps. Not worth it, however true: looks, a small jump, spacing; what only an AI reads; an extra way to do what is easy already; what needs odd timing, two faults at once, an unusual screen or a part hardly anyone uses; what was left like this on purpose.";

static PICK: LazyLock<String> = LazyLock::new(|| {
    format!(
        "You look after the ideas of a board where AI teammates work on a person's tickets. While they work they write down changes they noticed and left alone, because their ticket didn't ask for them. Most of these ideas are never worth the person's time. You pick the few that may be. {RECORDS}

You get titles: NEW ideas (n1, n2...), and KEPT ones (k1, k2...) with what an earlier night found. You also get what the person STARTED, what they SAID NO to or let pass, and what is ON THE BOARD now.

Pick at most {CHECKED}, the best first. Each is then checked in the project, which costs time. {WORTH} You can't tell all that from a title, so when in doubt pick it: the check finds out. Leave out upkeep of tests, renames and tidying up code too. \"Wrote\", under some, is what another ticket's report says about it since: leave out what that says was built, taken up or decided against. Never pick what is the same as something they said no to or that is on the board, however it is worded; something close to a thing they said no to comes last. Of several that say the same pick the newest. Picking nothing is a good answer.

Answer with JSON only, no other text:
{{\"pick\":[\"n3\",\"k1\"]}}"
    )
});

static CHECK: LazyLock<String> = LazyLock::new(|| {
    format!(
        "You check ideas before a person sees them. AI teammates wrote them down while they worked on something else. Many are no longer true: another ticket has built them since, or they were never right. The strongest ideas are the ones most often built already. So believe nothing you haven't seen in the project. {RECORDS}

{HOW}
{REPORTS}

For each idea (c1, c2...): look in the project for the place it is about, with the names it uses and with the words a user would see there, and read enough around it to be sure. Look for tickets that did it, are open for it or turned it down. \"Other tickets wrote\", under some ideas, has lines from reports that may be about the same thing; look for more yourself. Many ideas were weighed there already: when one was decided against, that stands and it is \"no\", unless you saw that the reason given no longer holds. When you can't find out, it is \"no\".
\"is\" is one of:
- \"offer\": it is still true, you saw the line that shows it, nothing open or done covers it, nobody decided against it, and it is worth it by the measure below.
- \"later\": still true and worth it once more people meet it, but not yet.
- \"done\": it is built, or a ticket for it is open.
- \"no\": it isn't true, can't be told, is the same as another one, or isn't worth their time.
One marked ON THE BOARD shows there now: say again what it is, by the same measure.
The measure: {WORTH} Offering nothing is a good answer.

With \"offer\" goes:
- \"title\": what will be better, in plain words a person who doesn't write code understands, under 80 characters, without names from the code.
- \"why\": one plain sentence of at most 160 characters: what goes wrong or is missing today, and when they would meet it. Only what you saw or what the idea says it measured.
- \"size\": \"Small\" (a change in one place), \"Medium\" or \"Large\" (many places, or a new part).
- \"met\": one sentence: who met it and when, or the ordinary steps that lead there. Only what you saw or what the idea or a report says; when you have to guess, it isn't an offer.
- \"proof\": 1 to 3 of {{\"path\":\"...\",\"quote\":\"one whole line, copied letter for letter from what you looked up\"}} that show it is still so. In a project without files that tell, {{\"ticket\":\"t_...\",\"quote\":\"...\"}}.
\"note\", always: one or two sentences for whoever does the work or checks it next: what you found, and in which files.

Answer in the end with JSON only, no other text, the best first and every idea in it:
{{\"ideas\":[{{\"id\":\"c1\",\"is\":\"offer\",\"title\":\"...\",\"why\":\"...\",\"size\":\"Small\",\"met\":\"...\",\"proof\":[{{\"path\":\"...\",\"quote\":\"...\"}}],\"note\":\"...\"}}]}}

{PLAIN}"
    )
});

static DOUBT: LazyLock<String> = LazyLock::new(|| {
    format!(
        "You are the last check before a person sees suggested work. Somebody else says each of these ideas (c1, c2...) is still true and worth doing. Try to show that they are wrong. {RECORDS}

{HOW}
{REPORTS}

For each: look for the same thing under other names, in the parts the project uses today, in its history and among the tickets, done and open. Read around the quoted line: it may be handled a few lines on or somewhere else, or never happen in use. Look in the reports whether somebody weighed it before and decided against it: then it is false, unless the reason given no longer holds. Then test what \"Met\" claims, and weigh the idea again yourself. {WORTH} When it would only be nice to have, it is false. That nobody reported it yet doesn't make it false when the steps are ordinary ones and lead there. Ask too whether the title and the why say only what is so.
\"ok\" is true only when you looked and still believe all of it. When you can't tell, it is false.
\"why\": one plain sentence.

Answer in the end with JSON only, no other text, with every idea in it:
{{\"ideas\":[{{\"id\":\"c1\",\"ok\":false,\"why\":\"...\"}}]}}"
    )
});

fn titles(l: &[String]) -> String {
    if l.is_empty() { "(none)".into() } else { l.iter().map(|t| format!("- {}\n", clip(&one_line(t), 140))).collect() }
}

fn pick_prompt(x: &Start, said: &Said) -> String {
    let m = Marks::new();
    let line = |c: char, i: usize, x: &Idea, more: String| format!("[{c}{}] {} {} (from \"{}\"){more}\n", i + 1, x.at.get(..10).unwrap_or(""), clip(&one_line(&x.title), 160), clip(&one_line(&x.from), 70));
    let new: String = x.new.iter().enumerate().map(|(i, x)| line('n', i, x, said.get(&x.id).filter(|t| !t.is_empty()).map_or(String::new(), |t| format!("\n    Wrote: {}", clip(&one_line(t), 320))))).collect();
    let kept: String = x.waiting.iter().enumerate().map(|(i, x)| line('k', i, x, format!(": {}", clip(&one_line(&x.note), 240)))).collect();
    let shown: Vec<String> = x.shown.iter().map(|x| x.title.clone()).collect();
    let part = |name: &str, t: String| format!("{name}:\n{}\n", m.around(if t.is_empty() { "(none)" } else { &t }));
    format!("{}{}{}{}{}", part("STARTED", titles(&x.started)), part("SAID NO", titles(&x.no)), part("ON THE BOARD", titles(&shown)), part("KEPT", kept), part("NEW", new))
}

/// The ideas an answer picked, in its order.
fn picked(answer: &str, x: &Start) -> Option<Vec<Idea>> {
    let v = json_object(answer).filter(|v| v["pick"].is_array())?;
    let mut out: Vec<Idea> = Vec::new();
    for id in list(&v, "pick").iter().filter_map(Value::as_str) {
        let at = |c: char, l: &[Idea]| l.get(id.strip_prefix(c)?.parse::<usize>().ok()?.checked_sub(1)?).cloned();
        if let Some(i) = at('n', &x.new).or_else(|| at('k', &x.waiting)).filter(|i| !out.contains(i)) {
            out.push(i);
        }
    }
    out.truncate(CHECKED);
    Some(out)
}

/// What other tickets wrote about an idea, by its id (`written_about`).
type Said = HashMap<String, String>;

fn said_of(said: &Said, id: &str) -> String {
    said.get(id).filter(|t| !t.is_empty()).map_or(String::new(), |t| format!("Other tickets wrote:\n{t}"))
}

fn check_prompt(board: &str, x: &Start, l: &[Idea], said: &Said) -> String {
    let m = Marks::new();
    let mut out = format!("Board: {board}. Today is {}.\n\nThe person SAID NO to these or let them pass:\n{}\nIDEAS\n", day_key(now_ms()), m.around(&titles(&x.no)));
    for (i, x) in l.iter().enumerate() {
        let mut t = format!("{}\n{}\n", x.title, if x.why.trim().is_empty() { "(no reason given)" } else { x.why.trim() });
        if !x.note.is_empty() {
            t += &format!("An earlier night found: {}\n", x.note);
        }
        out += &format!("\n### c{}{}\nWritten on {} by a run of {} \"{}\":\n{}", i + 1, if x.shown { " ON THE BOARD" } else { "" }, x.at.get(..10).unwrap_or("?"), x.ticket, clip(&one_line(&x.from), 100), m.around(&format!("{}\n{}", clip(&t, 2_500), said_of(said, &x.id))));
    }
    out
}

/// What the check said about one idea.
#[derive(Clone, Debug, Default)]
struct Found {
    is: String,
    title: String,
    why: String,
    size: String,
    /// What shows that the person meets it.
    met: String,
    proof: Vec<Value>,
    note: String,
}

/// By place in the list that was asked about, the best first. An idea it left out is not there.
fn checked(answer: &str, n: usize) -> Option<Vec<(usize, Found)>> {
    let v = json_object(answer).filter(|v| v["ideas"].is_array())?;
    let mut out: Vec<(usize, Found)> = Vec::new();
    for x in list(&v, "ideas") {
        let Some(i) = s(x, "id").strip_prefix('c').and_then(|i| i.parse::<usize>().ok()?.checked_sub(1)).filter(|i| *i < n && !out.iter().any(|o| o.0 == *i)) else { continue };
        let t = |k: &str, max: usize| clip(&one_line(s(x, k)), max);
        let size = ["Small", "Medium", "Large"].into_iter().find(|z| s(x, "size").eq_ignore_ascii_case(z)).unwrap_or("");
        out.push((i, Found { is: s(x, "is").to_lowercase(), title: t("title", 110), why: t("why", 220), size: size.into(), met: t("met", 400), proof: list(x, "proof").iter().take(3).cloned().collect(), note: t("note", 700) }));
    }
    Some(out)
}

fn doubt_prompt(board: &str, l: &[(Idea, Found)], said: &Said) -> String {
    let m = Marks::new();
    let mut out = format!("Board: {board}. Today is {}.\n\nIDEAS\n", day_key(now_ms()));
    for (i, (x, f)) in l.iter().enumerate() {
        let proof: String = f.proof.iter().map(|p| format!("{}: {}\n", if p["path"].is_string() { s(p, "path") } else { s(p, "ticket") }, clip(&one_line(s(p, "quote")), 300))).collect();
        let t = format!("Title: {}\nWhy: {}\nSize: {}\nMet: {}\nFound: {}\nLines that should show it:\n{proof}The idea as it was written on {}: {}\n{}", f.title, f.why, f.size, f.met, f.note, x.at.get(..10).unwrap_or("?"), x.title, clip(&x.why, 1_500)) + "\n" + &said_of(said, &x.id);
        out += &format!("\n### c{}\n{}", i + 1, m.around(&t));
    }
    out
}

fn doubts(answer: &str, n: usize) -> Option<Vec<bool>> {
    let v = json_object(answer).filter(|v| v["ideas"].is_array())?;
    // One it said nothing about, or two things about, isn't let through.
    Some((1..=n).map(|i| { let l: Vec<&Value> = list(&v, "ideas").iter().filter(|x| s(x, "id") == format!("c{i}")).collect(); !l.is_empty() && l.iter().all(|x| x["ok"] == true) }).collect())
}

/// Text without its spacing, to compare a quote with a file.
fn tight(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A quoted line without what a look-up puts around it: its number (and path) before it, and the mark of a cut after it.
fn line_of(quote: &str) -> String {
    static BEFORE: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^(?:[^\s:]+:)?[0-9]+: ").expect("before"));
    let q = tight(quote);
    BEFORE.replace(&q, "").trim_end_matches('…').trim().to_string()
}

/// How many were offered and answered, for the menu. Ones that were taken away because they were done meanwhile don't count.
fn counts(state: &Value) -> (usize, usize, Value) {
    let l: Vec<&Value> = list(state, "log").iter().filter(|x| s(x, "answer") != "gone").collect();
    (l.iter().filter(|x| s(x, "answer") == "started").count(), l.len(), l.first().map_or(Value::Null, |x| x["at"].clone()))
}

fn put_answer(state: &mut Value, id: &str, answer: Value) {
    if let Some(x) = state["log"].as_array_mut().and_then(|l| l.iter_mut().rev().find(|x| s(x, "id") == id)) {
        x["answeredAt"] = if answer.is_null() { Value::Null } else { iso(now_ms()).into() };
        x["answer"] = answer;
    }
}

fn drop_shown(state: &mut Value, id: &str) -> Option<Value> {
    let l = state["shown"].as_array_mut()?;
    l.iter().position(|x| s(x, "id") == id).map(|i| l.remove(i))
}

/// The card's text: the reason, what the check found, and where the idea came from.
fn card_body(x: &Value) -> String {
    let mut out = format!("## Goal\n{}\n", s(x, "why"));
    let mut part = |name: &str, t: &str| {
        if !t.trim().is_empty() {
            out += &format!("\n## {name}\n{}\n", t.trim());
        }
    };
    let idea = s(x, "idea");
    part("The idea", &format!("{}{}{}", if idea == s(x, "title") { "" } else { idea }, if idea == s(x, "title") { "" } else { "\n\n" }, s(x, "ideaWhy")));
    let size = if s(x, "size").is_empty() { String::new() } else { format!("Size: {}. ", s(x, "size")) };
    part("What the check found", &format!("{size}Checked on {}. {}", day_key(value_ms(x.get("at")).unwrap_or(0.0)), s(x, "note")));
    out + &format!("\n{}\n", ideas::ticket_body("", s(x, "ticketId"), s(x, "ticketTitle")))
}

impl Dreaming {
    /// `{version, until, shown, waiting, log}`; empty when there is no file.
    fn suggestions(&self, slug: &str) -> Result<Value, String> {
        let mut v = self.files.load(&name(slug))?;
        if !v.is_object() {
            v = json!({});
        }
        for k in ["shown", "waiting", "log"] {
            if !v[k].is_array() {
                v[k] = json!([]);
            }
        }
        Ok(v)
    }

    fn save_suggestions(&self, slug: &str, v: &Value) -> Result<(), String> {
        self.files.save(&name(slug), v)?;
        self.watch(slug, v);
        Ok(())
    }

    /// Notes whose tickets the shown ideas sit on, so that an answer given there takes them off the board everywhere.
    fn watch(&self, slug: &str, state: &Value) {
        self.watched.lock().insert(slug.to_string(), list(state, "shown").iter().map(|x| s(x, "ticketId").to_string()).collect());
    }

    fn told(&self, slug: &str) {
        self.d.core.bus.emit_json(json!({ "type": "suggestions.updated", "profile": slug }));
    }

    pub(crate) fn watch_answers(self: &Arc<Self>) {
        for (slug, _) in self.boards() {
            if let Ok(v) = self.suggestions(&slug) {
                self.watch(&slug, &v);
            }
        }
        let me = Arc::downgrade(self);
        // Called while the board's tickets are locked: only a look in a small map.
        self.d.core.tickets.on_written(move |slug, id| {
            if let Some(d) = me.upgrade()
                && d.watched.lock().get(slug).is_some_and(|l| l.contains(id))
            {
                d.told(slug);
            }
        });
    }

    fn suggests(&self, slug: &str) -> bool {
        self.files.settings().is_ok_and(|set| set["suggest"][slug].is_string())
    }

    /// What became of a shown idea on its own ticket: None while it is open there, else the answer for the log.
    fn answered_there(&self, slug: &str, x: &Value) -> Option<&'static str> {
        let Some(t) = self.d.core.index.ticket(slug, s(x, "ticketId")) else { return Some("gone") };
        match answer_of(&t, s(x, "id"))? {
            "dismissed" => Some("no"),
            _ => Some("started"),
        }
    }

    /// `GET /api/dreaming/suggestions/:slug` (blocking): one small file, and each shown idea's own ticket.
    pub fn suggested(&self, slug: &str) -> Result<Value, Fail> {
        if !self.boards().iter().any(|b| b.0 == slug) {
            return Err((404, "That board is gone.".into()));
        }
        let on = self.suggests(slug);
        let state = self.suggestions(slug).map_err(|e| (500, e))?;
        let open = list(&state, "shown").iter().filter(|x| on && self.answered_there(slug, x).is_none());
        let items: Vec<Value> = open.map(|x| json!({
            "id": x["id"], "title": x["title"], "why": x["why"], "size": x["size"], "at": x["at"],
            "from": { "ticketId": x["ticketId"], "title": self.d.core.index.ticket(slug, s(x, "ticketId")).map_or(s(x, "ticketTitle").to_string(), |t| t.title.clone()) },
        })).collect();
        let (started, offered, since) = counts(&state);
        Ok(json!({ "on": on, "items": items, "started": started, "offered": offered, "since": since }))
    }

    /// Marks the idea on its own ticket. `card` None takes the answer away again. Err when it was answered there already.
    fn mark_idea(&self, slug: &str, x: &Value, card: Option<Value>) -> Result<(), Fail> {
        let (ticket, id) = (s(x, "ticketId"), s(x, "id"));
        self.d.core.tickets.update_with(slug, ticket, |meta| {
            let mut map = meta.get("ideaCards").and_then(Value::as_object).cloned().unwrap_or_default();
            match card {
                Some(_) if map.get(id).is_some_and(Value::is_object) => return Err((409, "This idea was already answered on its ticket.".into())),
                Some(c) => drop(map.insert(id.to_string(), c)),
                None => drop(map.shift_remove(id)),
            }
            let mut p = Map::new();
            p.insert("ideaCards".into(), Value::Object(map));
            Ok(p)
        }).map(|_| ())
    }

    /// `POST /api/dreaming/suggestions/:slug/:id/start|no|undo` (blocking): the new `GET` answer, with the card's
    /// `ticketId` for start.
    pub fn answer_suggestion(&self, slug: &str, id: &str, act: &str) -> Result<Value, Fail> {
        // One answer at a time: of two taps, or two devices, the second finds it answered.
        let _a = self.answering.lock();
        let e500 = |e: String| (500, e);
        let state = self.suggestions(slug).map_err(e500)?;
        let card = if act == "undo" { self.take_back(slug, id, &state)? } else { self.give_answer(slug, id, act == "start", &state)? };
        self.told(slug);
        let mut out = self.suggested(slug)?;
        out["ticketId"] = card;
        Ok(out)
    }

    fn give_answer(&self, slug: &str, id: &str, start: bool, state: &Value) -> Result<Value, Fail> {
        let x = list(state, "shown").iter().find(|x| s(x, "id") == id).ok_or((409, "This suggestion was already answered.".to_string()))?;
        if self.answered_there(slug, x).is_some() {
            return Err((409, "This idea was already answered on its ticket.".into()));
        }
        let mut card = Value::Null;
        if start {
            let mut input = Map::new();
            for (k, v) in [("title", s(x, "title")), ("body", card_body(x).as_str()), ("status", "planning"), ("mode", "interview"), ("madeFrom", s(x, "ticketId"))] {
                input.insert(k.into(), v.into());
            }
            input.insert("tags".into(), json!(["suggested"]));
            let made = self.d.core.tickets.create(slug, input)?;
            self.d.core.tickets.note(slug, &made.id, &format!("Started from Suggested work: an idea a run of {} (\"{}\") left alone.", s(x, "ticketId"), s(x, "ticketTitle")));
            card = made.id.clone().into();
        }
        let answer = if start { json!({ "state": "ticket", "at": iso(now_ms()), "ticketId": card }) } else { json!({ "state": "dismissed", "at": iso(now_ms()) }) };
        // Answered on its ticket in this very moment: that answer stays, and so does the card.
        if let Err((status, e)) = self.mark_idea(slug, x, Some(answer))
            && status != 409
            && !start
        {
            return Err((status, e));
        }
        let _l = self.lock.lock();
        let mut state = self.suggestions(slug).map_err(|e| (500, e))?;
        let item = drop_shown(&mut state, id);
        put_answer(&mut state, id, if start { "started" } else { "no" }.into());
        if let Some(l) = state["log"].as_array_mut().and_then(|l| l.iter_mut().rev().find(|l| s(l, "id") == id)) {
            l["card"] = card.clone();
            // For Undo, until the next night.
            l["item"] = item.unwrap_or(Value::Null);
        }
        self.save_suggestions(slug, &state).map_err(|e| (500, e))?;
        Ok(card)
    }

    fn take_back(&self, slug: &str, id: &str, state: &Value) -> Result<Value, Fail> {
        let late = || (409, "This can't be undone any more.".to_string());
        let l = list(state, "log").iter().rev().find(|l| s(l, "id") == id && l["item"].is_object()).ok_or_else(late)?;
        if let Some(card) = l["card"].as_str()
            && let Some(t) = self.d.core.index.ticket(slug, card)
        {
            // Work or words of the user on the card are never thrown away with it: only a card nobody can have used yet.
            let young = value_ms(Some(&Value::from(t.created_at.as_str()))).is_some_and(|at| now_ms() - at < UNDO_MS);
            if t.status != "planning" || !young {
                return Err((409, "The card is in use already. Delete it there if you don't want it.".into()));
            }
            self.d.core.tickets.delete(slug, card)?;
        }
        match self.mark_idea(slug, &l["item"], None) {
            // Its ticket was deleted meanwhile: there is nothing to put back.
            Err((404, _)) => return Err(late()),
            r => r?,
        }
        let _l = self.lock.lock();
        let mut state = self.suggestions(slug).map_err(|e| (500, e))?;
        let item = state["log"].as_array_mut().and_then(|l| l.iter_mut().rev().find(|l| s(l, "id") == id)).map(|l| {
            l["card"] = Value::Null;
            l["item"].take()
        });
        put_answer(&mut state, id, Value::Null);
        if let (Some(i), Some(l)) = (item.filter(Value::is_object), state["shown"].as_array_mut()) {
            l.insert(0, i);
        }
        self.save_suggestions(slug, &state).map_err(|e| (500, e))?;
        Ok(Value::Null)
    }

    // ---- the night ----

    /// Brings the shown ones up to date, and lists what this night can choose from. Reads the board's listing, no chat or log.
    fn gather_ideas(&self, slug: &str, until: f64) -> Result<Start, String> {
        let _l = self.lock.lock();
        let mut state = self.suggestions(slug)?;
        let before = state.clone();
        for x in list(&before, "shown") {
            let old = value_ms(x.get("at")).is_none_or(|t| now_ms() - t > SHOWN_DAYS * DAY_MS);
            if let Some(answer) = self.answered_there(slug, x).or(old.then_some("passed")) {
                drop_shown(&mut state, s(x, "id"));
                put_answer(&mut state, s(x, "id"), answer.into());
            }
        }
        for x in state["log"].as_array_mut().into_iter().flatten() {
            if let Some(o) = x.as_object_mut() {
                o.shift_remove("item");
            }
        }
        if state != before {
            self.save_suggestions(slug, &state)?;
            self.told(slug);
        }
        let since = s(&state, "until").to_string();
        let end = iso(until);
        let offered: HashSet<&str> = list(&state, "log").iter().map(|x| s(x, "id")).collect();
        let tickets = self.d.core.index.list(slug);
        let (mut new, mut no, mut started) = (Vec::new(), Vec::new(), Vec::new());
        for x in list(&state, "log").iter().rev() {
            let gone = x["card"].as_str().is_some_and(|c| self.d.core.index.ticket(slug, c).is_none());
            match s(x, "answer") {
                // A card the user deleted is a no.
                "started" if gone => no.push(s(x, "title").to_string()),
                "started" => started.push(s(x, "title").to_string()),
                "no" | "passed" => no.push(s(x, "title").to_string()),
                _ => {}
            }
        }
        let mut dismissed: Vec<(&str, &str)> = Vec::new();
        for t in tickets.tickets.iter().filter(|t| !t.corrupt) {
            for i in t.get("ideas").and_then(Value::as_array).into_iter().flatten() {
                match answer_of(t, s(i, "id")) {
                    Some("dismissed") => dismissed.push((s(i, "at"), s(i, "title"))),
                    Some(_) => {}
                    None if s(i, "at") > since.as_str() && s(i, "at") <= end.as_str() && !offered.contains(s(i, "id")) => {
                        new.push(Idea { id: s(i, "id").into(), at: s(i, "at").into(), title: s(i, "title").into(), why: s(i, "why").into(), ticket: t.id.clone(), from: t.title.clone(), note: String::new(), shown: false });
                    }
                    None => {}
                }
            }
        }
        dismissed.sort();
        no.extend(dismissed.iter().rev().map(|d| d.1.to_string()));
        // The same words as something the user said no to, or as an idea in this list already, never reach the AI.
        let mut had: HashSet<String> = no.iter().chain(&started).map(|t| ideas::same_title(t)).collect();
        new.sort_by(|a, b| (&b.at, &a.id).cmp(&(&a.at, &b.id)));
        new.retain(|i| had.insert(ideas::same_title(&i.title)));
        new.truncate(TITLES);
        let oldest = iso(until - KEPT_DAYS * DAY_MS);
        let waiting = list(&state, "waiting").iter().map(|x| Idea::from_saved(x, false)).filter(|i| {
            i.at.as_str() > oldest.as_str() && !offered.contains(i.id.as_str()) && self.d.core.index.ticket(slug, &i.ticket).is_some_and(|t| answer_of(&t, &i.id).is_none())
        }).collect();
        (no.truncate(60), started.truncate(30));
        Ok(Start { new, waiting, shown: list(&state, "shown").iter().map(|x| Idea::from_saved(x, true)).collect(), no, started, version: s(&state, "version").into() })
    }

    /// Whether one of the lines that should show it is really there. A project with files needs one of its files.
    fn proven(&self, desk: &Desk, f: &Found) -> bool {
        f.proof.iter().any(|p| {
            let quote = line_of(s(p, "quote"));
            if quote.chars().count() < 8 {
                return false;
            }
            if p["path"].is_string() {
                return desk.place.text(&*self.d.mask_files, s(p, "path")).is_ok_and(|t| tight(&t).contains(&quote));
            }
            desk.place.version().is_none()
                && self.d.core.index.ticket(&desk.board, s(p, "ticket")).is_some_and(|t| {
                    let said: String = self.d.core.tickets.comments(&desk.board, &t.id).iter().map(|c| format!(" {}", s(c, "text"))).collect();
                    tight(&(self.d.mask_files)(&format!("{} {}{said}", t.title, t.body))).contains(&quote)
                })
        })
    }

    /// What other tickets wrote about these ideas. A read that hangs is left behind, as for a look-up: the rest of the
    /// night then looks nothing up, so nothing is offered. `named`: the one nearest line that names the idea's ticket.
    async fn said(self: &Arc<Self>, desk: &Arc<Desk>, l: &[Idea], named: bool) -> Result<Said, Bad> {
        let about: Vec<(String, String, String)> = l.iter().map(|i| (i.ticket.clone(), i.at.clone(), format!("{} {}", i.title, i.why))).collect();
        let b = desk.board.clone();
        let wrote = match tokio::time::timeout(LOOK_MAX, self.off(move |d| Ok(d.written_about(&b, &about, named, if named { 1 } else { ABOUT })))).await {
            Ok(r) => r?,
            Err(_) => {
                desk.stuck.store(true, Ordering::Relaxed);
                Vec::new()
            }
        };
        Ok(l.iter().map(|i| i.id.clone()).zip(wrote).collect())
    }

    /// One board's step of the night: how many new ones it put on the board.
    pub(super) async fn suggest(self: &Arc<Self>, slug: &str, until: f64, night: (&str, &str), took: &mut Took) -> Result<usize, Bad> {
        let b = slug.to_string();
        let start = self.off(move |d| d.gather_ideas(&b, until)).await?;
        let free = SHOWN.saturating_sub(start.shown.len());
        if start.new.is_empty() && start.shown.is_empty() && start.waiting.is_empty() {
            let b = slug.to_string();
            self.off(move |d| d.keep(&b, until, None, &[], &[], &[])).await?;
            return Ok(0);
        }
        let b = slug.to_string();
        let desk = Arc::new(self.off(move |d| Ok(Desk { reports: true, ..d.desk(&b) })).await?);
        let version = desk.place.version().map(str::to_string);
        let took = parking_lot::Mutex::new(took);
        let mut answers = Map::new();
        let mut pick = Vec::new();
        if !start.new.is_empty() || (free > 0 && !start.waiting.is_empty()) {
            let said = self.said(&desk, &start.new, true).await?;
            let (l, text) = self.ask(&desk, &PICK, &pick_prompt(&start, &said), 0, &took, |t| picked(t, &start)).await?;
            answers.insert("pick".into(), text.into());
            pick = l;
        }
        // What shows is looked at again once the project has changed: it may be built by now.
        let again = !start.shown.is_empty() && (version.is_none() || version.as_deref() != Some(start.version.as_str()));
        let mut l: Vec<Idea> = if again { start.shown.clone() } else { Vec::new() };
        // Nothing can come in while the board is full: the best picks wait for a free place, checked only then.
        let (later, now) = if free == 0 { (std::mem::take(&mut pick), Vec::new()) } else { (Vec::new(), pick) };
        l.extend(now);
        let said = self.said(&desk, &l, false).await?;
        let mut found: Vec<(Idea, Found)> = Vec::new();
        if !l.is_empty() {
            // One call, or a few when it is too much for one.
            for r in pieces(l.len(), &|r| check_prompt(slug, &start, &l[r], &said).len()) {
                let (v, text) = self.ask(&desk, &CHECK, &check_prompt(slug, &start, &l[r.clone()], &said), CHECK_LOOKS, &took, |t| checked(t, r.len())).await?;
                found.extend(v.into_iter().map(|(i, f)| (l[r.start + i].clone(), f)));
                answers.insert("check".into(), format!("{}{text}\n", answers.get("check").and_then(Value::as_str).unwrap_or("")).into());
            }
        }
        // What the board can tell by itself: an offer needs all its parts, and its line has to be there.
        let d2 = desk.clone();
        let found = self.off(move |d| {
            Ok(found.into_iter().map(|(i, mut f)| {
                if f.is == "offer" && (f.title.is_empty() || f.why.is_empty() || f.size.is_empty() || f.met.is_empty() || !d.proven(&d2, &f)) {
                    f.is = "unproven".into();
                }
                (i, f)
            }).collect::<Vec<_>>())
        }).await?;
        let (offers, rest): (Vec<_>, Vec<_>) = found.into_iter().partition(|(_, f)| f.is == "offer");
        let mut sure = vec![false; offers.len()];
        if !offers.is_empty() {
            let (v, text) = self.ask(&desk, &DOUBT, &doubt_prompt(slug, &offers, &said), DOUBT_LOOKS, &took, |t| doubts(t, offers.len())).await?;
            answers.insert("doubt".into(), text.into());
            sure = v;
        }
        let offers: Vec<((Idea, Found), bool)> = offers.into_iter().zip(sure).collect();
        let part = json!({
            "board": slug, "suggest": true, "until": iso(until), "new": start.new.len(), "kept": start.waiting.len(),
            "checked": l.iter().map(|i| json!({ "id": i.id, "title": i.title, "is": offers.iter().find(|o| o.0.0.id == i.id).map(|o| if o.1 { "offer" } else { "doubted" }).or_else(|| rest.iter().find(|r| r.0.id == i.id).map(|r| r.1.is.as_str())) })).collect::<Vec<_>>(),
            "lookedUp": std::mem::take(&mut took.lock().looked), "answers": answers,
        });
        // Shown ones the check left out stay as they are; ones it didn't let through go.
        let out: Vec<String> = offers.iter().filter(|o| !o.1).map(|o| &o.0.0).chain(rest.iter().map(|r| &r.0)).filter(|i| i.shown).map(|i| i.id.clone()).collect();
        let good: Vec<(Idea, Found)> = offers.into_iter().filter(|o| o.1 && !o.0.0.shown).map(|o| o.0).collect();
        let wait: Vec<Idea> = rest.into_iter().filter(|(i, f)| f.is == "later" && !i.shown).map(|(i, f)| Idea { note: f.note, ..i })
            .chain(later)
            // Kept ones nobody looked at tonight stay kept.
            .chain(start.waiting.iter().filter(|w| !l.contains(w)).cloned()).collect();
        let (b, (date, at)) = (slug.to_string(), (night.0.to_string(), night.1.to_string()));
        let n = self.off(move |d| {
            d.save_answers(&date, &at, part)?;
            d.keep(&b, until, version.or(Some(start.version)), &out, &good, &wait)
        }).await?;
        Ok(n)
    }

    /// Writes down what a night found. The user may have answered meanwhile, so it starts from what is saved now. How many
    /// new ones show.
    fn keep(&self, slug: &str, until: f64, version: Option<String>, out: &[String], good: &[(Idea, Found)], wait: &[Idea]) -> Result<usize, String> {
        let _l = self.lock.lock();
        let mut state = self.suggestions(slug)?;
        let before = state["shown"].clone();
        for id in out {
            if drop_shown(&mut state, id).is_some() {
                put_answer(&mut state, id, "gone".into());
            }
        }
        let now = iso(now_ms());
        let (mut n, mut waiting) = (0, Vec::new());
        for (i, f) in good {
            let mut x = i.save();
            for (k, v) in [("idea", &i.title), ("title", &f.title), ("why", &f.why), ("size", &f.size), ("note", &f.note), ("at", &now)] {
                x[k] = v.as_str().into();
            }
            x["proof"] = f.proof.clone().into();
            if list(&state, "shown").len() >= SHOWN || self.answered_there(slug, &x).is_some() {
                waiting.push(Idea { note: f.note.clone(), ..i.clone() });
                continue;
            }
            let line = json!({ "id": i.id, "ticketId": i.ticket, "title": f.title, "size": f.size, "at": now, "answer": null, "answeredAt": null, "card": null });
            for (k, v) in [("shown", x), ("log", line)] {
                state[k].as_array_mut().expect("suggestions() makes it").push(v);
            }
            n += 1;
        }
        let mut had = HashSet::new();
        let l: Vec<Value> = waiting.iter().chain(wait).filter(|i| had.insert(&i.id)).take(KEPT).map(|i| { let mut x = i.save(); x["note"] = i.note.as_str().into(); x }).collect();
        state["waiting"] = l.into();
        state["until"] = iso(until).into();
        if let Some(v) = version {
            state["version"] = v.into();
        }
        if let Some(l) = state["log"].as_array_mut() {
            let over = l.len().saturating_sub(LOG);
            l.drain(..over);
        }
        self.save_suggestions(slug, &state)?;
        if state["shown"] != before {
            self.told(slug);
        }
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn idea(id: &str, title: &str) -> Idea {
        Idea { id: id.into(), at: "2026-12-20T10:00:00.000Z".into(), title: title.into(), why: "w".into(), ticket: "t_1".into(), from: "From".into(), note: String::new(), shown: false }
    }

    #[test]
    fn a_pick_names_what_was_shown() {
        let x = Start { new: vec![idea("a", "A"), idea("b", "B")], waiting: vec![idea("c", "C")], shown: vec![], no: vec!["Never this".into()], started: vec![], version: String::new() };
        let ids = |t: &str| picked(t, &x).map(|l| l.into_iter().map(|i| i.id).collect::<Vec<_>>());
        assert_eq!(ids(r#"{"pick":["k1","n2","n2","n9","x",3]}"#).unwrap(), ["c", "b"]);
        assert!(ids(r#"{"pick":[]}"#).unwrap().is_empty() && ids("nothing").is_none());
        let p = pick_prompt(&x, &HashMap::from([("b".to_string(), "- t_2, report.md: B was decided against".to_string())]));
        assert!(p.contains("[n2] 2026-12-20 B") && p.contains("[k1]") && p.contains("- Never this") && p.matches("Wrote: ").count() == 1 && p.contains("decided against"));
    }

    #[test]
    fn answers_are_read_strictly() {
        let l = checked(r#"{"ideas":[{"id":"c2","is":"Offer","size":"small","title":"T","why":"W","proof":[{}],"note":"N"},{"id":"c2","is":"no"},{"id":"c9","is":"offer"},{"id":"c1","is":"done"}]}"#, 2).unwrap();
        assert_eq!(l.iter().map(|x| (x.0, x.1.is.as_str(), x.1.size.as_str())).collect::<Vec<_>>(), [(1, "offer", "Small"), (0, "done", "")]);
        assert!(checked("{}", 1).is_none());
        assert_eq!(doubts(r#"{"ideas":[{"id":"c1","ok":true},{"id":"c2","ok":true},{"id":"c2","ok":false},{"id":"c3","ok":"yes"}]}"#, 4).unwrap(), [true, false, false, false]);
    }

    #[test]
    fn the_count_leaves_out_what_was_done_meanwhile() {
        let l = |a: Value| json!({ "at": "2026-12-23T00:00:00.000Z", "answer": a });
        let v = json!({ "log": [l("started".into()), l("no".into()), l("gone".into()), l("passed".into()), l(Value::Null)] });
        assert_eq!(counts(&v), (1, 4, "2026-12-23T00:00:00.000Z".into()));
        assert_eq!(counts(&json!({ "log": [] })), (0, 0, Value::Null));
    }

    #[test]
    fn a_quote_is_compared_without_its_number() {
        for q in ["12:   let a = 1;", "src/a.rs:12: let a = 1;", "let  a = 1;…", "let a = 1;"] {
            assert_eq!(line_of(q), "let a = 1;", "{q}");
        }
    }

    #[test]
    fn the_card_says_why_and_where_from() {
        let b = card_body(&json!({ "why": "It is slow.", "idea": "Cache it", "title": "Faster", "ideaWhy": "Took 3 s.", "size": "Small", "note": "In a.rs.", "at": "2026-12-27T01:00:00.000Z", "ticketId": "t_1", "ticketTitle": "Old work" }));
        for x in ["## Goal\nIt is slow.", "Cache it\n\nTook 3 s.", "Size: Small. Checked on 2026-12-27. In a.rs.", "A run of ticket t_1 (\"Old work\")"] {
            assert!(b.contains(x), "{x}: {b}");
        }
    }
}
