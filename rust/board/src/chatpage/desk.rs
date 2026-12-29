//! In whose chat a ticket's question (`asks`) stands: with the teammate at the ticket's desk, whoever started the ticket.
//! One without a chat on the page (hidden, deleted, a plain AI) can't show it: then it stands where the ticket's other
//! news does, in the chat that handed it out, or in the main teammate's when none did.
//!
//! Where the board wrote the question is kept with what was told (`in` in `handed.json` and `others.json`) until it is
//! answered; the page reads it as `asksIn`. A question without `in` was told before this rule, or never got a line: it
//! stays where it is. `news.rs` and `others.rs` write the lines, and move a question when the desk changes.

use ckanban_core::time;
use serde_json::{Value, json};

use super::handed::{Key, Record};
use super::lines::{self, Line};
use super::news::{Now, now_from};
use super::others::need_with;
use super::{ChatPage, Place};
use crate::index::view::colleague_waits;

/// A question that stands in a chat, as that chat was told of it.
pub(super) struct Stands {
    pub state: String,
    pub told_at: String,
    /// The chat that handed the ticket out; None: no chat did.
    pub by: Option<Place>,
}

impl ChatPage {
    /// The teammate at the ticket's desk, when it has a chat on the page. From memory but for the list of teammates.
    pub(super) fn at_desk(&self, k: &Key) -> Result<Option<String>, String> {
        let index = &self.d.core.index;
        let list = index.list(&k.0);
        let Some(t) = list.get(&k.1) else { return Ok(None) };
        let profile = self.data().profile(&k.0).map(|p| p.record.0).unwrap_or_default();
        let who = index.people(&k.0).sits(&list, t, &profile);
        let bots = self.d.chats.page_bots().map_err(|e| e.to_string())?.0;
        Ok(bots.into_iter().find(|b| b.id == who).map(|b| b.id))
    }

    /// Where a question of this ticket belongs now. `by`: the chat that handed it out.
    pub(super) fn asks_place(&self, k: &Key, by: Option<&Place>) -> Result<Place, String> {
        let home = match by {
            Some(at) => at.home.clone(),
            None => self.home().ok_or("the page is off")?,
        };
        match (self.at_desk(k)?, by) {
            (Some(bot), _) => Ok(Place { home, bot }),
            (None, Some(at)) => Ok(self.seen_place(&at.home, &at.bot)),
            (None, None) => Ok(Place { home, bot: self.main_chat().ok_or("there is no teammate")? }),
        }
    }

    /// Writes a question's line in the chat it belongs to, and the quiet one in the chats of `quiet` (the one that handed
    /// the ticket out, the one it stood in until now): a row without a count or an alert, which says who asks.
    pub(super) fn write_question(&self, to: &Place, quiet: &[Place], line: Line) -> Result<(), String> {
        self.write_line(to, line.clone())?;
        for (i, q) in quiet.iter().enumerate().filter(|(_, q)| *q != to) {
            if !quiet[..i].contains(q) {
                // A key of its own: the question itself may still have to go to this chat.
                let key = line.key.as_ref().map(|k| format!("{k}:{}", lines::ASKING));
                self.write_line(q, Line { what: lines::ASKING.into(), key, ..line.clone() })?;
            }
        }
        Ok(())
    }

    /// The teammate in whose chat this ticket's open question stands. None: it asks nothing, or its question was told
    /// before there was such a place. From memory (`handed.json` and `others.json` are read when they changed).
    pub fn asks_in(&self, board: &str, id: &str) -> Option<String> {
        if !self.watch.on() {
            return None;
        }
        let k: Key = (board.into(), id.into());
        let record = self.record().ok()?;
        let x = self.seen_now(board, id)?;
        if let Some(e) = record.get(&k) {
            let Now::Tell { state, what: "asks", .. } = now_from(&x) else { return None };
            // Not told yet: its line is a few seconds away.
            return if e.told.as_ref() == Some(&state) { e.asks_in.clone() } else { self.asks_place(&k, Some(&e.at)).ok().map(|p| p.bot) };
        }
        let share = colleague_waits(board, id);
        let Now::Tell { state, what: "asks", .. } = need_with(&x, share.as_ref()) else { return None };
        match self.others().ok()?.get(board)?.get(id) {
            Some(o) if o.state == state => o.asks_in.as_ref().map(|a| a.0.clone()),
            _ => self.asks_place(&k, None).ok().map(|p| p.bot),
        }
    }

    /// Like `asks_in`, only for a question with the one who works on the ticket, in a chat that didn't hand it out: an
    /// alert about it opens that chat.
    pub fn asks_apart(&self, board: &str, id: &str) -> Option<String> {
        let bot = self.asks_in(board, id)?;
        let k: Key = (board.into(), id.into());
        let by_it = self.record().ok()?.get(&k).is_some_and(|e| e.at.bot == bot);
        (!by_it && self.at_desk(&k).ok()? == Some(bot.clone())).then_some(bot)
    }

    /// The question of a ticket this chat's teammate works on, when it stands in this chat; one that stands here only
    /// because its teammate has no chat isn't this one's to answer for.
    pub(super) fn stands_here(&self, k: &Key, at: &Place) -> Option<Stands> {
        let record = self.record().ok()?;
        let s = match record.get(k) {
            Some(e) if e.at.home == at.home && e.asks_in.as_ref() == Some(&at.bot) => Stands { state: e.told.clone()?, told_at: e.told_at.clone(), by: Some(e.at.clone()) },
            Some(_) => return None,
            None => {
                let others = self.others().ok()?;
                let o = others.get(&k.0)?.get(&k.1)?;
                let (bot, told_at) = o.asks_in.as_ref()?;
                if *bot != at.bot || self.home()? != at.home {
                    return None;
                }
                Stands { state: o.state.clone(), told_at: told_at.clone(), by: None }
            }
        };
        (self.at_desk(k).ok()?.as_ref() == Some(&at.bot)).then_some(s)
    }

    /// The tickets whose question stands in this chat because its teammate works on them, but for those it handed out.
    pub(super) fn asked_at_desk(&self, at: &Place) -> Vec<Key> {
        let (Ok(record), Ok(others)) = (self.record(), self.others()) else { return Vec::new() };
        let of = |bot: Option<&String>| bot == Some(&at.bot);
        let handed = record.iter().filter(|(_, e)| of(e.asks_in.as_ref()) && e.at != *at).map(|(k, _)| k.clone());
        let nobodys = others.iter().flat_map(|(b, l)| l.iter().filter(|(_, o)| of(o.asks_in.as_ref().map(|a| &a.0))).map(move |(id, _)| (b.clone(), id.clone())));
        handed.chain(nobodys).filter(|k| self.stands_here(k, at).is_some()).collect()
    }

    /// Every ticket whose open question stands in some chat: looked at again when a teammate was hidden, shown or changed.
    pub(super) fn standing(&self, record: &Record) -> Vec<Key> {
        let handed = record.iter().filter(|(_, e)| e.asks_in.is_some()).map(|(k, _)| k.clone());
        let others = self.others().unwrap_or_default();
        handed.chain(others.iter().flat_map(|(b, l)| l.iter().filter(|(_, o)| o.asks_in.is_some()).map(|(id, _)| (b.clone(), id.clone())))).collect()
    }

    /// Shows a ticket under this chat's reply of now without making it this chat's.
    pub(super) fn under_reply(&self, at: &Place, k: &Key, title: &str, ms: Option<u64>) -> Result<(), String> {
        let key = ms.map(|ms| format!("handed:{ms}:{}/{}", k.0, k.1));
        self.write_line(at, Line { what: "handed".into(), ticket: Some(k.clone()), title: title.into(), key, ..Line::default() }).map(|_| ())
    }
}

/// `told` for `handed.json`. `asks_in`: only of a question.
pub(super) fn told_json(state: &str, at_ms: f64, asks_in: Option<&str>) -> Value {
    let mut v = json!({ "state": state, "at": time::iso(at_ms) });
    if let Some(bot) = asks_in {
        v["in"] = bot.into();
    }
    v
}
