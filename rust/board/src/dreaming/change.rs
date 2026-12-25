//! Making a change that both reviewers agreed to, or the Backlog ticket that stands in for it, and Undo and Redo.
//!
//! A change of the memory is one entry of the memory's own log (`learned/changes.json`), so it has no second history. Any
//! other change keeps what it needs under `how`: the thing, and the exact words it took out and put in. Undo puts
//! those words back where they are now, and leaves everything else in that text alone; when they changed since, it says
//! so and writes nothing. Blocking.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use ckanban_core::time::{day_key, iso, now_ms};

use super::store::s;
use super::things::Thing;
use super::{Dreaming, Fail};
use crate::extras::learner::{self, DREAMING};
use crate::team::facts::{self, Fact};
use crate::team::memory;
use crate::team::notes::{Note, Scope, note_key};
use crate::tickets::writer::{EXTRA_FIELDS, block};

/// One proposal of a night, checked (`ask.rs`): saved as it is in the journal, so a night that was stopped goes on with it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Proposal {
    pub id: String,
    /// rule, fact, file, teammate, snippet, squad, skill, schedule, automation, alert, or "ticket".
    pub kind: String,
    /// added, edited, removed, paused, hidden.
    pub action: String,
    pub board: String,
    /// For all boards, not only this one.
    pub all: bool,
    pub thing: Option<Value>,
    /// What it is, as the user knows it.
    pub target: Option<String>,
    pub title: String,
    pub why: String,
    pub before: Option<String>,
    pub after: Option<String>,
    /// A fact's topic and title, a new thing's handle and what it does.
    pub topic: String,
    pub name: String,
    pub does: String,
    /// The rule or fact it changes, as it is now.
    pub line: Option<String>,
    /// Newer words of the user take the place of a line Dreaming wrote.
    pub newer: bool,
    /// Why it has to be a ticket, when it does.
    pub ticket: Option<String>,
    /// Words to look for in the code, the tickets and the memory.
    pub look: Vec<String>,
    pub proof: Vec<Value>,
    pub sources: Vec<Value>,
    /// When its newest proof was written.
    pub newest: f64,
}

/// What became of a proposal.
#[derive(Debug, PartialEq)]
pub enum Done {
    Change(Value),
    Ticket(Value),
    /// The board couldn't or wouldn't: one plain sentence.
    Refused(String),
}

/// Why a change isn't made: the user gets its words as a ticket, or it is turned down.
#[derive(Debug, PartialEq)]
enum Not {
    Ask(String),
    No(String),
}

impl From<String> for Not {
    fn from(why: String) -> Not {
        Not::No(why)
    }
}

/// What the changes of the journal are about to do, by change id. Gone with the journal.
pub(crate) const DOING: &str = "doing.json";

fn count(text: &str, part: &str) -> usize {
    if part.is_empty() { 0 } else { text.matches(part).count() }
}

/// `text` with `from` once replaced by `to`; an empty `from` adds `to` at the end.
fn swap(text: &str, from: &str, to: &str) -> Result<String, String> {
    if from.is_empty() {
        return Ok(format!("{}{to}", text));
    }
    match count(text, from) {
        1 => Ok(text.replacen(from, to, 1)),
        0 => Err("These words have changed since.".into()),
        _ => Err("These words are there more than once now, so it isn't clear which ones to change.".into()),
    }
}

pub fn scope_of(all: bool) -> Scope {
    if all { Scope::General } else { Scope::Repo }
}

impl Dreaming {
    fn note(&self, title: &str) -> String {
        format!("docs: {}", super::read::clip(title, 90))
    }

    /// Makes the change `p`, or its ticket. A stop at any moment is fine: right before it writes, a change notes what it is
    /// about to do (`doing.json`), so the next try can tell its own words from ones that were there before.
    pub(crate) fn apply(&self, p: &Proposal) -> Done {
        let _a = self.acting.lock();
        if p.kind == "ticket" || p.ticket.is_some() || self.its_ticket(p).is_some() {
            return self.apply_ticket(p);
        }
        let done = if matches!(p.kind.as_str(), "rule" | "fact") { self.apply_memory(p) } else { self.apply_thing(p) };
        match done {
            Ok(how) => Done::Change(json!({
                "id": p.id, "kind": p.kind, "action": p.action, "target": p.target, "title": p.title,
                "before": p.before, "after": p.after, "why": p.why, "sources": p.sources, "undoneAt": null, "how": how,
            })),
            // What may not be changed without the user, or can't be now, still gets its exact words to them.
            Err(Not::Ask(why)) => {
                let mut t = p.clone();
                t.ticket = Some(why);
                self.apply_ticket(&t)
            }
            Err(Not::No(why)) => Done::Refused(why),
        }
    }

    /// What a stop cut off: the `how` that this change was about to carry out.
    fn begun(&self, p: &Proposal) -> Option<Value> {
        self.files.load(DOING).ok()?.get(&p.id).cloned()
    }

    fn begin_it(&self, p: &Proposal, how: &Value) -> Result<(), String> {
        let mut v = self.files.load(DOING)?;
        if !v.is_object() {
            v = json!({});
        }
        v[&p.id] = how.clone();
        self.files.save_compact(DOING, &v)
    }

    fn apply_memory(&self, p: &Proposal) -> Result<Value, Not> {
        let (dir, scope) = (self.data(), scope_of(p.all));
        let how = json!({ "op": "memory", "change": p.id });
        if let Some(c) = memory::changes(&dir).iter().find(|c| s(c, "id") == p.id) {
            // Its log is written before its files: a stop in between leaves words that are only in the log.
            if !c["undoneAt"].is_string() && learner::changed_since(&dir, c, false).is_some() {
                self.memory_again(&dir, &p.id)?;
            }
            return Ok(how);
        }
        let new = p.after.clone().unwrap_or_default();
        let shown = if p.kind == "fact" { if p.name.is_empty() { p.title.clone() } else { p.name.clone() } } else { p.after.clone().or(p.before.clone()).unwrap_or_default() };
        let about = json!({
            "id": p.id, "kind": p.action, "text": shown, "old": p.before.iter().collect::<Vec<_>>(), "by": DREAMING, "why": p.why,
            "sources": p.sources.iter().filter_map(|x| x["title"].as_str()).collect::<Vec<_>>(),
        });
        let bad = |m: &str| crate::team::store::Fail::new(409, m);
        let gone = "That line of the memory has changed since.";
        let note = Note { text: new.clone(), by: DREAMING.into(), date: Some(day_key(now_ms())), replies: Some(false), ..Default::default() };
        let done = memory::change(&dir, &p.board, about, |m| {
            let shelf = m.at_mut(scope);
            if p.kind == "rule" {
                let at = p.line.as_ref().map(|l| shelf.rules.iter().position(|n| n.text == *l && mine(&n.by, n.older)).ok_or_else(|| bad(gone))).transpose()?;
                if p.action != "removed" && shelf.rules.iter().any(|n| note_key(&n.text) == note_key(&new)) {
                    return Err(bad("The memory says this already."));
                }
                match (at, p.action.as_str()) {
                    (Some(i), "removed") => drop(shelf.rules.remove(i)),
                    (Some(i), _) => shelf.rules[i] = Note { replies: shelf.rules[i].replies, ..note },
                    (None, "added") => shelf.rules.insert(0, note),
                    _ => return Err(bad(gone)),
                }
                return Ok(());
            }
            let at = p.line.as_ref().map(|l| shelf.facts.iter().position(|f| f.id == *l && Some(&f.text) == p.before.as_ref() && mine(&f.by, f.older)).ok_or_else(|| bad(gone))).transpose()?;
            if p.action != "removed" && shelf.facts.iter().any(|f| note_key(&f.text) == note_key(&new)) {
                return Err(bad("The memory says this already."));
            }
            match (at, p.action.as_str()) {
                (Some(i), "removed") => drop(shelf.facts.remove(i)),
                (Some(i), _) => {
                    let f = &mut shelf.facts[i];
                    f.text = facts::clean_text(&new);
                    if !p.name.is_empty() {
                        f.title = facts::clean_title(&p.name, &new);
                    }
                    f.date = Some(day_key(now_ms()));
                }
                (None, "added") => shelf.facts.insert(0, Fact::from_note(&note, &p.topic, if p.name.is_empty() { &p.title } else { &p.name }, &new)),
                _ => return Err(bad(gone)),
            }
            Ok(())
        })
        .map_err(|e| e.message)?;
        self.d.core.bus.emit_json(json!({ "type": "learned.updated", "profile": p.board }));
        if done.change.is_none() { Err(Not::No("It changes nothing.".into())) } else { Ok(how) }
    }

    /// Puts a change's words from the memory's log into its files, the way Redo does.
    fn memory_again(&self, dir: &ckanban_core::DataDir, id: &str) -> Result<(), String> {
        {
            let _l = memory::lock();
            let mut log = memory::changes(dir);
            if let Some(c) = log.iter_mut().find(|c| s(c, "id") == id) {
                c["undoneAt"] = iso(now_ms()).into();
            }
            memory::write_changes(dir, &log).map_err(|e| e.to_string())?;
        }
        block(self.d.extras.learner.undo(id, true)).map(|_| ()).map_err(|e| e.1)
    }

    fn apply_thing(&self, p: &Proposal) -> Result<Value, Not> {
        let thing = p.thing.as_ref().map(Thing::from_json);
        let new = p.after.clone().unwrap_or_default();
        let note = self.note(&p.title);
        let begun = self.begun(p);
        // A project file that can't be changed on its own now still gets its wording to the user.
        let not = |e: String| if matches!(p.kind.as_str(), "file" | "skill") { Not::Ask(e) } else { Not::No(e) };
        if p.action == "added" && thing.is_none() {
            if let Some(why) = super::guard::loosens("", &new) {
                return Err(Not::Ask(why.into()));
            }
            let how = |t: &Thing| json!({ "op": "make", "thing": t.to_json(), "name": p.name, "does": p.does });
            if begun.is_some() && let Some(t) = self.found(&p.kind, &p.board, &p.name, &new) {
                self.finish(&t, &|saved| saved.is_none(), &note).map_err(not)?;
                return Ok(how(&t));
            }
            self.begin_it(p, &how(&Thing::default()))?;
            return self.make(&p.kind, &p.board, &p.name, &p.does, &new, &note, begun.is_some()).map(|t| how(&t)).map_err(not);
        }
        let t = thing.ok_or("There is nothing to change.".to_string())?;
        if matches!(p.action.as_str(), "paused" | "hidden") {
            let how = json!({ "op": "switch", "thing": t.to_json() });
            match self.is_on(&t) {
                Some(true) => {
                    self.begin_it(p, &how)?;
                    self.switch(&t, false)?;
                }
                Some(false) if begun.is_some() => {}
                Some(false) => return Err(Not::No("It is off already.".into())),
                None => return Err(Not::No("It is gone.".into())),
            }
            return Ok(how);
        }
        let now = self.text_of(&t)?.ok_or("It is gone.".to_string())?;
        let from = p.before.clone().unwrap_or_default();
        if let Some(how) = begun {
            let to = s(&how, "after").to_string();
            if count(&now, &to) == 1 && (from.is_empty() || count(&now, &from) == 0 || to.contains(&from)) {
                self.finish(&t, &|saved| saved.and_then(|x| swap(x, &from, &to).ok()).as_deref() == Some(now.as_str()), &note).map_err(not)?;
                return Ok(how);
            }
        }
        let to = if from.is_empty() { format!("{}{}", glue(&now, &new), ending(&now, &new)) } else { new.clone() };
        let next = swap(&now, &from, &to).map_err(not)?;
        // Words that are there already are somebody's own: Undo would take those out.
        if count(&next, &to) != 1 || count(&next, new.trim()) != 1 {
            return Err(Not::No("The new words are there already.".into()));
        }
        // The guard again: the text may have changed since the reviewers saw it.
        if let Some(why) = super::guard::loosens(&now, &next) {
            return Err(Not::Ask(why.into()));
        }
        let how = json!({ "op": "text", "thing": t.to_json(), "before": from, "after": to });
        self.begin_it(p, &how)?;
        self.put_text(&t, &now, &next, &note).map_err(not)?;
        Ok(how)
    }

    /// A thing `make` made with this name and these words.
    fn found(&self, kind: &str, board: &str, name: &str, body: &str) -> Option<Thing> {
        let mut t = Thing { kind: kind.into(), board: board.into(), id: name.into(), ..Default::default() };
        match kind {
            "snippet" => t.id = s(crate::tickets::files::list_snippets(&self.d.core.root, Some(board)).iter().find(|x| s(x, "name") == name && s(x, "scope") == board)?, "id").to_string(),
            "teammate" if self.d.team.personal_enabled() => {
                let w = self.d.team.who(board);
                t.id = w.rows.iter().chain(&w.archive).find(|r| r.get("handle").and_then(Value::as_str) == Some(name))?.get("name")?.as_str()?.to_string();
            }
            "teammate" => {}
            "skill" => t.id = format!(".claude/skills/{name}/SKILL.md"),
            "alert" => {
                t.all = true;
                t.id = s(self.d.helper.runner.settings.get().feedback.iter().find(|f| s(f, "text") == body)?, "id").to_string();
            }
            _ => return None,
        }
        (self.text_of(&t).ok()?.as_deref() == Some(body)).then_some(t)
    }

    /// The ticket this proposal has already: made right before a stop.
    fn its_ticket(&self, p: &Proposal) -> Option<Value> {
        let list = self.d.core.index.list(&p.board);
        let t = list.tickets.iter().find(|t| t.s("dreamId").is_some_and(|ids| ids.split(' ').any(|id| id == p.id)))?;
        Some(ticket_row(p, &t.id, &t.title, t.s("dreamId").unwrap_or("")))
    }

    /// The Backlog ticket that stands in for the change. Several changes to the same thing on one night are one ticket, as
    /// long as nobody started it. Tickets stay on their own board, also when the thing belongs to all of them: the examples
    /// in it are that board's.
    fn apply_ticket(&self, p: &Proposal) -> Done {
        if let Some(row) = self.its_ticket(p) {
            return Done::Ticket(row);
        }
        let refused = |e: String| Done::Refused(format!("Its ticket couldn't be made: {e}"));
        let of = one_thing(p);
        let open = self.d.core.index.list(&p.board).tickets.iter().find(|t| of.is_some() && t.s("dreamOf") == of.as_deref() && t.status == "backlog").map(|t| t.id.clone());
        if let Some(id) = open {
            let added = self.d.core.tickets.update_with_file(&p.board, &id, |now| {
                let ids = format!("{} {}", now.meta.get("dreamId").and_then(Value::as_str).unwrap_or(""), p.id);
                let mut m = Map::new();
                m.insert("title".into(), format!("Dreaming: {} changes to {}", ids.split(' ').count(), short_name(p)).into());
                m.insert("body".into(), format!("{}\n\n{}\n", now.body.trim_end(), section(p)).into());
                m.insert("dreamId".into(), ids.into());
                Ok(m)
            });
            return match added {
                Ok(Some(t)) => Done::Ticket(ticket_row(p, &t.id, &t.title, t.s("dreamId").unwrap_or(""))),
                Ok(None) => refused("nothing was written".into()),
                Err((_, e)) => refused(e),
            };
        }
        let mut input = Map::new();
        let title = format!("Dreaming: {}", super::read::clip(p.title.trim_start_matches("Dreaming: "), 130));
        for (k, v) in [("title", title.as_str()), ("body", ticket_body(p).as_str()), ("status", "backlog"), ("mode", "auto")] {
            input.insert(k.into(), v.into());
        }
        input.insert("tags".into(), json!([DREAMING]));
        input.insert(EXTRA_FIELDS.into(), json!({ "dreamId": p.id, "dreamOf": of }));
        match self.d.core.tickets.create(&p.board, input) {
            Ok(t) => Done::Ticket(ticket_row(p, &t.id, &t.title, &p.id)),
            Err((_, e)) => refused(e),
        }
    }

    // ---- Undo and Redo ----

    /// Why Undo (with `redo`: Redo) can't be used now, None when it can. `c`: the saved change. Reads the text it is
    /// about, and nothing slower: a project's own checks come when it is really done.
    fn stuck(&self, c: &Value, redo: bool) -> Option<String> {
        let how = &c["how"];
        let t = Thing::from_json(&how["thing"]);
        let gone = || Some("It is gone, so there is nothing to put back.".to_string());
        let words = |k: &str| s(how, k).to_string();
        match s(how, "op") {
            "memory" => {
                let dir = self.data();
                match memory::changes(&dir).iter().find(|x| s(x, "id") == s(how, "change")) {
                    Some(m) => learner::changed_since(&dir, m, redo),
                    None => Some("This change is too old to undo here. Change the line itself on the Memory page.".into()),
                }
            }
            "text" => match self.text_of(&t) {
                Err(e) => Some(e),
                Ok(None) => gone(),
                Ok(Some(now)) => {
                    let (from, to) = if redo { (words("before"), words("after")) } else { (words("after"), words("before")) };
                    if redo && count(&now, &to) > 0 && !from.contains(&to) {
                        return Some("The new words are there already.".into());
                    }
                    swap(&now, &from, &to).err()
                }
            },
            "make" if !redo || (t.kind == "teammate" && self.d.team.personal_enabled()) => match self.text_of(&t) {
                Err(e) => Some(e),
                Ok(None) => gone(),
                Ok(Some(now)) => (now != s(c, "after")).then(|| "Its text has changed since.".to_string()),
            },
            "make" => match t.kind.as_str() {
                "skill" | "teammate" => matches!(self.text_of(&t), Ok(Some(_))).then(|| "There is another one with this name now.".to_string()),
                _ => None,
            },
            "switch" => match self.is_on(&t) {
                None => gone(),
                Some(on) => (on != redo).then(|| if on { "It is on again already.".to_string() } else { "It is off already.".to_string() }),
            },
            _ => Some("This change can't be undone here.".into()),
        }
    }

    /// `undoneAt`, `undo` and `stuck` of a saved change as they are now.
    pub(crate) fn undo_state(&self, c: &Value) -> (Value, Option<String>) {
        let mut undone = c["undoneAt"].clone();
        // The memory's log knows: Undo on the Memory page is the same Undo.
        if s(&c["how"], "op") == "memory"
            && let Some(m) = memory::changes(&self.data()).iter().find(|x| s(x, "id") == s(&c["how"], "change"))
        {
            undone = m.get("undoneAt").cloned().unwrap_or(Value::Null);
        }
        let stuck = self.stuck(c, undone.is_string());
        (undone, stuck)
    }

    /// `POST /api/dreaming/changes/:id/undo|redo`: the change as the page shows it.
    pub fn undo(&self, id: &str, redo: bool) -> Result<Value, Fail> {
        let _a = self.acting.lock();
        let missing = || (404, "That change is gone.".to_string());
        let date = date_in(id).ok_or_else(missing)?;
        let day = self.files.day(&date).map_err(|e| (500, e))?.ok_or_else(missing)?;
        let (slug, c) = super::store::list(&day, "boards").iter().find_map(|b| Some((b["slug"].clone(), super::store::list(b, "changes").iter().find(|c| s(c, "id") == id)?.clone()))).ok_or_else(missing)?;
        let (undone, stuck) = self.undo_state(&c);
        if undone.is_string() != redo {
            return Err((409, if redo { "That change isn't undone." } else { "That change was already undone." }.into()));
        }
        if let Some(why) = stuck {
            return Err((409, why));
        }
        let mut c = c;
        self.turn(&mut c, redo).map_err(|e| (409, e))?;
        c["undoneAt"] = if redo { Value::Null } else { iso(now_ms()).into() };
        {
            let _l = self.lock.lock();
            self.files
                .day_change(&date, |d| {
                    for x in d["boards"].as_array_mut().into_iter().flatten().flat_map(|b| b["changes"].as_array_mut().into_iter().flatten()) {
                        if s(x, "id") == id {
                            *x = c.clone();
                        }
                    }
                })
                .map_err(|e| (500, e))?;
            // What the user took back isn't offered again without new proof.
            self.offers_change(|l| {
                for o in l.iter_mut().filter(|o| s(o, "id") == id) {
                    o["noAt"] = c["undoneAt"].clone();
                }
            })
            .map_err(|e| (500, e))?;
        }
        let _ = slug;
        self.emit(Some(&date));
        Ok(self.change_view(&c))
    }

    fn turn(&self, c: &mut Value, redo: bool) -> Result<(), String> {
        let how = c["how"].clone();
        let t = Thing::from_json(&how["thing"]);
        let title = s(c, "title").to_string();
        let note = self.note(&if redo { title } else { format!("take back \"{title}\"") });
        match s(&how, "op") {
            "memory" => block(self.d.extras.learner.undo(s(&how, "change"), redo)).map(|_| ()).map_err(|e| e.1),
            "text" => {
                let now = self.text_of(&t)?.ok_or("It is gone.")?;
                let (from, to) = if redo { (s(&how, "before"), s(&how, "after")) } else { (s(&how, "after"), s(&how, "before")) };
                self.put_text(&t, &now, &swap(&now, from, to)?, &note)
            }
            "make" if !redo => self.unmake(&t, s(c, "after"), &note),
            "make" if t.kind == "teammate" && self.d.team.personal_enabled() => self.switch(&t, true),
            "make" => {
                let made = self.make(&t.kind, &t.board, s(&how, "name"), s(&how, "does"), s(c, "after"), &note, false)?;
                c["how"]["thing"] = made.to_json();
                Ok(())
            }
            "switch" => self.switch(&t, !redo),
            _ => Err("This change can't be undone here.".into()),
        }
    }
}

/// Whether a line of the memory may be changed: not one the user wrote, or asked a chat to save, or of unknown source.
pub fn mine(by: &str, older: bool) -> bool {
    !(older || by.is_empty() || by == "you" || by == memory::CHAT)
}

/// What goes between a text and words added at its end: on their own line, as a list's next item when it ends in a list.
fn glue(now: &str, add: &str) -> String {
    let last = now.trim_end().lines().last().unwrap_or("").trim_start();
    let gap = if now.is_empty() {
        ""
    } else if last.starts_with("- ") && add.starts_with("- ") {
        if now.ends_with('\n') { "" } else { "\n" }
    } else if now.ends_with("\n\n") {
        ""
    } else if now.ends_with('\n') {
        "\n"
    } else {
        "\n\n"
    };
    format!("{gap}{add}")
}

fn ending(now: &str, add: &str) -> &'static str {
    if now.ends_with('\n') && !add.ends_with('\n') { "\n" } else { "" }
}

/// `d_20261226_9k2m...` is a change of 2026-12-26's day.
pub fn date_in(id: &str) -> Option<String> {
    let d = id.strip_prefix("d_")?.get(..8).filter(|d| d.bytes().all(|b| b.is_ascii_digit()))?;
    Some(format!("{}-{}-{}", &d[..4], &d[4..6], &d[6..]))
}

pub fn new_id(date: &str) -> String {
    format!("d_{}_{}", date.replace('-', ""), ckanban_core::atomic::new_id())
}

/// A ticket in the day.
fn ticket_row(p: &Proposal, id: &str, title: &str, ids: &str) -> Value {
    let why = if ids.contains(' ') { "Several changes to the same thing; the ticket has the reason of each." } else { p.why.as_str() };
    json!({ "slug": p.board, "ticketId": id, "title": title, "why": why })
}

/// What a change is about, with its night: the same for each change of one thing. None for a ticket of its own.
fn one_thing(p: &Proposal) -> Option<String> {
    let what = match (&p.thing, &p.line) {
        _ if p.kind == "ticket" => return None,
        (Some(t), _) => s(t, "id"),
        (None, Some(line)) => line,
        (None, None) if !p.name.is_empty() => &p.name,
        (None, None) if p.kind == "file" => p.target.as_deref()?,
        _ => return None,
    };
    Some(format!("{} {} {} {what}", date_in(&p.id)?, p.kind, if p.all { "all" } else { "board" }))
}

fn short_name(p: &Proposal) -> String {
    match (p.kind.as_str(), &p.target) {
        ("rule", _) => "a rule".into(),
        ("fact", _) => "a fact".into(),
        (_, Some(t)) => t.clone(),
        (k, None) => format!("the {k} {}", p.name),
    }
}

/// Where the words go, for somebody who knows nothing of the night.
fn place(p: &Proposal) -> String {
    let id = p.thing.as_ref().map(|t| s(t, "id")).unwrap_or("");
    let field = p.thing.as_ref().map(|t| s(t, "field")).unwrap_or("");
    let whose = if p.all { "all boards" } else { "this board" };
    let name = p.target.clone().unwrap_or_default();
    let new = p.action == "added" && p.thing.is_none();
    match p.kind.as_str() {
        "rule" if new => format!("A new rule in the memory of {whose}."),
        "fact" if new => format!("A new fact in the memory of {whose}, with the title \"{}\" and the topic \"{}\".", p.name, p.topic),
        k @ ("rule" | "fact") => format!("A {k} in the memory of {whose}."),
        "file" if p.all => "The user's own `CLAUDE.md` in their Claude folder (usually `~/.claude/CLAUDE.md`), not a file of this project.".into(),
        "file" => format!("The file `{}` in this project.", if id.is_empty() { name.as_str() } else { id }),
        "skill" if new => format!("A new file in this project: `.claude/skills/{}/SKILL.md`.", p.name),
        "skill" if p.all => format!("The user's own skill `{id}`: `skills/{id}/SKILL.md` in their Claude folder."),
        "skill" => format!("The skill in this project's file `{id}`."),
        "teammate" if new => format!("A new teammate on this board: @{}. What it does: {}", p.name, p.does),
        "teammate" => format!("The instructions of the teammate {name}, the ones for {whose}."),
        "snippet" if new => format!("A new snippet for this board: @{}.", p.name),
        "snippet" => format!("The snippet {name} of {whose}."),
        "squad" => format!("The squad \"{name}\" of {whose}, its `{field}`."),
        "schedule" => format!("The schedule \"{name}\" of this board (`{id}`), its description."),
        "automation" => format!("The automation \"{name}\" of this board (`{id}`), its instructions."),
        "alert" => format!("The alert rules: what the teammate that watches the alerts knows about the user ({}).", if new { "a new line" } else { "one line of it" }),
        k => format!("{k} {name}"),
    }
}

/// One change with everything it takes: why, where, the words now, the exact new ones, and where it showed.
fn section(p: &Proposal) -> String {
    let fence = |t: &str| {
        let f = if t.contains("```") { "~~~~" } else { "```" };
        format!("{f}\n{}\n{f}", t.trim_end())
    };
    let mut out = vec![format!("### {}", p.title), p.why.clone()];
    if p.kind == "ticket" {
        out.push(p.after.clone().unwrap_or_default());
    } else {
        out.push(format!("**Where:** {}", place(p)));
        if let Some(b) = &p.before {
            out.push(format!("**Now:**\n{}", fence(b)));
        }
        match &p.after {
            Some(a) => out.push(format!("**{}:**\n{}", if p.before.is_some() { "New wording" } else if p.action == "edited" { "Add at its end" } else { "Add" }, fence(a))),
            None if p.action == "paused" => out.push("**Change:** pause it.".into()),
            None if p.action == "hidden" => out.push("**Change:** hide it. The Team page can bring it back.".into()),
            None => out.push("**Change:** take these words out.".into()),
        }
        if let Some(why) = p.ticket.as_deref().filter(|w| *w != super::policy::FOR_NOW) {
            out.push(format!("**Good to know:** {why}"));
        }
    }
    if !p.sources.is_empty() {
        let l: Vec<String> = p.sources.iter().map(|x| format!("- {}{}", s(x, "title"), x["ticketId"].as_str().map(|i| format!(" ({i})")).unwrap_or_default())).collect();
        out.push(format!("**Where it showed:**\n{}", l.join("\n")));
    }
    out.retain(|x| !x.trim().is_empty());
    out.join("\n\n")
}

fn ticket_body(p: &Proposal) -> String {
    let first = if p.kind == "ticket" {
        "The board's nightly run suggests this; nothing was changed yet."
    } else {
        "The board's nightly run suggests this; nothing was changed yet. Starting this ticket is the user's yes: make exactly what is below, word for word, and nothing else. When the words under \"Now\" aren't there any more, change nothing and say so."
    };
    format!("{first}\n\n{}", section(p))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_ticket_names_the_users_rules_files() {
        // Neither CLAUDE.md is one Dreaming writes, so they have no `thing`; their name is in `target`.
        let file = |all: bool, target: &str| Proposal { id: "d_20261226_a".into(), kind: "file".into(), action: "edited".into(), all, target: Some(target.into()), ..Default::default() };
        let (project, own) = (file(false, "CLAUDE.md"), file(true, "The user's own CLAUDE.md"));
        assert_eq!(place(&project), "The file `CLAUDE.md` in this project.");
        assert_eq!(place(&own), "The user's own `CLAUDE.md` in their Claude folder (usually `~/.claude/CLAUDE.md`), not a file of this project.");
        // Two changes of one of them on one night share a ticket; the two files don't.
        assert!(one_thing(&project).is_some());
        assert_eq!(one_thing(&project), one_thing(&file(false, "CLAUDE.md")));
        assert_ne!(one_thing(&project), one_thing(&own));
    }

    #[test]
    fn words_go_in_and_out_alone() {
        assert_eq!(swap("a b c", "b", "B").unwrap(), "a B c");
        assert!(swap("a c", "b", "B").is_err());
        assert!(swap("b b", "b", "B").is_err());
        for now in ["", "text", "text\n", "text\n\n", "- one\n", "- one"] {
            for add in ["More.", "- two"] {
                let piece = format!("{}{}", glue(now, add), ending(now, add));
                let next = swap(now, "", &piece).unwrap();
                assert_eq!(swap(&next, &piece, "").unwrap(), now, "{now:?} + {add:?}");
                // A later line stays.
                assert_eq!(swap(&format!("{next}later\n"), &piece, "").unwrap(), format!("{now}later\n"));
            }
        }
        assert_eq!(glue("- one\n", "- two"), "- two");
    }

    #[test]
    fn a_change_names_its_day() {
        let id = new_id("2026-12-26");
        assert_eq!(date_in(&id).as_deref(), Some("2026-12-26"));
        for no in ["d_9k2m", "x", "d_2026../../a", ""] {
            assert_eq!(date_in(no), None, "{no}");
        }
    }

    #[test]
    fn a_ticket_has_the_exact_words() {
        let p = Proposal { kind: "file".into(), target: Some("AGENTS.md".into()), why: "Two runs lost time.".into(), before: Some("Old `x`.".into()), after: Some("New.".into()), ticket: Some("Colleagues share this project.".into()), ..Default::default() };
        let b = ticket_body(&p);
        assert!(!ticket_body(&Proposal { ticket: Some(super::super::policy::FOR_NOW.into()), ..p.clone() }).contains("Good to know"));
        assert!(b.contains("**Now:**\n```\nOld `x`.\n```") && b.contains("**New wording:**\n```\nNew.\n```") && b.contains("Colleagues share"), "{b}");
    }
}
