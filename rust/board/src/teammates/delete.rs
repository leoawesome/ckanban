//! Deleting a teammate as one step, and taking that back.
//!
//! The whole plan is written to `teammates-deleted/<id>.json` before anything changes, with every value before and after.
//! Then: its desks are handed over (`runloop/leaving.rs`), what it holds is asked once more, its schedules, the default,
//! its jobs, the squads and what it learned follow, and its row goes last. Anything that can't be done takes the rest
//! back. A stop in between is put right at the next start (`finish`): a deletion that was under way is finished, one
//! that was being taken back is taken back.
//!
//! The work at its desks goes on `START_AFTER` later, when the Undo the screen offers is gone; a desk somebody worked at
//! since stays with them on Undo. Records and what it learned are kept for 30 days (`clean_up`).

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use ckanban_core::datafile::{formats, parse_json, write_json};
use serde_json::{Value, json};

use super::handover::Leaving;
use super::jobs::as_teammate;
use super::{Refused, Teammates, refused};
use crate::runloop::leaving::TakenBack;
use crate::tickets::files;
use crate::schedules::runs_on;
use crate::team::handed_on;
use crate::team::jobs::{ALERTS, SMALL, handle_of};
use crate::team::layers::Level;
use crate::team::memory::{ASIDE_DAYS, new_aside};
use crate::team::removal::Takers;

pub const FOLDER: &str = "teammates-deleted";
/// The desks' work goes on this long after the deletion: the screens' Undo is there for 8 seconds.
pub(super) const START_AFTER: Duration = Duration::from_secs(10);

/// How far a deletion is (`state` in its file). One taken back leaves no file.
pub(super) const DOING: &str = "doing";
/// Tests only: names a teammate whose deletion fails at its very last write.
const FAIL_DONE_ENV: &str = "CKANBAN_TEST_FAIL_DELETED_MARK";
pub(super) const DONE: &str = "done";
pub(super) const UNDOING: &str = "undoing";

pub(super) fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

pub(super) fn each<'a>(v: &'a Value, k: &str) -> impl Iterator<Item = &'a Value> {
    v.get(k).and_then(Value::as_array).into_iter().flatten()
}

/// What people read after the @. A record of before permanent IDs has only the name.
fn handle(r: &Value) -> &str {
    Some(text(r, "handle")).filter(|h| !h.is_empty()).unwrap_or_else(|| text(r, "name"))
}

fn level(r: &Value) -> Level {
    if text(r, "level") == "global" { Level::Global } else { Level::Board }
}

impl Teammates {
    fn record_file(&self, id: &str) -> PathBuf {
        self.core.root.join(FOLDER).join(format!("{id}.json"))
    }

    fn write_record(&self, r: &Value) -> Result<(), Refused> {
        // Tests only: the write that marks the deletion of this teammate done fails.
        if text(r, "state") == DONE && std::env::var(FAIL_DONE_ENV).is_ok_and(|n| n == handle(r)) {
            return Err(refused(500, format!("couldn't write down that @{} is deleted ({FAIL_DONE_ENV})", handle(r))));
        }
        write_json(&self.record_file(text(r, "id")), r, formats::PROFILE).map_err(|e| refused(500, format!("couldn't write down what deleting @{} changes: {e}", handle(r))))
    }

    /// Every deletion kept, oldest first.
    pub(super) fn records(&self) -> Vec<Value> {
        let files = std::fs::read_dir(self.core.root.join(FOLDER)).map(|d| d.flatten().map(|e| e.path()).collect::<Vec<_>>()).unwrap_or_default();
        let mut out: Vec<Value> = files
            .iter()
            .filter(|f| f.extension().is_some_and(|x| x == "json"))
            .filter_map(|f| parse_json(&std::fs::read_to_string(f).ok()?).filter(|v| f.file_stem().and_then(|s| s.to_str()) == Some(text(v, "id"))))
            .collect();
        out.sort_by(|a, b| text(a, "at").cmp(text(b, "at")));
        out
    }

    /// `POST teammates/:name/delete` `{ takers: { "<key>": "<teammate>" }, default, scope }`.
    pub(super) fn delete(self: &Arc<Self>, slug: &str, name: &str, body: &Value) -> Result<Value, Refused> {
        let deleted = self.delete_with(slug, name, body.get("scope").and_then(Value::as_str), false, body, None)?;
        let mut v = self.list(slug)?;
        v["deleted"] = deleted;
        Ok(v)
    }

    /// `DELETE huddle-presets/:name`: the same rules, with nobody named to take over; `{ reset, presets }` as before.
    pub(super) fn old_delete(self: &Arc<Self>, slug: &str, name: &str, scope: Option<&str>) -> Result<Value, Refused> {
        // Only the roles of before permanent IDs.
        if self.team.personal_enabled() {
            return Ok(self.team.delete_preset(slug, name, scope)?);
        }
        // Not one of the user's own teammates, or a board that waits to be set up: as before, with its own words.
        let target = self.team.delete_target(slug, name, scope, true);
        if target.is_err() || self.team.waits(slug).is_some() {
            return Ok(self.team.delete_preset(slug, name, scope)?);
        }
        let reset = target?.reset;
        self.delete_with(slug, name, scope, true, &json!({}), None)?;
        Ok(json!({ "reset": reset, "presets": self.team.teammates(slug) }))
    }

    /// Who takes over, from the request: each key that needs somebody has one who may do it, else what is still open.
    pub(super) fn takers_from(&self, l: &Leaving, body: &Value) -> Result<(Takers, Vec<Option<String>>), Refused> {
        let (name, handle) = (&l.target.name, &l.target.handle);
        let team = self.team.who(&l.target.board);
        // By name, or a shared one by its handle.
        let clean = |v: Option<&Value>| {
            let n = crate::team::presets::assignment_id(v?.as_str()?.trim().trim_start_matches('@'));
            let by_handle = team.rows.iter().find(|r| team.personal && handle_of(r) == n).and_then(|r| r["name"].as_str());
            Some(by_handle.map_or(n, str::to_string)).filter(|n| !n.is_empty())
        };
        let shown = |n: &str| team.known(n).map_or(n, handle_of).to_string();
        let open = |status: u16, error: String, missing: Vec<&str>| Refused { status, body: json!({ "error": error, "missing": missing, "handover": self.handover_view(l) }) };
        if let Some(why) = &l.why {
            return Err(open(409, why.clone(), vec![]));
        }
        let default = clean(body.get("default"));
        if l.is_default() {
            match &default {
                None => return Err(open(409, format!("@{handle} is the default teammate: pick another default first, or say who it is from now on."), vec!["default"])),
                Some(d) if !l.defaults.contains(d) => {
                    let all = if l.holds.default_everywhere || l.holds.default_on.len() > 1 { " on every board that needs it" } else { " on this board" };
                    return Err(open(409, format!("@{} can't be the new default: there is no such teammate{all}.", shown(d)), vec!["default"]));
                }
                _ => {}
            }
        }
        let empty = json!({});
        let given = body.get("takers").filter(|t| t.is_object()).unwrap_or(&empty);
        let mut picks = Vec::new();
        let mut missing = Vec::new();
        for i in &l.items {
            let to = clean(given.get(&i.key));
            if let Some(n) = to.as_ref().filter(|n| !i.takers.contains(n)) {
                let title = i.view.get("title").and_then(Value::as_str).unwrap_or(&i.key);
                let at = i.board.as_deref().unwrap_or(&l.target.board);
                let why = match self.team.who(at).get(n) {
                    Some(_) if n == name => "it is the one being deleted".to_string(),
                    Some(_) if i.outside => self.team.may_do(at, n, &i.id, if i.board.is_some() { Level::Board } else { Level::Global }).err().map(|f| f.message).unwrap_or_default(),
                    Some(_) => "it isn't there any more".into(),
                    None => format!("there is no such teammate on {}", self.runs.profile(at).and_then(|p| p.get("name").and_then(Value::as_str).map(str::to_string)).unwrap_or_else(|| at.to_string())),
                };
                return Err(open(409, format!("@{} can't take over \"{title}\": {why}", shown(n)), vec![&i.key]));
            }
            if to.is_none() && i.needs_someone() {
                missing.push(i.key.as_str());
            }
            picks.push(to);
        }
        if !missing.is_empty() {
            let n = missing.len();
            return Err(open(409, format!("{n} {} somebody to take over: say who does each before @{handle} is deleted.", if n == 1 { "job or desk needs" } else { "jobs or desks need" }), missing));
        }
        let of = |key: &str| l.items.iter().position(|i| i.key == key).and_then(|i| picks[i].clone());
        let small_on = l.holds.small_on.iter().filter_map(|b| Some((b.clone(), of(&format!("{SMALL}:{b}"))?))).collect();
        let tasks_on = l.holds.tasks_on.iter().filter_map(|(b, _)| Some((b.clone(), of(&format!("tasks:{b}"))?))).collect();
        Ok((Takers { default: default.filter(|_| l.is_default()), alerts: of(ALERTS), small: of(SMALL), small_on, tasks: of("tasks"), tasks_on }, picks))
    }

    /// The deletion itself; answers what the screens need for Undo: `{id, name, label, scope, at, moved}`. `removal`: it is
    /// part of removing an AI (`ais.rs`), which tells the screens and starts the desks' work itself.
    pub(super) fn delete_with(self: &Arc<Self>, slug: &str, name: &str, scope: Option<&str>, exact: bool, body: &Value, removal: Option<&str>) -> Result<Value, Refused> {
        let _g = self.busy.lock();
        let target = self.team.delete_target(slug, name, scope, exact)?;
        // One of it that couldn't be finished or taken back: replayed after this one it would undo later changes.
        for mut r in self.records().into_iter().filter(|r| target.by_id && text(r, "name") == target.name && text(r, "state") != DONE) {
            self.take_back(&mut r)?;
        }
        let l = self.leaving(self.team.delete_target(slug, name, scope, exact)?);
        let checked = scope.is_some_and(|s| s.starts_with("checked-"));
        let validate = |state: &Leaving| {
            let default = self.default_view(state);
            let seen = body.get("expectedDefault").unwrap_or(&Value::Null);
            // With a permanent ID only what is asked counts: who else could be picked is checked on the pick itself.
            let same_default = if state.target.by_id { ["everywhere", "boards"].iter().all(|k| seen[*k] == default[*k]) } else { body.get("expectedDefault") == Some(&default) };
            if checked && (body.get("expectedVersion") != Some(&state.target.version)
                || (state.target.with_own && self.shared_version(state).is_none_or(|v| body.get("expectedSharedVersion") != Some(&v)))
                || !same_default) {
                let error = if state.target.by_id { "The team changed. Check who takes over, then delete." } else { "This teammate or the default choices changed. Reopen Delete." };
                return Err(Refused { status: 409, body: json!({ "error": error, "handover": self.handover_view(state) }) });
            }
            Ok(())
        };
        validate(&l)?;
        let (takers, picks) = self.takers_from(&l, body)?;
        let t = &l.target;
        let plan = self.team.plan_removal(t, &takers)?;
        let (mut desks, mut schedules) = (Vec::new(), Vec::new());
        // Desks handed to this one by a deletion of a moment ago, whose work hasn't gone on yet: it does for the next one
        // too, and for this one after an Undo.
        let soon: Vec<(String, String)> = self
            .records()
            .iter()
            .chain(&self.ai_records())
            .filter(|r| text(r, "state") == DONE && r["started"] != true)
            .flat_map(|r| each(r, "desks").filter(|d| d["start"] == true && text(d, "to") == t.name).map(|d| (text(d, "board").to_string(), text(d, "id").to_string())).collect::<Vec<_>>())
            .collect();
        for (i, to) in l.items.iter().zip(&picks) {
            let (Some(b), Some(to)) = (&i.board, to) else { continue };
            if i.desk {
                let Some(k) = self.core.tickets.get(b, &i.id) else { continue };
                let goes_on = soon.iter().any(|(x, id)| x == b && *id == i.id) && self.runs.not_begun(b, &i.id);
                desks.push(json!({ "board": b, "id": i.id, "to": to, "running": goes_on || self.runs.is_running(b, &i.id), "start": goes_on || self.runs.works_on(b, &k) }));
            } else if i.view.get("kind").and_then(Value::as_str) == Some("schedule")
                && let Ok(s) = self.schedules.get_schedule(b, &i.id)
            {
                schedules.push(json!({ "board": b, "id": i.id, "was": runs_on::worker_fields(&s), "now": as_teammate(to) }));
            }
        }
        let id = new_aside();
        let at = ckanban_core::time::iso(ckanban_core::time::now_ms());
        let mut r = json!({
            "id": id, "at": at, "state": DOING, "name": t.name, "handle": t.handle, "label": crate::team::people::label(&t.row), "level": if t.level == Level::Global { "global" } else { "board" }, "board": t.board,
            "desks": desks, "schedules": schedules, "plan": plan, "applied": false, "started": false,
        });
        if let Some(x) = removal {
            r["removal"] = x.into();
        }
        // A permanent ID's face stays under it.
        if !t.by_id
            && let Some(look) = files::list_avatars(&self.core.root).map_err(|(s, e)| refused(s, e))?.get(&t.name)
            && (look.get("animal").is_some() || look.get("tile").is_some()) {
            r["avatar"] = look.clone();
        }
        // Planning can take time. Recheck before creating an undo record or transferring any desks.
        if checked {
            validate(&self.leaving(self.team.delete_target(slug, name, scope, exact)?))?;
        }
        self.write_record(&r)?;
        let done = self.carry_out(&mut r, &|r| self.still(&l, &takers, r, &validate)).and_then(|()| {
            r["state"] = DONE.into();
            self.write_record(&r)
        });
        if let Err(e) = done {
            r["state"] = DOING.into();
            return Err(match self.take_back(&mut r) {
                Ok(_) => e,
                Err(b) => refused(500, format!("{} Putting back what had changed already failed too ({}); the board tries again at its next start.", text(&e.body, "error"), text(&b.body, "error"))),
            });
        }
        if removal.is_none() {
            self.core.bus.emit_json(json!({ "type": "core-agent.updated" }));
            self.look_at_alerts();
            if each(&r, "desks").any(|d| d["start"] == true) {
                self.start_later(&id);
            }
        }
        Ok(json!({ "id": id, "name": r["name"], "handle": r["handle"], "label": r["label"], "scope": r["level"], "at": at, "moved": { "desks": each(&r, "desks").count(), "jobs": picks.iter().flatten().count() - each(&r, "desks").count() } }))
    }

    /// Asked again once the desks are handed over: nothing new names it, and the files read as they did.
    fn still(&self, l: &Leaving, takers: &Takers, r: &Value, validate: &dyn Fn(&Leaving) -> Result<(), Refused>) -> Result<(), Refused> {
        let changed = || refused(409, format!("Something changed on the board while @{} was being deleted. Nothing was deleted: look again at what it does.", l.target.handle));
        let t = self.team.delete_target(&l.target.board, &l.target.name, Some(text(r, "level")), !l.target.with_own).map_err(|_| changed())?;
        if t.row != l.target.row || t.reset != l.target.reset || t.with_own != l.target.with_own {
            return Err(changed());
        }
        let now = self.leaving(t);
        validate(&now)?;
        let new: Vec<&str> = now.items.iter().filter(|i| i.desk || !l.items.iter().any(|x| x.key == i.key)).map(|i| i.key.as_str()).collect();
        if !new.is_empty() {
            let mut e = changed();
            e.body["missing"] = json!(new);
            return Err(e);
        }
        let plan = self.team.plan_removal(&now.target, takers)?;
        if ["picks", "squads", "rows", "bot"].iter().any(|k| plan[*k] != r["plan"][*k]) || now.target.boards != l.target.boards {
            return Err(changed());
        }
        Ok(())
    }

    /// Everything a record says, in order; what is done already stays. `check`: asked after the desks, before the rest.
    fn carry_out(&self, r: &mut Value, check: &dyn Fn(&Value) -> Result<(), Refused>) -> Result<(), Refused> {
        let name = &text(r, "name").to_string();
        let all: Vec<(String, String)> = each(r, "desks").map(|d| (text(d, "board").to_string(), text(d, "id").to_string())).collect();
        self.runs.stop_desks(&all);
        for d in each(r, "desks") {
            self.runs.give_desk(text(d, "board"), text(d, "id"), name, text(d, "to")).map_err(|e| refused(e.status, format!("@{} isn't deleted: {}", handle(r), e.message)))?;
        }
        // From the last check until the name is gone nothing may name it: no schedule saved or fired, no ticket made for
        // it, no carry on. Order everywhere: `busy`, `Team::naming`, then the schedules' own lock.
        let _n = self.team.naming_closed();
        let _f = self.schedules.fires_held();
        check(r)?;
        for s in each(r, "schedules") {
            self.schedules.hand_schedule_held(text(s, "board"), text(s, "id"), &s["was"], &s["now"]).map_err(|e| refused(e.0, e.1))?;
        }
        r["applied"] = true.into();
        self.write_record(r)?;
        self.team.apply_removal(text(r, "board"), name, level(r), &r["plan"])?;
        Ok(())
    }

    /// Takes a record back, as far as it came, and removes it. Answers the desks that stay with who has them now.
    pub(super) fn take_back(&self, r: &mut Value) -> Result<Vec<Value>, Refused> {
        let fresh = r["state"] == DONE;
        r["state"] = UNDOING.into();
        self.write_record(r)?;
        let name = text(r, "name").to_string();
        // What the other deletions wrote down about its squads, jobs and schedules changes along, so each can still be
        // undone. Saved once all of it is done: a stop before that does it again.
        let mut all = self.records();
        let was = all.clone();
        let at = all.iter().position(|x| x["id"] == r["id"]).ok_or_else(|| refused(500, format!("the record of deleting @{} is gone", handle(r))))?;
        // Nothing of the plan was done yet when the deletion was refused: what the user changed meanwhile stays.
        if r["applied"] != false {
            let mut plans: Vec<Value> = all.iter().map(|x| x["plan"].clone()).collect();
            if let Err(e) = self.team.restore_removal(text(r, "board"), level(r), &mut plans, at, fresh) {
                if fresh && e.status == 409 {
                    r["state"] = DONE.into();
                    self.write_record(r)?;
                }
                return Err(e.into());
            }
            for (x, plan) in all.iter_mut().zip(plans) {
                x["plan"] = plan;
            }
        }
        for s in each(r, "schedules") {
            let held = handed_on::take_out(s, all[at + 1..].iter_mut().filter_map(|x| x.get_mut("schedules")));
            self.schedules.hand_schedule(text(s, "board"), text(s, "id"), &held, &s["was"]).map_err(|e| refused(e.0, e.1))?;
        }
        for (i, (x, was)) in all.iter().zip(&was).enumerate() {
            if i != at && x != was {
                self.write_record(x)?;
            }
        }
        let mut kept = Vec::new();
        let mut failed = None;
        for d in each(r, "desks") {
            let (b, id, running) = (text(d, "board"), text(d, "id"), d["running"] == true);
            match self.runs.take_back_desk(b, id, &name, text(d, "to"), text(r, "at"), running) {
                Ok(TakenBack::Worked) => kept.push(json!({ "board": b, "ticketId": id, "who": d["to"], "title": self.core.tickets.get(b, id).map(|t| t.title.clone()) })),
                // Stopped for a hand-over that didn't come.
                Ok(TakenBack::Nothing) if running => {
                    if let Err(e) = self.runs.resume_desk(b, id) {
                        eprintln!("[teammates] {b}/{id} doesn't go on by itself: {}", e.message);
                    }
                }
                Ok(_) => {}
                // It is back in the team: one desk that stays where it is must not keep all of this to be done again later.
                Err(e) if r["applied"] != false => {
                    eprintln!("[teammates] {b}/{id} stays with who took it: {}", e.message);
                    kept.push(json!({ "board": b, "ticketId": id, "who": d["to"], "title": self.core.tickets.get(b, id).map(|t| t.title.clone()) }));
                }
                Err(e) => failed = Some(refused(e.status, e.message)),
            }
        }
        if let Some(e) = failed {
            return Err(e);
        }
        // An explicit look chosen since deletion wins over the snapshot.
        if let Some(look) = r.get("avatar") {
            let _guard = files::AVATAR_WRITES.lock().unwrap_or_else(|e| e.into_inner());
            let map = files::list_avatars(&self.core.root).map_err(|(s, e)| refused(s, e))?;
            if !map.get(&name).is_some_and(|v| v.get("animal").is_some() || v.get("tile").is_some()) {
                let next = files::with_avatar(&map, &name, look).map_err(|(s,e)| refused(s,e))?;
                files::save_avatars(&self.core.root, &next).map_err(|(s,e)| refused(s,e))?;
            }
        }
        std::fs::remove_file(self.record_file(text(r, "id"))).map_err(|e| refused(500, e.to_string()))?;
        Ok(kept)
    }

    /// `POST teammates/undo-delete` `{ id }` (or `{ name }`: its newest deletion): everything back as it was, except what
    /// somebody changed or worked on since.
    pub(super) fn undo_delete(&self, slug: &str, body: &Value) -> Result<Value, Refused> {
        let _g = self.busy.lock();
        let (id, name) = (text(body, "id"), text(body, "name").trim().trim_start_matches('@'));
        if id.is_empty() && name.is_empty() {
            return Err(refused(400, "id is required: the deletion to undo"));
        }
        let mine = |r: &Value| (if id.is_empty() { text(r, "name") == name || handle(r) == name } else { text(r, "id") == id }) && text(r, "state") != DOING && (text(r, "level") == "global" || text(r, "board") == slug);
        let Some(mut r) = self.records().into_iter().rev().find(mine) else { return Err(refused(404, "There is nothing to undo any more.")) };
        if self.team.name_taken(&r["plan"]) {
            return Err(refused(409, format!("There is a new @{} now. Rename or delete that one first.", handle(&r))));
        }
        // It would come back to an AI that can't work here.
        if let Some(why) = r["plan"]["bot"]["row"]["bot"]["profile"]["agent"]["provider"].as_str().and_then(crate::provider::in_use::refusal) {
            return Err(refused(409, format!("@{} ran on it: {why}", handle(&r))));
        }
        let kept = self.take_back(&mut r)?;
        self.core.bus.emit_json(json!({ "type": "core-agent.updated" }));
        self.look_at_alerts();
        let mut v = self.list(slug)?;
        v["restored"] = json!({ "id": r["id"], "name": r["name"], "handle": r["handle"], "label": r["label"], "desksKept": kept });
        Ok(v)
    }

    pub(super) fn start_later(self: &Arc<Self>, id: &str) {
        let (me, id) = (Arc::downgrade(self), id.to_string());
        let Ok(rt) = tokio::runtime::Handle::try_current() else { return self.start_work(&id) };
        rt.spawn(async move {
            tokio::time::sleep(START_AFTER).await;
            let _ = tokio::task::spawn_blocking(move || {
                if let Some(me) = me.upgrade() {
                    me.start_work(&id);
                }
            })
            .await;
        });
    }

    /// `id`: a deletion's or an AI's removal's.
    fn start_work(&self, id: &str) {
        self.start_removed(id);
        self.start_desks(id);
    }

    /// The work at the desks of a finished deletion goes on with who has them now, once.
    pub(super) fn start_desks(&self, id: &str) {
        let _g = self.busy.lock();
        let Some(mut r) = self.records().into_iter().find(|r| text(r, "id") == id && text(r, "state") == DONE && r["started"] != true) else { return };
        for d in each(&r, "desks").filter(|d| d["start"] == true) {
            if let Err(e) = self.runs.start_given(text(d, "board"), text(d, "id"), text(&r, "name"), text(d, "to"), text(&r, "at")) {
                eprintln!("[teammates] {}/{} doesn't go on by itself: {}", text(d, "board"), text(d, "id"), e.message);
            }
        }
        r["started"] = true.into();
        if let Err(e) = self.write_record(&r) {
            eprintln!("[teammates] {}", text(&e.body, "error"));
        }
    }

    /// The check of a deletion the board stopped in the middle of: what the teammate has now is all in the record. Somebody
    /// may have given it more before the stop.
    fn still_all(&self, r: &Value) -> Result<(), Refused> {
        let bot = &r["plan"]["bot"];
        if r["applied"] != false || !bot.is_object() {
            return Ok(());
        }
        let now = self.leaving(self.team.delete_target(text(r, "board"), text(r, "name"), Some(text(r, "level")), true)?);
        let picked = |board: Option<&str>, key: &str| r["plan"]["picks"].as_array().is_some_and(|l| l.iter().any(|p| p["board"].as_str() == board && p["key"] == key));
        let known = |i: &super::handover::Item| match i.id.as_str() {
            _ if i.desk => false,
            "tasks" => i.view["tasks"].as_array().is_some_and(|l| l.iter().filter_map(Value::as_str).all(|k| picked(i.board.as_deref(), &format!("task:{k}")))),
            ALERTS | SMALL => picked(i.board.as_deref(), &i.id),
            id => each(r, "schedules").any(|s| Some(text(s, "board")) == i.board.as_deref() && text(s, "id") == id),
        };
        let default = |board: Option<&str>| bot["defaults"].as_array().is_some_and(|l| l.iter().any(|d| d["board"].as_str() == board));
        let defaults = (!now.holds.default_everywhere || default(None)) && now.holds.default_on.iter().all(|b| default(Some(b)) || (now.holds.default_everywhere && default(None)));
        if now.why.is_none() && defaults && now.items.iter().all(known) {
            return Ok(());
        }
        Err(refused(409, format!("@{} was given more to do meanwhile.", handle(r))))
    }

    /// Finish interrupted changes before the first registry snapshot. Defer
    /// starting desks until the run loop has recovered and alerts are wired.
    pub fn recover_changes(&self) -> (bool, Vec<String>) {
        let _g = self.busy.lock();
        let (mut ready, mut desks) = self.recover_ais();
        for mut r in self.records() {
            let name = handle(&r).to_string();
            match text(&r, "state") {
                DOING => match self.carry_out(&mut r, &|r| self.still_all(r)) {
                    Ok(()) => {
                        r["state"] = DONE.into();
                        if let Err(e) = self.write_record(&r) {
                            ready = false;
                            eprintln!("[teammates] {}", text(&e.body, "error"));
                        } else {
                            eprintln!("[teammates] @{name} is deleted: the board had stopped halfway");
                        }
                    }
                    Err(e) => {
                        eprintln!("[teammates] deleting @{name} can't be finished, so it is taken back: {}", text(&e.body, "error"));
                        if let Err(e) = self.take_back(&mut r) {
                            ready = false;
                            eprintln!("[teammates] that failed too, tried again at the next start: {}", text(&e.body, "error"));
                        }
                    }
                },
                UNDOING => match self.take_back(&mut r) {
                    Ok(_) => eprintln!("[teammates] @{name} is back: the board had stopped halfway"),
                    Err(e) => {
                        ready = false;
                        eprintln!("[teammates] @{name} isn't back yet, tried again at the next start: {}", text(&e.body, "error"));
                    }
                },
                _ => {}
            }
            if text(&r, "state") == DONE && r["started"] != true {
                desks.push(text(&r, "id").to_owned());
            }
        }
        (ready, desks)
    }

    pub fn resume_desks(&self, desks: Vec<String>) {
        for id in desks {
            self.start_work(&id);
        }
        self.look_at_alerts();
        // A carry on the stop cut off before the new one started.
        self.runs.start_held();
    }

    /// Daily: removes deletions of more than 30 days ago for good (`delete` false: only says so). What they learned goes
    /// the same way (`memory::drop_old_asides`).
    pub fn clean_up(&self, now_ms: f64, delete: bool) -> usize {
        let _g = self.busy.lock();
        let old = |r: &Value| ckanban_core::time::parse_date(text(r, "at")).is_some_and(|at| now_ms - at > ASIDE_DAYS * 86_400_000.0);
        let mut n = 0;
        let files = self.records().into_iter().map(|r| (self.record_file(text(&r, "id")), r));
        let ais = self.ai_records().into_iter().map(|r| (self.ai_file(text(&r, "id")), r));
        for (file, _) in files.chain(ais).filter(|(_, r)| text(r, "state") == DONE && old(r)) {
            if !delete {
                eprintln!("[teammates] would remove {}", file.display());
            } else if let Err(e) = std::fs::remove_file(&file) {
                eprintln!("[teammates] couldn't remove {}: {e}", file.display());
                continue;
            }
            n += 1;
        }
        n
    }
}
