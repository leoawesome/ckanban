//! Tickets no chat handed out: when one needs the user, its "Needs you" line stands in the main teammate's chat, or for a
//! question in the chat of the teammate who works on it (`desk.rs`)
//! (`news.rs` looks at them, on the same tick and after the same 5 seconds). They are nobody's: such a line makes no
//! entry in `handed.json`, wakes no teammate, and only the one who works on the ticket passes on an answer.
//!
//! What counts is the Inbox's "waiting on you": everything that needs the user but work to check and a plain reply.
//!
//! `<data>/chat-page/others.json`, `{"boards": {"<board>": {"<ticketId>": {state, under?, in?, at?}}}}`: what was told of the
//! tickets that wait now; an entry goes once nothing waits any more, so the file stays small on a big board. A board
//! that isn't in it was never looked at: what waits there then (the first start with this, a new board) is taken as
//! told, without a line. The file goes when the page is switched off, so what happened meanwhile isn't told either.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use ckanban_core::{datafile, time};
use serde_json::{Value, json};

use super::handed::{Key, Record};
use super::news::{Now, Seen, Stamp, now_from, open_form};
use super::{ChatPage, Place, lines::Line};
use crate::index::attention::{tracking_on, tracking_quiet};
use crate::index::view::colleague_waits;

/// `state` of a ticket on Tracking only: what waits when the user switches that off is no news.
const TRACKED: &str = "tracked";

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Old {
    /// What was told last (`Now::state`).
    pub state: String,
    /// What it needed itself, told before a colleague's message came on top (`share:`).
    pub under: String,
    /// The teammate in whose chat the question of `state` stands, and since when.
    pub asks_in: Option<(String, String)>,
}

pub type Others = HashMap<String, HashMap<String, Old>>;

fn read(v: &Value) -> Others {
    let old = |x: &Value| Some(Old { state: x["state"].as_str()?.into(), under: x["under"].as_str().unwrap_or("").into(), asks_in: x["in"].as_str().map(|b| (b.into(), x["at"].as_str().unwrap_or("").into())) });
    let tickets = |l: &Value| l.as_object().into_iter().flatten().filter_map(|(id, x)| Some((id.clone(), old(x)?))).collect();
    v["boards"].as_object().into_iter().flatten().map(|(b, l)| (b.clone(), tickets(l))).collect()
}

fn entry(o: &Old) -> Value {
    let mut v = json!({ "state": o.state });
    if !o.under.is_empty() {
        v["under"] = o.under.as_str().into();
    }
    if let Some((bot, at)) = &o.asks_in {
        v["in"] = bot.as_str().into();
        v["at"] = at.as_str().into();
    }
    v
}

/// What the ticket needs from the user by itself: only what the Inbox lists as waiting on them.
fn need(x: &Seen) -> Now {
    let now = now_from(x);
    let waits = x.attention.as_ref().is_some_and(|a| !matches!(a.kind.as_str(), "review" | "reply"));
    match now {
        Now::Tell { .. } if waits => now,
        Now::Gone | Now::Keep => now,
        // Its question is only out of sight for now, so it is no new one when it shows again: a run beside the open form,
        // the ticket put back to Backlog.
        _ if x.t.status != "done" && (x.t.status == "backlog" || open_form(&x.t, x.session.as_ref()).is_some()) => Now::Keep,
        _ => Now::Quiet,
    }
}

/// `need`, with a colleague's message before it, as in the Inbox. `share`: who waits and since when.
pub(super) fn need_with(x: &Seen, share: Option<&Value>) -> Now {
    match share {
        Some(a) => Now::Tell { state: format!("share:{}", a["since"].as_str().unwrap_or("")), what: "asks", text: a["label"].as_str().unwrap_or("").into() },
        None => need(x),
    }
}

/// On Tracking only, and asks the user nothing.
fn quiet(x: &Seen) -> bool {
    tracking_quiet(&x.t) && x.t.status != "done" && matches!(need(x), Now::Quiet | Now::Gone)
}

/// How the ticket is at a first look at its board, snoozed or not: all of it counts as told. None: nothing waits.
fn stock(mut x: Seen, share: Option<&Value>) -> Option<Old> {
    x.snoozed = false;
    let own = if quiet(&x) { TRACKED.to_string() } else { need(&x).state() };
    let old = match share {
        Some(_) => Old { state: need_with(&x, share).state(), under: own, ..Old::default() },
        None => Old { state: own, ..Old::default() },
    };
    (!old.state.is_empty()).then_some(old)
}

impl ChatPage {
    /// Read from disk only when the file changed.
    pub(super) fn others(&self) -> Result<Arc<Others>, String> {
        let f = self.files.dir.join("others.json");
        let stamp: Stamp = std::fs::metadata(&f).ok().and_then(|m| Some((m.modified().ok()?, m.len())));
        let mut cache = self.watch.others.lock();
        if let Some((s, o)) = &*cache
            && *s == stamp
        {
            return Ok(o.clone());
        }
        let v = match std::fs::read_to_string(&f) {
            // A broken one is as none: what waits now counts as told.
            Ok(t) => datafile::parse_json(&t).unwrap_or_default(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Value::Null,
            Err(e) => return Err(format!("{}: {e}", f.display())),
        };
        let o = Arc::new(read(&v));
        *cache = Some((stamp, o.clone()));
        Ok(o)
    }

    /// Changes the file under the page's lock, while the page is on; `f` says whether there is anything to save.
    fn change_others(&self, f: impl FnOnce(&mut Others) -> bool) -> Result<(), String> {
        let _l = self.lock.lock();
        if !self.watch.on() {
            return Ok(());
        }
        let mut o = (*self.others()?).clone();
        if !f(&mut o) {
            return Ok(());
        }
        let boards: serde_json::Map<String, Value> = o.iter().map(|(b, l)| (b.clone(), Value::Object(l.iter().map(|(id, x)| (id.clone(), entry(x))).collect()))).collect();
        let saved = self.files.save_compact("others.json", &json!({ "boards": boards }));
        *self.watch.others.lock() = None;
        saved
    }

    /// The page was switched on or off: nothing is told of what waits now.
    pub(super) fn forget_others(&self) {
        let _l = self.lock.lock();
        let f = self.files.dir.join("others.json");
        if let Err(e) = std::fs::remove_file(&f)
            && e.kind() != std::io::ErrorKind::NotFound
        {
            eprintln!("[board] chat page: {}: {e}", f.display());
        }
        *self.watch.others.lock() = None;
    }

    /// What was told of one ticket; None: it is taken out (it waits no more, or it is a chat's own now).
    pub(super) fn save_other(&self, k: &Key, old: Option<Old>) -> Result<(), String> {
        self.change_others(|o| {
            let Some(l) = o.get_mut(&k.0) else { return false };
            match old {
                Some(x) if l.get(&k.1) != Some(&x) => l.insert(k.1.clone(), x).is_none_or(|_| true),
                Some(_) => false,
                None => l.remove(&k.1).is_some(),
            }
        })
    }

    /// Takes stock of the boards that were never looked at: of `slugs`, or of all (None). The boards it did. Every open
    /// ticket of such a board, from memory, once.
    pub(super) fn stock_boards(&self, slugs: Option<HashSet<String>>, record: &Record) -> Result<HashSet<String>, String> {
        let others = self.others()?;
        let board = &self.d.helper.core.board;
        let slugs = slugs.unwrap_or_else(|| self.boards().into_iter().map(|b| b.0).collect());
        let new: HashSet<String> = slugs.into_iter().filter(|s| !others.contains_key(s) && board.has_profile(s)).collect();
        if new.is_empty() {
            return Ok(new);
        }
        let mut found: Vec<(String, HashMap<String, Old>)> = Vec::new();
        for slug in &new {
            let waits = self.open_tickets(slug).into_iter().filter(|k| !record.contains_key(k));
            let l = waits.filter_map(|k| Some((k.1.clone(), stock(self.seen_now(&k.0, &k.1)?, colleague_waits(&k.0, &k.1).as_ref())?))).collect();
            found.push((slug.clone(), l));
        }
        self.change_others(|o| {
            o.extend(found);
            true
        })?;
        Ok(new)
    }

    /// The tickets of a board that can wait on the user; a main ticket speaks for its tasks.
    fn open_tickets(&self, slug: &str) -> Vec<Key> {
        let list = self.d.core.index.list(slug);
        list.inboxable().iter().map(|&i| list.at(i)).filter(|t| !t.tool).map(|t| (slug.to_string(), t.id.clone())).collect()
    }

    /// For the look at the start: what can wait on the user now, and what was told and may wait no more.
    pub(super) fn others_to_look_at(&self) -> Vec<Key> {
        let mut out: Vec<Key> = self.boards().iter().flat_map(|b| self.open_tickets(&b.0)).collect();
        match self.others() {
            Ok(o) => out.extend(o.iter().flat_map(|(b, l)| l.keys().map(|id| (b.clone(), id.clone())))),
            Err(e) => eprintln!("[board] chat page: {e}"),
        }
        out
    }

    /// A deleted board's chats told of `tickets` on other boards, which are nobody's now: those stay told. `had_chats`: the
    /// lines went with the board, so no question stands in a chat any more.
    pub(super) fn left_behind(&self, slug: &str, tickets: Vec<(Key, String)>, had_chats: bool) -> Result<(), String> {
        self.change_others(|o| {
            let mut any = o.remove(slug).is_some();
            for x in o.values_mut().flat_map(|l| l.values_mut()).filter(|_| had_chats) {
                any |= x.asks_in.take().is_some();
            }
            for ((b, id), state) in tickets {
                if let Some(l) = o.get_mut(&b).filter(|_| !state.is_empty() && !state.starts_with("review:") && !state.starts_with("done:")) {
                    l.insert(id, Old { state, ..Old::default() });
                    any = true;
                }
            }
            any
        })
    }

    /// What the ticket needs now, for a change the user made to it themselves (`Watch::by_user`).
    pub(super) fn need_now(&self, k: &Key) -> String {
        self.seen_now(&k.0, &k.1).map(|x| need(&x).state()).unwrap_or_default()
    }

    /// Looks at one ticket no chat handed out, and writes its line when it needs the user anew.
    pub(super) fn look_at_other(&self, k: &Key, now: f64) -> Result<(), String> {
        let others = self.others()?;
        let old = others.get(&k.0).and_then(|l| l.get(&k.1)).cloned().unwrap_or_default();
        let id = format!("{}/{}", k.0, k.1);
        // The tracker holds only those still settling: what was told is in the file.
        let settled = || self.watch.forget(k);
        let by_user = self.watch.take_by_user(k);
        let Some(x) = self.seen_now(&k.0, &k.1) else {
            settled();
            return self.save_other(k, None);
        };
        let share = colleague_waits(&k.0, &k.1);
        if share.is_none() && quiet(&x) {
            settled();
            return self.save_other(k, Some(Old { state: TRACKED.into(), ..Old::default() }));
        }
        let is = need_with(&x, share.as_ref());
        // A colleague's message is dealt with: what it needs itself was told before it.
        let told = if share.is_none() && old.state.starts_with("share:") { &old.under } else { &old.state };
        if matches!(is, Now::Keep) {
            settled();
            // No longer on Tracking only: what is open is known, and the next question isn't.
            return if told == TRACKED { self.save_other(k, open_form(&x.t, x.session.as_ref()).map(|state| Old { state, ..Old::default() })) } else { Ok(()) };
        }
        let state = is.state();
        let under = match &share {
            Some(_) if old.state.starts_with("share:") => old.under.clone(),
            Some(_) => old.state.clone(),
            None => String::new(),
        };
        let asks = matches!(is, Now::Tell { what: "asks", .. });
        let save = |asks_in: Option<(String, String)>| self.save_other(k, (!state.is_empty()).then(|| Old { state: state.clone(), under: under.clone(), asks_in: asks_in.filter(|_| asks) }));
        // Its question stands with a teammate who no longer works on it, or has no chat any more.
        let was = old.asks_in.as_ref().filter(|_| asks && state == *told);
        let to = was.map(|_| self.asks_place(k, None)).transpose()?;
        let moved = to.is_some_and(|to| was.is_some_and(|w| w.0 != to.bot));
        let (replied, _) = self.watch.run_marks(k, &x);
        let silent = by_user.as_ref() == Some(&state) || told == TRACKED && !tracking_on(&x.t) || replied && super::news::same_after_reply(&state);
        if !moved && (state == *told || silent && share.is_none()) {
            settled();
            return save(old.asks_in.clone());
        }
        if !moved && !self.watch.held(&id, told, &state, now) {
            return Ok(());
        }
        let mut stands = None;
        if let Now::Tell { what, text, .. } = is {
            // A chat took it up meanwhile: its news is that chat's.
            if self.record()?.contains_key(k) {
                settled();
                return Ok(());
            }
            let home = self.home().ok_or("the page is off")?;
            let since = share.as_ref().and_then(|a| a["since"].as_str()).or(x.attention.as_ref().map(|a| a.since.as_str())).unwrap_or("");
            let from = was.filter(|_| moved);
            // Back in a chat it was in before, it is told there again.
            let once = format!("other:{id}:{state}@{since}{}", from.map(|w| format!("@{}", w.1)).unwrap_or_default());
            let line = Line { what: what.into(), ticket: Some(k.clone()), title: x.t.title.clone(), text, key: Some(once), ..Line::default() };
            if asks {
                let to = self.asks_place(k, None)?;
                let left: Vec<Place> = old.asks_in.iter().filter(|w| w.0 != to.bot).map(|w| Place { home: home.clone(), bot: w.0.clone() }).collect();
                self.write_question(&to, &left, line)?;
                stands = Some((to.bot, time::iso(now)));
            } else {
                self.write_line(&Place { home, bot: self.main_chat().ok_or("there is no teammate")? }, line)?;
            }
        }
        let left = old.asks_in.as_ref().filter(|_| !asks);
        save(stands)?;
        settled();
        // Its count in the chat where the question stood is over.
        if let Some((bot, _)) = left {
            self.emit(Some(bot));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::attention::ticket_attention;
    use crate::index::ticket::Tk;

    fn seen(more: Value, session: Option<Value>, running: bool) -> Seen {
        let mut t = json!({ "id": "a", "title": "Cakes", "status": "review", "runEndedAt": "E", "sessionId": "s" });
        t.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let t = Arc::new(Tk::from_json(t.as_object().unwrap().clone(), false));
        let list = crate::index::store::BoardList::new("one", vec![], 0);
        let attention = ticket_attention(&list, &t, session.as_ref(), running, None, &|_| false, &Default::default);
        Seen { t, session, running, attention, snoozed: false, start: false }
    }
    fn form() -> Option<Value> {
        Some(json!({ "openQuestions": 1, "openFormId": "f", "openForm": [{ "question": "Which colour?" }] }))
    }

    #[test]
    fn what_the_inbox_lists_as_waiting_counts_and_work_to_check_does_not() {
        for t in [json!({ "outcome": "needs_input" }), json!({ "outcome": "failed" }), json!({ "outcome": "blocked" }), json!({ "outcome": "limit" }), json!({ "status": "done", "followUp": { "missedAt": "M" } })] {
            assert!(matches!(need(&seen(t.clone(), None, false)), Now::Tell { .. }), "{t}");
        }
        assert!(matches!(need(&seen(json!({ "status": "in_progress", "stalled": { "at": "S", "minutes": 9 } }), None, true)), Now::Tell { what: "stuck", .. }));
        for t in [json!({ "outcome": "done" }), json!({ "outcome": "stopped" }), json!({ "status": "done", "doneAt": "D" }), json!({ "status": "in_progress" })] {
            assert_eq!(need(&seen(t.clone(), None, false)), Now::Quiet, "{t}");
        }
        let reply = Some(json!({ "lastMessage": { "role": "assistant", "at": "x", "text": "Hi" } }));
        assert_eq!(need(&seen(json!({ "status": "planning" }), reply, false)), Now::Quiet);
    }

    #[test]
    fn a_question_out_of_sight_stays_told() {
        let state = |x: Now| x.state();
        assert_eq!(state(need(&seen(json!({ "outcome": "needs_input" }), form(), false))), "form:s/f");
        assert_eq!(need(&seen(json!({ "status": "in_progress" }), form(), true)), Now::Keep);
        assert_eq!(need(&seen(json!({ "status": "backlog", "outcome": "blocked" }), None, false)), Now::Keep);
    }

    #[test]
    fn the_first_look_takes_snoozed_tracked_and_shared_ones_as_told() {
        let old = |state: &str, under: &str| Some(Old { state: state.into(), under: under.into(), asks_in: None });
        let mut x = seen(json!({ "outcome": "needs_input" }), form(), false);
        x.snoozed = true;
        assert_eq!(stock(x, None), old("form:s/f", ""));
        assert_eq!(stock(seen(json!({ "outcome": "blocked", "tracking": { "on": true, "since": "S" } }), None, false), None), old(TRACKED, ""));
        // Its question shows, unless it was open when the user turned Tracking only on.
        let tracked = |since: &str| seen(json!({ "outcome": "needs_input", "tracking": { "on": true, "since": since } }), None, false);
        assert_eq!(stock(tracked("A"), None), old("questions:E", ""));
        assert_eq!(stock(tracked("Z"), None), old(TRACKED, ""));
        let share = json!({ "kind": "share", "label": "Maya waits", "since": "M" });
        assert_eq!(stock(seen(json!({ "outcome": "needs_input" }), form(), false), Some(&share)), old("share:M", "form:s/f"));
        assert_eq!(stock(seen(json!({ "outcome": "done" }), None, false), None), None);
    }

    #[test]
    fn the_file_reads_back_and_skips_what_is_broken() {
        let v = json!({ "boards": { "one": { "t_1": entry(&Old { state: "a".into(), under: "b".into(), asks_in: Some(("pip".into(), "T".into())) }), "t_2": 5, "t_3": { "state": "a" } }, "two": {} } });
        let o = read(&v);
        assert_eq!(o["one"], HashMap::from([("t_1".to_string(), Old { state: "a".into(), under: "b".into(), asks_in: Some(("pip".into(), "T".into())) }), ("t_3".to_string(), Old { state: "a".into(), ..Old::default() })]));
        assert!(o["two"].is_empty() && !o.contains_key("three"));
        assert!(read(&Value::Null).is_empty());
    }
}
