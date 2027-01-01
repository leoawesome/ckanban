//! Removing an AI from "Your AIs" as one step for all boards, taking that back, and adding one.
//!
//! What to remove is asked first (`removal`), like the hand-over of a teammate: each teammate on the AI leaves the team or
//! moves to another AI, and each job and desk of one that leaves has somebody who takes it. Then, with a record in
//! `ais-removed/<id>.json` from before the first change:
//! 1. the AI is marked as removed (`provider::in_use`), so nothing new starts on it;
//! 2. the teammates that stay change AI, in one write;
//! 3. the others are deleted as always (`delete.rs`), each with its own record that names this one (`removal`);
//! 4. every open ticket whose conversation is still on the AI goes on with its teammate's new AI, or with the default
//!    teammate: a running one is stopped, and the new chat starts with a summary (`runloop/leaving.rs`).
//!
//! Anything that fails takes all of it back. So does the next start after a stop in between (`recover_ais`): half a removal
//! never stays. The tickets' work goes on a little later, as after a deletion, when the screen's Undo is gone.
//!
//! Done tickets keep their conversation and say why they can't go on. The AI's program isn't touched.

use std::path::PathBuf;
use std::sync::Arc;

use ckanban_core::datafile::{formats, parse_json, write_json};
use serde_json::{Value, json};

use super::delete::{DOING, DONE, UNDOING, each, text};
use super::handover::Leaving;
use super::{Refused, Teammates, refused};
use crate::index::ticket::Tk;
use crate::provider::choice::{AiInfo, ai_id};
use crate::provider::{CLAUDE, PROVIDER_IDS, conversation_provider, in_use, provider_name};
use crate::runloop::leaving::TakenBack;
use crate::team::Team;
use crate::team::bots::OnAi;
use crate::team::jobs::ai_of_row;
use crate::team::memory::new_aside;

pub const FOLDER: &str = "ais-removed";
/// For an AI that wants a removed one back.
pub(super) const ONLY_THE_USER: &str = "Only the user adds an AI, in Team, Defaults.";

/// What only Claude can do here, for the window that removes it.
const CLAUDE_ONLY: [&str; 4] = [
    "Asking one ticket's chat a question from another ticket",
    "Claude in Chrome, and your claude.ai connections and artifacts",
    "Claude's own skills and / commands",
    "The Context panel, which shows what fills a chat",
];

/// Told that an AI was removed, so a meeting's seat on it that is kept open ends at its next pause.
pub type AiRemoved = Arc<dyn Fn(&'static str) + Send + Sync>;

/// A teammate on the AI, with what it does now.
struct Mate {
    on: OnAi,
    /// It leaves the team unless the user says otherwise; else it moves.
    delete: bool,
    leaving: Leaving,
}

/// An open ticket that has the AI at its desk, without a teammate that runs on it.
struct Loose {
    board: String,
    id: String,
    title: String,
    running: bool,
    /// It can't change AI (`quick`).
    stays: bool,
}

struct Removal {
    ai: &'static str,
    next: Option<&'static str>,
    mates: Vec<Mate>,
    loose: Vec<Loose>,
}

/// A ticket that began as a quick chat in an AI's own app stays with that conversation (`reseat` refuses it too).
fn quick(t: &Tk) -> bool {
    t.s("workdir").is_some() && t.s("sessionId").is_some()
}

/// Board and ticket of each entry in a record's list `k`.
fn places(r: &Value, k: &str) -> Vec<(String, String)> {
    each(r, k).map(|d| (text(d, "board").to_string(), text(d, "id").to_string())).collect()
}

fn known(ai: &str) -> Result<&'static str, Refused> {
    ai_id(ai).ok_or_else(|| refused(404, format!("\"{ai}\" is not an AI.")))
}

impl Teammates {
    pub fn on_ai_removed(&self, f: AiRemoved) {
        let _ = self.ai_removed.set(f);
    }

    pub(super) fn ai_file(&self, id: &str) -> PathBuf {
        self.core.root.join(FOLDER).join(format!("{id}.json"))
    }

    fn write_ai(&self, r: &Value) -> Result<(), Refused> {
        write_json(&self.ai_file(text(r, "id")), r, formats::PROFILE).map_err(|e| refused(500, format!("couldn't write down what removing {} changes: {e}", text(r, "name"))))
    }

    /// Every removal kept, oldest first.
    pub(super) fn ai_records(&self) -> Vec<Value> {
        let files = std::fs::read_dir(self.core.root.join(FOLDER)).map(|d| d.flatten().map(|e| e.path()).collect::<Vec<_>>()).unwrap_or_default();
        let mut out: Vec<Value> = files
            .iter()
            .filter(|f| f.extension().is_some_and(|x| x == "json"))
            .filter_map(|f| parse_json(&std::fs::read_to_string(f).ok()?).filter(|v| f.file_stem().and_then(|s| s.to_str()) == Some(text(v, "id"))))
            .collect();
        out.sort_by(|a, b| text(a, "at").cmp(text(b, "at")));
        out
    }

    /// The AI that takes over from `ai`: the default teammate's when it works, else the first that can run now, else one
    /// that only rests. None: `ai` is the last one here.
    fn next_ai(&self, slug: &str, ai: &str) -> Option<&'static str> {
        let ais = self.team.ais();
        let works = |a: &&AiInfo| a.id != ai && a.ready && !in_use::removed(a.id);
        let who = self.team.who(slug);
        let default = who.core_agent.as_deref().and_then(|n| who.choice(n)).map(ai_of_row);
        let ordered = || PROVIDER_IDS.iter().filter_map(|id| ais.iter().find(|a| a.id == *id)).filter(works);
        ordered().find(|a| Some(a.id) == default).or_else(|| ordered().find(|a| a.can_run())).or_else(|| ordered().next()).map(|a| a.id)
    }

    fn removal(&self, slug: &str, ai: &'static str) -> Result<Removal, Refused> {
        let on = self.team.teammates_on(ai)?;
        let who = self.team.who(slug);
        // Somebody has to stay: the default one then moves, whatever its name.
        let others = who.rows.iter().any(|r| !on.iter().any(|m| r.get("name").and_then(Value::as_str) == Some(m.id.as_str())));
        let stays = others || on.iter().any(|m| !m.hidden && !m.plain);
        let keep = (!stays).then(|| who.starter().or_else(|| on.iter().find(|m| !m.hidden).map(|m| m.id.as_str())).unwrap_or("").to_string());
        let mut mates = Vec::new();
        for m in on {
            let leaving = self.leaving(self.team.delete_target(slug, &m.id, Some("global"), false)?);
            mates.push(Mate { delete: m.plain && keep.as_deref() != Some(m.id.as_str()), on: m, leaving });
        }
        let mut loose = Vec::new();
        for b in self.team.boards() {
            let list = self.core.tickets.list(&b);
            for t in list.open().iter().map(|i| list.at(*i)) {
                let seat = self.runs.seat_of(&b, t);
                if seat.ai == ai && !mates.iter().any(|m| m.on.id == seat.who) {
                    loose.push(Loose { board: b.clone(), id: t.id.clone(), title: t.title.clone(), running: self.runs.is_running(&b, &t.id), stays: quick(t) });
                }
            }
        }
        Ok(Removal { ai, next: self.next_ai(slug, ai), mates, loose })
    }

    /// Changes with what the user chooses from. Who works right now isn't part of it.
    fn removal_version(x: &Removal) -> Value {
        let mates: Vec<Value> = x.mates.iter().map(|m| json!([m.on.id, m.on.handle, m.on.hidden, m.on.agent, m.leaving.defaults, m.leaving.items.iter().map(|i| &i.key).collect::<Vec<_>>()])).collect();
        json!(json!([x.next, mates]).to_string())
    }

    fn why_not(&self, x: &Removal) -> Option<String> {
        let name = provider_name(x.ai);
        if in_use::removed(x.ai) {
            return Some(format!("{name} is already removed."));
        }
        x.next.is_none().then(|| format!("{name} is the only AI that works here. Add another one before you remove it."))
    }

    fn removal_view(&self, x: &Removal) -> Value {
        let why = self.why_not(x);
        let names = |b: &str| self.board_name(b);
        let mut people: Vec<Value> = Vec::new();
        let mates: Vec<Value> = x
            .mates
            .iter()
            .map(|m| {
                let mut h = self.handover_view(&m.leaving);
                for p in h["people"].as_array().into_iter().flatten() {
                    if !people.iter().any(|q| q["name"] == p["name"]) {
                        people.push(p.clone());
                    }
                }
                let running = m.leaving.items.iter().filter(|i| i.desk && i.view.get("running") == Some(&Value::Bool(true))).count();
                json!({
                    "id": m.on.id, "handle": m.on.handle, "label": m.on.label, "hidden": m.on.hidden, "preset": if m.delete { "delete" } else { "move" },
                    "jobs": h["jobs"].take(), "desks": h["desks"].take(), "default": h["default"].take(), "working": running,
                })
            })
            .collect();
        let tickets = |stays: bool| x.loose.iter().filter(|l| l.stays == stays).map(|l| json!({ "board": l.board, "boardName": names(&l.board), "ticketId": l.id, "title": l.title, "running": l.running })).collect::<Vec<_>>();
        json!({
            "ai": x.ai, "name": provider_name(x.ai), "canRemove": why.is_none(), "why": why, "version": Self::removal_version(x),
            "next": x.next.map(|n| json!({ "ai": n, "name": provider_name(n) })),
            "teammates": mates, "people": people, "tickets": tickets(false), "stays": tickets(true),
            "claudeOnly": if x.ai == CLAUDE { json!(CLAUDE_ONLY) } else { json!([]) },
        })
    }

    /// `GET ais/:ai/removal`.
    pub(super) fn ai_removal(&self, slug: &str, ai: &str) -> Result<Value, Refused> {
        Ok(self.removal_view(&self.removal(slug, known(ai)?)?))
    }

    /// `POST ais/:ai/remove` `{ version, teammates: { "<id>": "delete"|"move" }, takers: { "<key>": "<teammate>" }, default }`.
    pub(super) fn remove_ai(self: &Arc<Self>, slug: &str, ai: &str, body: &Value) -> Result<Value, Refused> {
        let _g = self.busy.lock();
        let ai = known(ai)?;
        // One that couldn't be finished or taken back comes first: two half ones can't be told apart.
        for mut r in self.ai_records().into_iter().filter(|r| text(r, "state") != DONE) {
            self.take_back_ai(&mut r)?;
        }
        let x = self.removal(slug, ai)?;
        let fresh = |mut e: Refused| {
            if e.status == 409 {
                let error = e.body["error"].clone();
                let view = self.removal(slug, ai).map(|x| self.removal_view(&x)).unwrap_or(Value::Null);
                e.body = json!({ "error": error, "removal": view });
            }
            e
        };
        if let Some(why) = self.why_not(&x) {
            return Err(fresh(refused(409, why)));
        }
        let next = x.next.unwrap_or(CLAUDE);
        if body.get("version") != Some(&Self::removal_version(&x)) {
            return Err(fresh(refused(409, "Something changed while this was open. Check the choices again.")));
        }
        let mut leave: Vec<&Mate> = Vec::new();
        let mut change = Vec::new();
        let ais = self.team.ais();
        for m in &x.mates {
            match body["teammates"][&m.on.id].as_str() {
                Some("delete") => leave.push(m),
                Some("move") => change.push(Team::switched(&m.on, next, &ais)),
                _ => return Err(fresh(refused(409, format!("Say what happens to @{}: delete it, or move it to {}.", m.on.handle, provider_name(next))))),
            }
        }
        let leaves = |n: Option<&str>| n.is_some_and(|n| leave.iter().any(|m| m.on.id == n || m.on.handle == n.trim_start_matches('@')));
        if !leave.is_empty() && self.team.who(slug).rows.iter().all(|r| leaves(r.get("name").and_then(Value::as_str))) {
            return Err(fresh(refused(409, format!("Somebody has to stay on the team: move a teammate to {} instead of deleting it.", provider_name(next)))));
        }
        // Everything the deletions would refuse, before anything changes.
        for m in &leave {
            let (takers, _) = self.takers_from(&m.leaving, body).map_err(fresh)?;
            let named = m.leaving.items.iter().filter_map(|i| body["takers"][&i.key].as_str());
            if let Some(n) = named.chain(takers.default.as_deref()).find(|n| leaves(Some(n))) {
                let who = self.team.who(slug);
                let n = who.known(n).map_or(n, crate::team::jobs::handle_of).to_string();
                return Err(fresh(refused(409, format!("@{} leaves too, so it can't take over from @{}.", n.trim_start_matches('@'), m.on.handle))));
            }
        }
        // A conversation that goes on by itself now goes on with the new AI too.
        let busy: Vec<Value> = self.at_work(ai);
        let id = new_aside();
        let mut r = json!({
            "id": id, "at": ckanban_core::time::iso(ckanban_core::time::now_ms()), "state": DOING, "ai": ai, "name": provider_name(ai), "instead": next, "board": slug,
            "agents": change, "busy": busy, "desks": [], "started": false,
        });
        let names: Vec<(String, String)> = leave.iter().map(|m| (m.on.id.clone(), m.on.handle.clone())).collect();
        self.write_ai(&r)?;
        let done = self.carry_out_ai(&mut r, &names, body).and_then(|()| {
            r["state"] = DONE.into();
            self.write_ai(&r)
        });
        if let Err(e) = done {
            r["state"] = DOING.into();
            return Err(match self.take_back_ai(&mut r) {
                Ok(_) => {
                    self.ais_changed();
                    fresh(e)
                }
                Err(b) => refused(500, format!("{} Putting back what had changed already failed too ({}); the board tries again at its next start.", text(&e.body, "error"), text(&b.body, "error"))),
            });
        }
        // Teammates and desks may have moved on from an earlier removal: taken back now it would undo parts of this one.
        for mut old in self.ai_records().into_iter().filter(|o| text(o, "id") != id && text(o, "state") == DONE && o["over"] != true) {
            old["over"] = true.into();
            if let Err(e) = self.write_ai(&old) {
                eprintln!("[teammates] {}", text(&e.body, "error"));
            }
        }
        if let Some(f) = self.ai_removed.get() {
            f(ai);
        }
        self.ais_changed();
        self.start_later(&id);
        let moved: Vec<&Value> = r["agents"].as_array().into_iter().flatten().map(|a| &a["handle"]).collect();
        Ok(json!({ "removed": {
            "id": id, "ai": ai, "name": r["name"], "at": r["at"], "instead": next, "deleted": names.iter().map(|n| &n.1).collect::<Vec<_>>(), "moved": moved, "tickets": each(&r, "desks").count(),
        } }))
    }

    /// The tickets on `ai` whose work goes on by itself: at work now, waiting for the AI's credit, or handed over by a
    /// deletion or removal of a moment ago whose work hasn't gone on yet.
    fn at_work(&self, ai: &str) -> Vec<Value> {
        let soon: Vec<(String, String)> = self
            .records()
            .iter()
            .chain(&self.ai_records())
            .filter(|r| text(r, "state") == DONE && r["started"] != true)
            .flat_map(|r| each(r, "desks").filter(|d| d["start"] == true).map(|d| (text(d, "board").to_string(), text(d, "id").to_string())).collect::<Vec<_>>())
            .collect();
        let mut out = Vec::new();
        for b in self.team.boards() {
            let list = self.core.tickets.list(&b);
            let mut at: Vec<usize> = list.open().to_vec();
            at.extend(self.core.services.runs.running_tickets().iter().filter(|(x, _)| *x == b).filter_map(|(_, id)| list.idx(id)));
            at.sort_unstable();
            at.dedup();
            for t in at.into_iter().map(|i| list.at(i)) {
                if self.runs.seat_of(&b, t).ai != ai {
                    continue;
                }
                let goes_on = soon.iter().any(|(x, id)| *x == b && *id == t.id) && self.runs.not_begun(&b, &t.id);
                if goes_on || self.runs.works_on(&b, t) {
                    out.push(json!({ "board": b, "id": t.id, "running": goes_on || self.runs.is_running(&b, &t.id) }));
                }
            }
        }
        out
    }

    fn carry_out_ai(self: &Arc<Self>, r: &mut Value, leave: &[(String, String)], body: &Value) -> Result<(), Refused> {
        let ai = known(text(r, "ai"))?;
        in_use::save(ai, Some(json!({ "at": r["at"], "instead": r["instead"] }))).map_err(|e| refused(500, format!("couldn't save that {} is removed: {e}", provider_name(ai))))?;
        self.team.switch_agents(r["agents"].as_array().map(Vec::as_slice).unwrap_or_default(), false)?;
        let slug = text(r, "board").to_string();
        for (id, _) in leave {
            self.delete_with(&slug, id, Some("global"), false, body, Some(text(r, "id")))?;
        }
        // Whatever still works on the AI stops, also what no one can take over: a finished ticket, a quick chat.
        let given: Vec<(String, String)> = self.records().iter().filter(|c| text(c, "removal") == text(r, "id")).flat_map(|c| places(c, "desks")).collect();
        let all: Vec<(String, String)> = places(r, "busy").into_iter().filter(|x| !given.contains(x)).collect();
        self.runs.stop_desks(&all);
        // Who sits at each desk is read now, when everybody has the AI they keep.
        let mut desks = Vec::new();
        for b in self.team.boards() {
            let who = self.team.who(&b);
            let list = self.core.tickets.list(&b);
            for t in list.open().iter().map(|i| list.at(*i)) {
                let busy = each(r, "busy").find(|x| text(x, "board") == b && text(x, "id") == t.id);
                // One the user wrote to, or that just started, before the AI was marked.
                let running = self.runs.is_running(&b, &t.id) && self.runs.seat_of(&b, t).ai == ai;
                // One in its first start has no conversation yet, and its teammate is on the new AI by now: `busy` knows it.
                let mine = conversation_provider(&t.json) == Some(ai) || running || (busy.is_some() && !given.iter().any(|(x, id)| *x == b && *id == t.id));
                if !mine || quick(t) {
                    continue;
                }
                let from = self.runs.seat_of(&b, t).who;
                let to = if who.choice(&from).is_some() { from.clone() } else { who.starter().map(str::to_string).ok_or_else(|| refused(409, format!("\"{}\" needs somebody to take it: pick a default teammate first.", t.title)))? };
                desks.push(json!({ "board": b, "id": t.id, "from": from, "to": to, "running": running || busy.is_some_and(|x| x["running"] == true), "start": running || busy.is_some() }));
            }
        }
        r["desks"] = desks.into();
        self.write_ai(r)?;
        self.runs.stop_desks(&places(r, "desks"));
        for d in each(r, "desks") {
            self.runs.give_desk(text(d, "board"), text(d, "id"), text(d, "from"), text(d, "to")).map_err(|e| refused(e.status, format!("{} isn't removed: {}", provider_name(ai), e.message)))?;
        }
        Ok(())
    }

    /// Takes a removal back, as far as it came, and removes its record. Answers the tickets that stay with who has them now
    /// and the teammates that can't come back.
    fn take_back_ai(&self, r: &mut Value) -> Result<(Vec<Value>, Vec<String>), Refused> {
        r["state"] = UNDOING.into();
        self.write_ai(r)?;
        // First, so a desk that comes back can go on.
        in_use::save(text(r, "ai"), None).map_err(|e| refused(500, format!("couldn't save that {} is back: {e}", text(r, "name"))))?;
        let (mut kept, mut gone) = (Vec::new(), Vec::new());
        for mut c in self.records().into_iter().rev().filter(|c| text(c, "removal") == text(r, "id")) {
            match self.take_back(&mut c) {
                Ok(k) => kept.extend(k),
                // Somebody took its name since: that one stays, and this deletion stays undoable by itself.
                Err(e) if e.status == 409 => gone.push(text(&c, "handle").to_string()),
                Err(e) => return Err(e),
            }
        }
        self.team.switch_agents(r["agents"].as_array().map(Vec::as_slice).unwrap_or_default(), true)?;
        for d in each(r, "desks") {
            let (b, id, running) = (text(d, "board"), text(d, "id"), d["running"] == true);
            let back = self.runs.take_back_desk(b, id, text(d, "from"), text(d, "to"), text(r, "at"), running);
            if let Err(e) = &back {
                eprintln!("[teammates] {b}/{id} stays with who took it: {}", e.message);
            }
            let now = self.core.tickets.get(b, id);
            // A teammate that kept its desk sits there either way: its chat says whether it was worked on since.
            let on_it = now.as_ref().is_some_and(|t| conversation_provider(&t.json).is_none_or(|p| p == text(r, "ai")));
            match back {
                Ok(TakenBack::Back) => {}
                Ok(TakenBack::Nothing) if on_it || now.is_none() => {
                    // Stopped for a hand-over that didn't come.
                    if running && let Err(e) = self.runs.resume_desk(b, id) {
                        eprintln!("[teammates] {b}/{id} doesn't go on by itself: {}", e.message);
                    }
                }
                _ => kept.push(json!({ "board": b, "ticketId": id, "who": d["to"], "title": now.map(|t| t.title.clone()) })),
            }
        }
        // Stopped, and nobody could take it over (a quick chat): it goes on where it was.
        let moved = places(r, "desks");
        for (b, id) in each(r, "busy").filter(|x| x["running"] == true).map(|x| (text(x, "board"), text(x, "id"))) {
            if !moved.iter().any(|(x, i)| x == b && i == id)
                && self.core.tickets.get(b, id).is_some_and(|t| quick(&t) && t.s("outcome") == Some("stopped"))
                && let Err(e) = self.runs.resume_desk(b, id)
            {
                eprintln!("[teammates] {b}/{id} doesn't go on by itself: {}", e.message);
            }
        }
        std::fs::remove_file(self.ai_file(text(r, "id"))).map_err(|e| refused(500, e.to_string()))?;
        Ok((kept, gone))
    }

    /// `POST ais/undo-remove` `{ id }`: everything back as it was, except what somebody changed or worked on since.
    /// A later removal ends it. An AI may only take back what just happened: later it would be adding one, which the
    /// user does.
    pub(super) fn undo_remove_ai(&self, body: &Value, by_ai: bool) -> Result<Value, Refused> {
        let _g = self.busy.lock();
        let Some(mut r) = self.ai_records().into_iter().find(|r| text(r, "id") == text(body, "id") && text(r, "state") != DOING && r["over"] != true) else { return Err(refused(404, "There is nothing to undo any more.")) };
        if by_ai && r["started"] == true {
            return Err(refused(403, ONLY_THE_USER));
        }
        let (kept, gone) = self.take_back_ai(&mut r)?;
        self.ais_changed();
        Ok(json!({ "restored": { "ai": r["ai"], "name": r["name"], "desksKept": kept, "stayDeleted": gone } }))
    }

    /// `POST ais/:ai/add`: in use again once its program is here and signed in. Nobody it had comes back.
    pub(super) fn add_ai(&self, ai: &str) -> Result<Value, Refused> {
        let ai = known(ai)?;
        // Asks the program, so before `busy`.
        let e = self.runs.ai_setup_now(ai);
        let name = provider_name(ai);
        if e.as_ref().is_none_or(|e| e["installed"] != true) {
            return Err(refused(409, format!("{name} isn't installed on this {} yet.", ckanban_core::host::MACHINE)));
        }
        if e.is_some_and(|e| e["signedIn"] == false) {
            return Err(refused(409, format!("{name} isn't signed in yet.")));
        }
        let _g = self.busy.lock();
        for r in self.ai_records().into_iter().filter(|r| text(r, "ai") == ai) {
            if text(&r, "state") != DONE {
                return Err(refused(409, format!("{name} is still being removed or put back. Restart the board, then try again.")));
            }
            // Its tickets go on now, if they don't yet: from here on there is nothing left to undo as one.
            self.start_removed(text(&r, "id"));
            std::fs::remove_file(self.ai_file(text(&r, "id"))).map_err(|e| refused(500, e.to_string()))?;
        }
        in_use::save(ai, None).map_err(|e| refused(500, format!("couldn't save that {name} is added: {e}")))?;
        self.ais_changed();
        let on = self.team.teammates_on(ai)?.into_iter().any(|m| !m.hidden);
        Ok(json!({ "added": { "ai": ai, "name": name, "hasTeammate": on } }))
    }

    /// Every screen reads the AIs and the team again.
    fn ais_changed(&self) {
        self.core.bus.emit_json(json!({ "type": "ais.updated" }));
        self.core.bus.emit_json(json!({ "type": "core-agent.updated" }));
        self.look_at_alerts();
    }

    /// The work at the tickets of a finished removal goes on, once: those of the teammates that left, then the others.
    pub(super) fn start_removed(&self, id: &str) {
        let _g = self.busy.lock();
        let Some(mut r) = self.ai_records().into_iter().find(|r| text(r, "id") == id && text(r, "state") == DONE && r["started"] != true) else { return };
        for c in self.records().iter().filter(|c| text(c, "removal") == id) {
            self.start_desks(text(c, "id"));
        }
        for d in each(&r, "desks").filter(|d| d["start"] == true) {
            if let Err(e) = self.runs.start_given(text(d, "board"), text(d, "id"), text(d, "from"), text(d, "to"), text(&r, "at")) {
                eprintln!("[teammates] {}/{} doesn't go on by itself: {}", text(d, "board"), text(d, "id"), e.message);
            }
        }
        r["started"] = true.into();
        if let Err(e) = self.write_ai(&r) {
            eprintln!("[teammates] {}", text(&e.body, "error"));
        }
    }

    /// At the start, before the deletions' own records: a removal the board stopped in the middle of is taken back, with the
    /// deletions that belong to it. Answers whether all went well, and the removals whose tickets still have to go on.
    pub(super) fn recover_ais(&self) -> (bool, Vec<String>) {
        let (mut ready, mut start) = (true, Vec::new());
        for mut r in self.ai_records() {
            let name = text(&r, "name").to_string();
            if text(&r, "state") == DONE {
                if r["started"] != true {
                    start.push(text(&r, "id").to_string());
                }
                continue;
            }
            match self.take_back_ai(&mut r) {
                Ok(_) => eprintln!("[teammates] {name} is back among the AIs: the board had stopped halfway"),
                Err(e) => {
                    ready = false;
                    eprintln!("[teammates] {name} isn't back yet, tried again at the next start: {}", text(&e.body, "error"));
                }
            }
        }
        (ready, start)
    }
}
