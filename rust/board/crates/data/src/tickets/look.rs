//! Look around on tickets (`team::look`): which tickets have the user's permission to act without asking, and what a
//! round may not start twice. A round's own ticket carries `lookRound`, a ticket it started or continued carries `look` in
//! its `startedBy`; both are written only here and by the schedule's fire, never from a request's body. Whether a mark
//! still counts is worked out from the teammate's settings each time (`permits`).

use serde_json::{Map, Value, json};

use super::writer::{Refusal, Tickets};
use crate::index::ticket::Tk;
use crate::runloop::live_pass::{Live, Seat};
use crate::team::look::{self, Look};

/// The ticket's own mark (true: as a round, else as work a round started or continued), one that has ended only when there
/// is no other.
pub fn own_mark(t: &Tk) -> Option<(&Value, bool)> {
    let marks = [(t.get(look::ROUND), true), (t.get("startedBy").and_then(|b| b.get(look::MARK)), false)];
    let all = || marks.iter().filter_map(|(m, round)| m.filter(|m| m.is_object()).map(|m| (m, *round)));
    all().find(|(m, _)| m[look::OVER] != true).or_else(|| all().next())
}

fn over(mark: &Value) -> Value {
    let mut m = mark.clone();
    m[look::OVER] = true.into();
    m
}

/// How far a task's permission is looked up through its main tickets.
const LEVELS: usize = 6;

/// A round that works now, on the pass its run showed.
pub struct Round {
    pub bot: String,
    pub id: String,
    pub look: Look,
}

/// The fields that end a ticket's own marks.
pub(super) fn look_over(t: &Tk) -> Map<String, Value> {
    let mut p = Map::new();
    if let Some(m) = t.get(look::ROUND).filter(|m| m.is_object() && m[look::OVER] != true) {
        p.insert(look::ROUND.into(), over(m));
    }
    if let Some(by) = t.get("startedBy").filter(|b| b.get(look::MARK).is_some_and(Value::is_object)) {
        let mut by = by.clone();
        by[look::MARK] = over(&by[look::MARK]);
        p.insert("startedBy".into(), by);
    }
    p
}

impl Tickets {
    /// The Look around mark that holds for this ticket: its own, or for a task its main ticket's.
    pub fn look_mark(&self, slug: &str, t: &Tk) -> Option<Value> {
        let own = |t: &Tk| own_mark(t).map(|(m, _)| m.clone());
        if let Some(m) = own(t) {
            return Some(m);
        }
        // Only a task made there: one that was put under it later (by whoever) has nothing from it.
        let up = |t: &Tk| t.tool && !t.is(look::OUT);
        let mut at = t.parent_link().filter(|_| up(t)).and_then(|(p, _)| self.get(slug, p));
        for _ in 0..LEVELS {
            let t = at?;
            if let Some(m) = own(&t) {
                return Some(m);
            }
            at = t.parent_link().filter(|_| up(&t)).and_then(|(p, _)| self.get(slug, p));
        }
        None
    }

    /// The settings behind the ticket's permission to act without asking, while the user still gives it.
    pub fn look_permit(&self, slug: &str, t: &Tk) -> Option<Look> {
        look::permits(self.root(), slug, &self.look_mark(slug, t)?)
    }

    /// The caller is a round of Decide and do: only the round's own run, proven by its pass.
    pub fn look_round(&self, live: Option<&Live>) -> Option<Round> {
        let l = live.filter(|l| l.proven() && l.seat == Seat::Run)?;
        let t = self.get(&l.board, &l.id)?;
        let mark = t.get(look::ROUND).filter(|m| m.is_object() && m[look::OVER] != true)?;
        // Its own board may lie outside the chosen place only if the settings changed meanwhile: then it has ended.
        let look = look::permits(self.root(), &l.board, mark)?;
        Some(Round { bot: mark["bot"].as_str()?.to_string(), id: l.id.clone(), look })
    }

    /// The mark ticket `target` keeps when run `live` writes to it or starts it: as it is when that run has the same
    /// permission itself (its main ticket, its task), else ended. None: it has none of its own.
    pub(super) fn look_kept(&self, live: Option<&Live>, slug: &str, target: &Tk) -> Option<Value> {
        let (mark, _) = own_mark(target)?;
        let same = live
            .filter(|l| l.proven() && l.seat == Seat::Run && l.board == slug)
            .and_then(|l| self.get(slug, &l.id))
            .and_then(|t| self.look_mark(slug, &t))
            .is_some_and(|m| m["bot"] == mark["bot"] && m["since"] == mark["since"] && m[look::OVER] != true);
        Some(if same { mark.clone() } else { over(mark) })
    }

    /// Whether a task that `live` makes under `parent` has its main ticket's permission: only when that run has it.
    pub(super) fn look_makes(&self, live: Option<&Live>, slug: &str, parent: &str) -> bool {
        let Some(p) = self.get(slug, parent) else { return true };
        if self.look_mark(slug, &p).is_none() {
            return true;
        }
        live.filter(|l| l.proven() && l.seat == Seat::Run && l.board == slug).and_then(|l| self.get(slug, &l.id)).is_some_and(|t| self.look_permit(slug, &t).is_some())
    }

    /// The permission of this ticket has ended for good. Its "last changed" stays.
    pub fn look_end(&self, slug: &str, id: &str) {
        let r = self.update_unseen(slug, id, {
            let Some(t) = self.get(slug, id) else { return };
            let mut p = Map::new();
            if own_mark(&t).is_none() {
                p.insert(look::OUT.into(), true.into());
            }
            p.extend(look_over(&t));
            p
        });
        if let Err((_, e)) = r {
            eprintln!("[look around] can't end the permission of {slug}/{id}: {e}");
        }
    }

    fn outside(look: &Look, slug: &str) -> Result<(), Refusal> {
        if look.covers(slug) {
            return Ok(());
        }
        Err((403, "Look around works only on this teammate's home board: the user chose that. Leave other boards alone.".into()))
    }

    /// The mark for the ticket a round starts (None: one it makes). Refused: outside the chosen place, or work an earlier
    /// round started that somebody put back to Backlog.
    pub(super) fn look_start(&self, round: &Round, slug: &str, target: Option<&Tk>) -> Result<Value, Refusal> {
        Self::outside(&round.look, slug)?;
        let before = target.and_then(|t| look::started(self.root(), &round.bot).into_iter().find(|r| r["board"] == slug && r["id"] == t.id.as_str()));
        let idle = target.is_none_or(|t| matches!(t.status.as_str(), "backlog" | "planning" | "ready"));
        if let (Some(t), Some(b)) = (target, &before)
            && t.status == "backlog"
            && b["how"] != "created"
        {
            return Err((409, format!("Look around started {} (\"{}\") before, on {}, and it is back in Backlog: somebody put it back. Leave it there.", t.id, t.title, b["at"].as_str().unwrap_or("").get(..10).unwrap_or(""))));
        }
        if let (Some(t), Some(_)) = (target, &before)
            && t.status == "done"
            && !t.outcome_is("done")
        {
            return Err((409, format!("Look around started {} (\"{}\") before and it was closed without being finished, so the user doesn't want it. Leave it.", t.id, t.title)));
        }
        let mine = target.and_then(|t| t.get("startedBy")?.get(look::MARK)).is_some_and(|m| m["bot"] == round.bot.as_str() && m["how"] == "started");
        Ok(json!({ "bot": round.bot, "since": round.look.since, "round": round.id, "how": if idle || mine { "started" } else { "continued" } }))
    }

    /// A round makes a ticket called `title`: refused when an earlier round started the same work and it is open, was
    /// deleted, or was closed unfinished. Finished work may come back (today's reviews, next week's report).
    pub(super) fn look_create(&self, live: Option<&Live>, slug: &str, title: &str) -> Result<(), Refusal> {
        let Some(round) = self.look_round(live) else { return Ok(()) };
        Self::outside(&round.look, slug)?;
        for r in look::started(self.root(), &round.bot) {
            if r["board"] != slug || !look::same_title(r["title"].as_str().unwrap_or(""), title) {
                continue;
            }
            let id = r["id"].as_str().unwrap_or("");
            let why = match self.get(slug, id) {
                None => "and it was deleted, so the user doesn't want it",
                Some(t) if t.status != "done" => "and it is still open. Continue that one with chat_ticket if something new came up",
                Some(t) if !t.outcome_is("done") => "and it was closed without being finished, so the user doesn't want it",
                Some(_) => continue,
            };
            return Err((409, format!("Look around started the same work before ({id}), {why}. Don't start it again.")));
        }
        Ok(())
    }

    /// A round made, started or wrote to ticket `id`: the next rounds see it.
    pub(super) fn look_noted(&self, live: &Live, slug: &str, id: &str, decided: bool) {
        let Some(round) = self.look_round(Some(live)).filter(|_| live.board != slug || live.id != id) else { return };
        let Some(t) = self.get(slug, id) else { return };
        let how = if decided { "decided".into() } else { t.get("startedBy").and_then(|b| b.get(look::MARK)?.get("how")).and_then(Value::as_str).unwrap_or(if t.status == "backlog" { "created" } else { "continued" }).to_string() };
        let row = json!({ "at": super::writer::now(), "board": slug, "id": id, "title": self.masked(&t.title), "how": how, "round": round.id });
        if let Err(e) = look::add_started(self.root(), &round.bot, row) {
            eprintln!("[look around] can't note {slug}/{id}: {e}");
        }
    }

    /// As `look_noted`, for a question of ticket `id` the round answered.
    pub fn look_decided(&self, live: &Live, slug: &str, id: &str) {
        self.look_noted(live, slug, id, true);
    }
}
