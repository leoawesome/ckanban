//! Which chat handed out which ticket, and what that chat was last told of it:
//! `<data>/chat-page/handed.json`, `{"<home>": {"<board>/<ticketId>": {bot, at, told: {state, at, wake?, hold?, in?}, wakes?}}}`.
//! `at` is when the ticket became this chat's; writing to it again doesn't move it.
//! A ticket reports to the chat that handed it out last, also long after it was done, so entries stay (one is about 200
//! bytes: 5,000 tickets are a megabyte, read and written whole; split it by home before it gets there).
//!
//! `Ear` is how a hand-out gets here: the ticket writes and the run loop call it with the pass of whoever asked
//! (`tickets/chat_page.rs` in the data crate), so it covers making, starting, moving and messaging a ticket.

use std::collections::HashMap;
use std::sync::{Arc, Weak};

use ckanban_core::time;
use serde_json::{Value, json};

use super::{ChatPage, Place};
use crate::helper::watch::main_ticket_of;
use crate::runloop::live_pass::{Live, Seat};
use crate::tickets::chat_page::ChatPageHook;

/// A ticket: its board and id.
pub type Key = (String, String);

#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub at: Place,
    /// Since when it is this chat's ticket.
    pub since: String,
    /// What the chat was told last (`news::Now`), "" for nothing to tell. None: nobody noted it, so it is taken as told.
    pub told: Option<String>,
    /// When.
    pub told_at: String,
    /// The teammate in whose chat the question of `told` stands (`desk.rs`).
    pub asks_in: Option<String>,
    /// It is the teammate's to deal with (`wake.rs`).
    pub wake: bool,
    /// The question of `told` is with the teammate, and the user wasn't told of it yet (`decide.rs`).
    pub hold: bool,
    /// How often the ticket woke the chat in a row without the user.
    pub wakes: u64,
}

pub type Record = HashMap<Key, Entry>;

fn read(v: &Value) -> Record {
    let mut out = Record::new();
    for (home, l) in v.as_object().into_iter().flatten() {
        for (k, x) in l.as_object().into_iter().flatten() {
            if let (Some((b, id)), Some(bot)) = (k.split_once('/'), x["bot"].as_str()) {
                let told = &x["told"];
                let e = Entry { at: Place { home: home.clone(), bot: bot.into() }, since: x["at"].as_str().unwrap_or("").into(), told: told["state"].as_str().map(str::to_string), told_at: told["at"].as_str().unwrap_or("").into(), asks_in: told["in"].as_str().map(str::to_string), wake: told["wake"] == true, hold: told["hold"] == true, wakes: x["wakes"].as_u64().unwrap_or(0) };
                out.insert((b.into(), id.into()), e);
            }
        }
    }
    out
}

impl ChatPage {
    /// Every home's hand-outs. Read from disk only when the file changed.
    pub(crate) fn record(&self) -> Result<Arc<Record>, String> {
        let stamp = std::fs::metadata(self.files.dir.join("handed.json")).ok().and_then(|m| Some((m.modified().ok()?, m.len())));
        let mut cache = self.watch.record.lock();
        if let Some((s, r)) = &*cache
            && *s == stamp
        {
            return Ok(r.clone());
        }
        let r = Arc::new(read(&self.files.load("handed.json")?));
        *cache = Some((stamp, r.clone()));
        Ok(r)
    }

    /// Changes the file under the page's lock; `f` says whether there is anything to save.
    pub(crate) fn change_handed(&self, f: impl FnOnce(&mut Value) -> bool) -> Result<(), String> {
        let _l = self.lock.lock();
        let mut v = self.object("handed.json").map_err(|e| e.1)?;
        if f(&mut v) {
            let saved = self.files.save_compact("handed.json", &v);
            *self.watch.record.lock() = None;
            saved?;
        }
        Ok(())
    }

    /// The chats' hand-outs on the home board of now: `(board, ticket) -> teammate's id`.
    pub fn handed(&self) -> HashMap<Key, String> {
        let Ok((_, Some((home, _)))) = self.settings() else { return HashMap::new() };
        let Ok(r) = self.record() else { return HashMap::new() };
        r.iter().filter(|(_, e)| e.at.home == home).map(|(k, e)| (k.clone(), e.at.bot.clone())).collect()
    }

    /// A reply in this chat started, made or wrote to a ticket: the ticket reports here from now on, and stands under
    /// the reply (once, however often the reply wrote to it). `trip`: a trip did it, and this is where that came from
    /// (`QuickChats::trip_from`); what the chat itself does now has nothing to do with it.
    pub fn hand_out(&self, at: &Place, board: &str, id: &str, title: &str, trip: Option<(u64, u64)>) -> Result<(), String> {
        let wake = self.take_on(at, board, id, trip)?;
        let turn = trip.map(|t| t.0).or_else(|| self.d.chats.page_turn(&at.home, &at.bot).map(|t| t.ms)).or(wake);
        self.under_reply(at, &(board.to_string(), id.to_string()), title, turn)
    }

    /// The ticket reports to this chat from now on. Also for one the user made with a card of this chat (`cards.rs`): the
    /// card says which ticket it became. When the wake began that did it, if one did.
    pub(super) fn take_on(&self, at: &Place, board: &str, id: &str, trip: Option<(u64, u64)>) -> Result<Option<u64>, String> {
        let key = (board.to_string(), id.to_string());
        let name = format!("{board}/{id}");
        // How it is now is no news to a chat that takes it up now.
        let state = self.now_of(board, id).state();
        // A question that stood with nobody's tickets stays in its chat; one whose teammate has none comes along.
        let was_in = self.others()?.get(board).and_then(|l| l.get(id)).filter(|o| o.state == state).and_then(|o| o.asks_in.clone()).map(|a| a.0);
        let to_this = self.at_desk(&key).is_ok_and(|d| d.is_none());
        let (mut new, mut untold) = (false, false);
        // What the user asked for counts anew; what a wake does goes on from it.
        let wake = self.d.chats.page_waking(&at.home, &at.bot).filter(|_| trip.is_none());
        let depth = trip.map(|t| t.1).filter(|d| *d > 0).or(wake.map(|w| w.depth));
        self.change_handed(|v| {
            let now = time::iso(time::now_ms());
            let (mut old, mut since, mut same) = (Value::Null, Value::Null, false);
            for (home, l) in v.as_object_mut().into_iter().flatten().filter_map(|(h, l)| Some((h, l.as_object_mut()?))) {
                if let Some(e) = l.shift_remove(&name) {
                    if *home == at.home && e["bot"] == at.bot.as_str() {
                        since = e["at"].clone();
                        same = true;
                    }
                    old = e;
                }
            }
            if !v[&at.home].is_object() {
                v[&at.home] = json!({});
            }
            new = !old["told"].is_object();
            let mut told = if new { super::desk::told_json(&state, time::now_ms(), was_in.as_deref()) } else { old["told"].clone() };
            if to_this && told["in"].is_string() {
                told["in"] = at.bot.as_str().into();
            }
            // Its old news was another chat's to deal with.
            if !same && let Some(t) = told.as_object_mut() {
                t.shift_remove("wake");
                // A question the user wasn't told of: new for this chat.
                if t.shift_remove("hold").is_some() {
                    t.insert("state".into(), "".into());
                    untold = true;
                }
            }
            let since = if since.is_string() { since } else { json!(now) };
            v[&at.home][&name] = json!({ "bot": at.bot, "at": since, "told": told });
            if let Some(d) = depth {
                v[&at.home][&name]["wakes"] = json!(d.max(old["wakes"].as_u64().unwrap_or(0)));
            }
            true
        })?;
        if untold {
            self.watch.forget(&key);
            self.watch.look_again(&key);
        }
        if new {
            self.watch.forget(&key);
            // Until now it was nobody's (`others.rs`). The ticket is this chat's also when that can't be saved.
            if let Err(e) = self.save_other(&key, None) {
                eprintln!("[board] chat page: {name}: {e}");
            }
        }
        Ok(wake.map(|w| w.ms))
    }

    /// The chat whose reply this pass belongs to, while the page is on; None for every other caller.
    pub(super) fn chat_by(&self, live: &Live) -> Option<Place> {
        if !live.proven() || live.seat != Seat::Quick {
            return None;
        }
        // On a trip it is still this teammate: a ticket made there reports to the chat it was sent from.
        if let Some((home, bot)) = self.d.chats.trip_of(&live.board, &live.id) {
            return (self.home()? == home).then_some(Place { home, bot });
        }
        let bot = live.id.strip_prefix("home")?;
        (self.home()? == live.board).then(|| Place { home: live.board.clone(), bot: bot.into() })
    }

    /// A teammate as the tickets name it: "@pip".
    pub(crate) fn name_of(&self, bot: &str) -> String {
        self.d.chats.page_bots().ok().and_then(|(l, _)| l.into_iter().find(|b| b.id == bot)).map_or("a teammate".into(), |b| format!("@{}", b.profile.name))
    }

    /// The ticket that speaks for this one: a task's main ticket, else itself.
    pub(crate) fn speaker(&self, board: &str, id: &str) -> Option<Arc<crate::index::ticket::Tk>> {
        let list = self.d.core.index.list(board);
        let t = list.get(id)?.clone();
        Some(if t.tool { main_ticket_of(&list, id).unwrap_or(t) } else { t })
    }
}

pub struct Ear(Weak<ChatPage>);

impl Ear {
    pub fn new(p: &Arc<ChatPage>) -> Arc<Ear> {
        Arc::new(Ear(Arc::downgrade(p)))
    }
}

impl ChatPageHook for Ear {
    fn handed_out(&self, live: &Live, slug: &str, id: &str) {
        let Some(p) = self.0.upgrade() else { return };
        let Some(at) = p.chat_by(live) else { return };
        let Some(t) = p.speaker(slug, id) else { return };
        if let Err(e) = p.hand_out(&at, slug, &t.id, &t.title, p.d.chats.trip_from(&live.board, &live.id)) {
            eprintln!("[board] chat page: {slug}/{}: {e}", t.id);
        }
    }

    fn user_changed(&self, slug: &str, id: &str) {
        if let Some(p) = self.0.upgrade() {
            p.known(slug, id);
        }
    }

    fn closed(&self, live: &Live, slug: &str, id: &str) {
        let Some(p) = self.0.upgrade() else { return };
        if let Some(at) = p.chat_by(live) {
            p.closed_in_wake(&at, slug, id);
        }
    }

    fn stopped_by(&self, by: Option<&Live>, slug: &str, id: &str) {
        let Some(p) = self.0.upgrade() else { return };
        if by.is_none_or(|l| p.chat_by(l).is_some()) {
            p.watch.mark_stopped(slug, id);
        }
    }

    fn only_replied(&self, slug: &str, id: &str) {
        if let Some(p) = self.0.upgrade() {
            p.watch.mark_replied(slug, id);
        }
    }

    fn writer(&self, live: &Live) -> Option<String> {
        let p = self.0.upgrade()?;
        let at = p.chat_by(live)?;
        // One who was asked writes in its own name, also when the ticket reports to the chat of the one who asked.
        Some(p.name_of(&p.d.chats.trip_actor(&live.board, &live.id).unwrap_or(at.bot)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_record_knows_two_boards_tickets_apart_and_reads_an_entry_without_told() {
        let r = read(&json!({ "home": {
            "one/t_1": { "bot": "b", "at": "x", "told": { "state": "form:s/f", "at": "y", "in": "d" } },
            "two/t_1": { "bot": "c", "at": "x" },
        }, "other": { "one/t_2": { "bot": "b" }, "broken": 5 } }));
        assert_eq!(r.len(), 3);
        let e = &r[&("one".into(), "t_1".into())];
        assert_eq!((e.at.home.as_str(), e.told.as_deref(), e.told_at.as_str()), ("home", Some("form:s/f"), "y"));
        assert_eq!((e.asks_in.as_deref(), &r[&("two".into(), "t_1".into())].asks_in), (Some("d"), &None));
        assert_eq!((r[&("two".into(), "t_1".into())].at.bot.as_str(), &r[&("two".into(), "t_1".into())].told), ("c", &None));
        assert_eq!(r[&("one".into(), "t_2".into())].at.home, "other");
    }
}
