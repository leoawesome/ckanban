//! Deleting a teammate: which boards it goes from, what still names it in the team's files, and those changes as one
//! plan that is written down first, then done (`apply_removal`) or taken back (`undo_removal`).
//!
//! - Every change holds the value before and after. Doing it twice changes nothing more, and Undo puts a value back only
//!   where the one the deletion wrote still stands, so a pick the user made since stays. Squad seats go back into the
//!   squad as it is by then (`seats_back.rs`), and what was handed on by a later deletion comes back too (`handed_on.rs`).
//! - Desks and schedules live in crates above this one: `rust/board/src/teammates/delete.rs` does those, asks who takes
//!   over, and keeps the plan file.

use std::collections::HashMap;

use ckanban_core::datafile::{formats, write_json};
use serde_json::{Map, Value, json};

use super::ai_rows::{WAITING, read_list_strict, runs_on};
use super::jobs::{ALERTS, SMALL, job_refusal};
use super::jsv::Obj;
use super::layers::{self, Level};
use super::presets::{self, MAIN_PRESET};
use super::removal_ids::TASK;
use super::{handed_on, seats, seats_back};
use super::store::{Fail, Team, WRITES};
use super::who::{DEFAULT_KEY, JOBS_KEY, Who, read_global};
use crate::provider::CLAUDE;
use crate::provider::choice::ai_id;

fn text<'a>(p: &'a Obj, k: &str) -> Option<&'a str> {
    p.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn name_of(p: &Obj) -> &str {
    text(p, "name").unwrap_or("")
}

/// A teammate to delete, and from where.
#[derive(Debug, Clone)]
pub struct Target {
    pub name: String,
    /// What people read after the @; `name` may be a permanent ID.
    pub handle: String,
    /// Changes when the teammate does, for a window that was opened earlier.
    pub version: Value,
    /// As this board has it.
    pub row: Obj,
    pub level: Level,
    /// The board it was asked on.
    pub board: String,
    /// The boards that lose it: for all boards every one without its own teammate of the name.
    pub boards: Vec<String>,
    /// Only this board's own version goes; the one for all boards works here again.
    pub reset: bool,
    /// This board's own version of a teammate of all boards goes too.
    pub with_own: bool,
    /// It has a permanent ID and is on every board (`removal_ids.rs`).
    pub by_id: bool,
}

/// What it does besides desks and schedules, and whether it is somebody's default.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Holds {
    /// It is the default for all boards.
    pub default_everywhere: bool,
    /// The boards of `Target::boards` whose default it is.
    pub default_on: Vec<String>,
    pub alerts: bool,
    pub small: bool,
    /// Boards where it does the small jobs apart from the pick for all boards.
    pub small_on: Vec<String>,
    /// The kinds of task it does by "Who does tasks" of all boards, and of single boards.
    pub tasks: Vec<String>,
    pub tasks_on: Vec<(String, Vec<String>)>,
    /// Boards where nobody else is left.
    pub last_on: Vec<String>,
}

/// Who takes over.
#[derive(Debug, Clone, Default)]
pub struct Takers {
    pub default: Option<String>,
    pub alerts: Option<String>,
    pub small: Option<String>,
    pub small_on: HashMap<String, String>,
    pub tasks: Option<String>,
    pub tasks_on: HashMap<String, String>,
}

/// The visible row and whether removing it also removes a shared version.
pub(super) fn layer(row: &Obj) -> &'static str {
    if text(row, "source") == Some("global") { "global" } else if text(row, "base") == Some("global") { "override" } else { "board" }
}

impl Team {
    /// What deleting `name` on board `slug` means. `scope` "board" or "global"; none: this board's own teammate, or for a
    /// shared one the one for all boards together with this board's version of it. `exact`: just the named level, as
    /// the older route has it.
    pub fn delete_target(&self, slug: &str, name: &str, scope: Option<&str>, exact: bool) -> Result<Target, Fail> {
        if !self.has_board(slug) {
            return Err(Fail::new(404, format!("board {slug} not found")));
        }
        let scope = scope.filter(|s| !s.is_empty());
        if self.personal_enabled() {
            return self.bot_target(slug, name, scope);
        }
        let checked = scope.and_then(|s| s.strip_prefix("checked-")).filter(|_| !exact);
        let asked = match scope {
            _ if checked.is_some() => None,
            Some(s) => Some(Level::of(Some(&Value::from(s))).ok_or_else(|| Fail::new(400, "scope must be board or global"))?),
            None => None,
        };
        let name = presets::preset_name(name);
        let none = || Fail::new(404, format!("no teammate \"{name}\" on this board"));
        let row = self.own_teammates(slug).into_iter().find(|p| name_of(p) == name && name != MAIN_PRESET).ok_or_else(none)?;
        if checked.is_some_and(|s| s != layer(&row)) {
            return Err(Fail::new(409, "This teammate changed. Reopen Delete.".to_string()));
        }
        let (own, shared) = (text(&row, "source") == Some("board"), text(&row, "source") == Some("global") || text(&row, "base") == Some("global"));
        let level = match asked {
            Some(l) => l,
            None if shared && !(exact && own) => Level::Global,
            None => Level::Board,
        };
        if (level == Level::Board && !own) || (level == Level::Global && !shared) {
            return Err(Fail::new(404, format!("no teammate \"{name}\" at this level")));
        }
        let with_own = level == Level::Global && own && !exact;
        let boards = match level {
            Level::Board => vec![slug.to_string()],
            Level::Global => self.boards().into_iter().filter(|b| (with_own && b == slug) || layers::find(&self.level_presets(Some(b)), &name).is_none()).collect(),
        };
        let version = row.get("updatedAt").cloned().unwrap_or(Value::Null);
        Ok(Target { handle: name.clone(), name, version, row, level, board: slug.to_string(), boards, reset: level == Level::Board && shared, with_own, by_id: false })
    }

    /// What `t` holds now. Nothing for a version of a shared teammate, whose place the shared one takes.
    pub fn holds(&self, t: &Target) -> Holds {
        if t.reset {
            return Holds::default();
        }
        if t.by_id {
            return self.bot_holds(t);
        }
        let is = |r: Option<&Obj>| r.is_some_and(|r| name_of(r) == t.name);
        let does = |slug: Option<&str>, job: &str| self.job_of(slug, job).is_some_and(|r| name_of(&r) == t.name);
        let everywhere = t.level == Level::Global;
        let global = read_global(&self.dir.root);
        let mut h = Holds {
            default_everywhere: everywhere && ["default", "coreAgent"].iter().any(|k| global.as_ref().and_then(|g| text(g, k)) == Some(t.name.as_str())),
            alerts: everywhere && does(None, ALERTS),
            small: everywhere && does(None, SMALL),
            ..Default::default()
        };
        for b in &t.boards {
            let who = self.who(b);
            if who.is_waiting() {
                continue;
            }
            if is(who.default()) || who.starter() == Some(t.name.as_str()) {
                h.default_on.push(b.clone());
            }
            if does(Some(b), SMALL) && (!h.small || board_job(self.profile_map(b).as_ref()) == Some(t.name.as_str())) {
                h.small_on.push(b.clone());
            }
            // A board without a default works by its AI settings, also with no teammate at all.
            if who.default().is_some() && who.rows.iter().all(|r| name_of(r) == t.name) {
                h.last_on.push(b.clone());
            }
        }
        h
    }

    /// Who could take job `job` ("alerts", "small", or None for work at a desk or a schedule) from `t` on board `slug`
    /// (None: for all boards), by name, the AIs' order aside; the default first.
    pub fn takers(&self, t: &Target, slug: Option<&str>, job: Option<&str>) -> Vec<String> {
        if t.by_id {
            return self.bot_takers(t, slug, job);
        }
        let ais = self.ais();
        let (rows, default) = match slug {
            Some(b) => {
                let who = self.who(b);
                (who.rows.clone(), who.default().map(|r| name_of(r).to_string()))
            }
            None => {
                let rows = self.level_presets(None);
                let who = Who::new(rows.clone(), read_global(&self.dir.root).as_ref(), None);
                (rows, who.default().map(|r| name_of(r).to_string()))
            }
        };
        let ai = |r: &Obj| text(&runs_on(r, &ais), "provider").and_then(ai_id).unwrap_or(CLAUDE);
        let mut out: Vec<(bool, String)> = rows
            .iter()
            .filter(|r| name_of(r) != t.name && name_of(r) != MAIN_PRESET)
            .filter(|r| job.is_none_or(|j| job_refusal(j, ai(r)).is_none()))
            .map(|r| (default.as_deref() != Some(name_of(r)), name_of(r).to_string()))
            .collect();
        out.sort();
        out.dedup();
        out.into_iter().map(|(_, n)| n).collect()
    }

    /// The squads that have a seat for `t`: what each becomes without it. The squads the board comes with name gallery
    /// entries and stay, so automatic reviews go on as before.
    pub(super) fn squads_without(&self, t: &Target) -> Vec<Value> {
        if t.reset {
            return Vec::new();
        }
        let mut levels: Vec<Option<String>> = if t.level == Level::Global { vec![None] } else { Vec::new() };
        levels.extend(t.boards.iter().cloned().map(Some));
        let mut out = Vec::new();
        for l in levels {
            let own = match &l {
                Some(b) => self.own_teammates(b),
                None => self.level_presets(None),
            };
            for squad in self.level_templates(l.as_deref()) {
                let roster = squad.get("roster").and_then(Value::as_array).cloned().unwrap_or_default();
                let rest = if t.by_id { self.without_bot(t, l.as_deref(), &roster) } else { seats::without(&roster, &own, &t.name) };
                let Some(rest) = rest else { continue };
                // Nobody but the ticket's own teammate left: no squad.
                let left = rest.iter().any(|e| e.get("preset").and_then(Value::as_str) != Some(MAIN_PRESET));
                let now = left.then(|| {
                    let mut s = squad.clone();
                    s.insert("roster".into(), Value::Array(rest));
                    s
                });
                out.push(json!({ "board": l, "name": name_of(&squad), "label": squad.get("label"), "was": squad, "now": now }));
            }
        }
        out
    }

    /// The squads that lose a seat, by their plain names.
    pub fn squads_of(&self, t: &Target) -> Vec<Value> {
        self.squads_without(t).iter().map(|s| json!({ "name": s["name"], "label": s["label"], "board": s["board"], "goes": s["now"].is_null() })).collect()
    }

    /// The whole change of the team's files for deleting `t`, with who takes over: `{picks, squads, rows, memory}`.
    pub fn plan_removal(&self, t: &Target, to: &Takers) -> Result<Value, Fail> {
        if t.by_id {
            return self.plan_bot(t, to);
        }
        let h = self.holds(t);
        let global = read_global(&self.dir.root).unwrap_or_default();
        let mut picks = Vec::new();
        let mut pick = |board: Option<&str>, key: &str, was: Option<&str>, now: Option<&str>| picks.push(json!({ "board": board, "key": key, "was": was, "now": now }));
        if !t.reset {
            let gjob = |k: &str| global.get("jobs").and_then(|j| j.get(k)).and_then(Value::as_str);
            let me = Some(t.name.as_str());
            let legacy = global.get("default").and_then(Value::as_str) == me && t.level == Level::Global;
            let core = global.get("coreAgent").and_then(Value::as_str) == me && t.level == Level::Global;
            if t.level == Level::Global {
                if core {
                    pick(None, "coreAgent", me, to.default.as_deref());
                }
                if legacy {
                    pick(None, "default", me, to.default.as_deref());
                }
                for (k, mine, next) in [(ALERTS, h.alerts, &to.alerts), (SMALL, h.small, &to.small)] {
                    if mine || gjob(k) == me {
                        pick(None, k, gjob(k), next.as_deref());
                    }
                }
                // A board with its own teammate of the name means that one, now said by itself.
                for b in self.boards().into_iter().filter(|b| !t.boards.contains(b)) {
                    let p = self.profile_map(&b);
                    if core && p.as_ref().and_then(|p| text(p, "coreOverride")).is_none() {
                        pick(Some(&b), "coreOverride", None, me);
                    }
                    if legacy && p.as_ref().and_then(|p| text(p, DEFAULT_KEY)).is_none() && !self.who(&b).is_waiting() {
                        pick(Some(&b), "default", None, me);
                    }
                    if gjob(SMALL) == me && board_job(p.as_ref()).is_none() {
                        pick(Some(&b), SMALL, None, me);
                    }
                }
            }
            for b in &t.boards {
                let p = self.profile_map(b);
                let (own, job) = (p.as_ref().and_then(|p| text(p, DEFAULT_KEY)), board_job(p.as_ref()));
                if p.as_ref().and_then(|p| text(p, "coreOverride")) == me {
                    pick(Some(b), "coreOverride", me, to.default.as_deref());
                }
                if own == me || (!legacy && self.who(b).default().map(name_of) == me) {
                    pick(Some(b), "default", own, to.default.as_deref());
                }
                if job == me || h.small_on.contains(b) {
                    pick(Some(b), SMALL, job, to.small_on.get(b).map(String::as_str));
                }
            }
        }
        let mut rows = Vec::new();
        if t.with_own || t.level == Level::Board {
            rows.push(json!({ "board": t.board, "row": self.raw_row(Some(&t.board), &t.name)? }));
        }
        if t.level == Level::Global {
            rows.push(json!({ "board": null, "row": self.raw_row(None, &t.name)? }));
        }
        let memory = (!t.reset).then(super::memory::new_aside);
        Ok(json!({ "picks": picks, "squads": self.squads_without(t), "rows": rows, "memory": memory }))
    }

    /// The teammate as its file has it, also fields this version doesn't know.
    fn raw_row(&self, board: Option<&str>, name: &str) -> Result<Value, Fail> {
        let file = self.level_file(board, "huddle-presets.json");
        let list = read_list_strict(&file).map_err(|e| Fail::new(500, e))?;
        list.into_iter().find(|r| r.get("name").and_then(Value::as_str) == Some(name)).ok_or_else(|| Fail::new(409, format!("@{name} changed meanwhile: look again, then delete it")))
    }

    /// Does plan `p` for the teammate `name` at `level` (asked on board `slug`): picks, squads, what it learned, its row
    /// last. Again after a stop: only what is still to do.
    pub fn apply_removal(&self, slug: &str, name: &str, level: Level, p: &Value) -> Result<(), Fail> {
        self.put_picks(each_pick(p).map(|x| (x, &x["was"], &x["now"])))?;
        {
            let _w = WRITES.lock();
            self.take_seats(p)?;
            let rows: Vec<&Value> = p["rows"].as_array().into_iter().flatten().collect();
            let (last, first) = rows.split_last().map(|(l, f)| (Some(*l), f)).unwrap_or((None, &[]));
            for r in first {
                self.drop_row(r["board"].as_str(), name)?;
            }
            // Before the row goes: a teammate made under the name right after starts with nothing.
            if let Some(id) = p["memory"].as_str() {
                self.set_aside_memory_as(slug, level, name, id)?;
            }
            if let Some(r) = last {
                self.drop_row(r["board"].as_str(), name)?;
            }
            if Self::is_bot(p) {
                self.drop_bot(&p["bot"])?;
            }
        }
        self.teammate_changed(slug, level, None);
        Ok(())
    }

    /// Takes `apply_removal` back, as far as it came: the row first, then what it learned, squads and picks. `plans`: those
    /// of every deletion kept, oldest first; `plans[at]` is the one to take back. What the others say about its squads
    /// and picks changes along (the caller saves them).
    pub fn undo_removal(&self, slug: &str, level: Level, plans: &mut [Value], at: usize) -> Result<(), Fail> {
        self.restore_removal(slug, level, plans, at, false)
    }

    /// A fresh undo must not consume the record if another save claimed the
    /// name. Recovery and rollback may already have restored some rows.
    pub fn restore_removal(&self, slug: &str, level: Level, plans: &mut [Value], at: usize, fresh: bool) -> Result<(), Fail> {
        let _n = self.naming_closed();
        let p = &plans[at].clone();
        {
            let _w = WRITES.lock();
            if fresh && self.name_taken(p) {
                return Err(Fail::new(409, "A new teammate has that name. Rename it before undoing."));
            }
            if Self::is_bot(p) {
                self.bring_back_bot(plans, at)?;
            }
            for r in p["rows"].as_array().into_iter().flatten().rev() {
                let (board, row) = (r["board"].as_str(), r["row"].as_object().cloned().unwrap_or_default());
                if layers::find(&self.level_presets(board), name_of(&row)).is_none() {
                    self.add_rows(board, vec![row])?;
                }
            }
            if let Some(id) = p["memory"].as_str() {
                match self.put_back_memory(id) {
                    Err(e) if e.status != 404 => return Err(e),
                    _ => {}
                }
            }
            self.seats_back(plans, at)?;
        }
        let (_, later) = plans.split_at_mut(at + 1);
        let held: Vec<Value> = each_pick(p).map(|x| handed_on::take_out(x, later.iter_mut().filter_map(|l| l.get_mut("picks")))).collect();
        self.put_picks(each_pick(p).zip(&held).map(|(x, held)| (x, held, &x["was"])))?;
        self.teammate_changed(slug, level, None);
        Ok(())
    }

    /// Whether somebody has the name again on a level the plan took it from.
    pub fn name_taken(&self, p: &Value) -> bool {
        if Self::is_bot(p) {
            return self.bot_name_taken(p);
        }
        p["rows"].as_array().into_iter().flatten().any(|r| layers::find(&self.level_presets(r["board"].as_str()), r["row"]["name"].as_str().unwrap_or("")).is_some())
    }

    fn drop_row(&self, board: Option<&str>, name: &str) -> Result<(), Fail> {
        let file = self.level_file(board, "huddle-presets.json");
        let mut list = read_list_strict(&file).map_err(|e| Fail::new(500, e))?;
        let n = list.len();
        list.retain(|r| r.get("name").and_then(Value::as_str) != Some(name));
        if list.len() == n {
            return Ok(());
        }
        let list = Value::Array(list);
        write_json(&file, &list, formats::HUDDLE_PRESETS).map_err(|e| Fail::new(500, e.to_string()))?;
        self.keep_rows(&file, list.as_array().map(Vec::as_slice).unwrap_or_default());
        Ok(())
    }

    /// Each pick `(entry, from, to)` that reads `from` gets `to`.
    fn put_picks<'a>(&self, picks: impl Iterator<Item = (&'a Value, &'a Value, &'a Value)>) -> Result<(), Fail> {
        for (x, from, to) in picks {
            let key = x["key"].as_str().unwrap_or("");
            match x["board"].as_str() {
                Some(b) if !self.has_board(b) => {}
                Some(b) => self.patch_board(b, |m, _| swap(m, key, JOBS_KEY, DEFAULT_KEY, from, to))?,
                None if key.starts_with(TASK) => self.put_task_defaults(|m| swap(m, key, JOBS_KEY, DEFAULT_KEY, from, to))?,
                None => {
                    let _w = WRITES.lock();
                    self.patch_global(|m| swap(m, key, "jobs", "default", from, to))?;
                }
            }
        }
        Ok(())
    }

    /// Each squad that reads as it was becomes what is left of it. Called under `WRITES`.
    fn take_seats(&self, p: &Value) -> Result<(), Fail> {
        for x in p["squads"].as_array().into_iter().flatten() {
            self.put_squad(x, |cur| if *cur == x["was"] { x["now"].clone() } else { cur.clone() })?;
        }
        Ok(())
    }

    /// The seats `take_seats` took for `plans[at]`, back in each squad as it is now and in the other plans
    /// (`seats_back.rs`). Called under `WRITES`.
    fn seats_back(&self, plans: &mut [Value], at: usize) -> Result<(), Fail> {
        for x in plans[at]["squads"].as_array().cloned().unwrap_or_default() {
            let mut es: Vec<(usize, &mut Value)> =
                plans.iter_mut().enumerate().filter_map(|(i, p)| Some((i, p["squads"].as_array_mut()?.iter_mut().find(|e| seats_back::same(e, &x))?))).collect();
            let Some(mine) = es.iter().position(|(i, _)| *i == at) else { continue };
            let mut es: Vec<&mut Value> = es.iter_mut().map(|(_, e)| &mut **e).collect();
            self.put_squad(&x, |cur| seats_back::undo(cur, &mut es, mine))?;
        }
        Ok(())
    }

    /// Squad `x["name"]` on `x["board"]` becomes what `to` makes of it (null: not there).
    fn put_squad(&self, x: &Value, to: impl FnOnce(&Value) -> Value) -> Result<(), Fail> {
        let (board, name) = (x["board"].as_str(), x["name"].as_str().unwrap_or(""));
        if board.is_some_and(|b| !self.has_board(b)) {
            return Ok(());
        }
        let mut list = self.level_templates(board);
        let i = list.iter().position(|s| name_of(s) == name);
        let cur = seats_back::as_value(i.map(|i| &list[i]));
        let next = to(&cur);
        if next == cur {
            return Ok(());
        }
        match (i, next) {
            (Some(i), Value::Object(s)) => list[i] = s,
            (None, Value::Object(s)) => list.push(s),
            (Some(i), _) => {
                list.remove(i);
            }
            (None, _) => return Ok(()),
        }
        self.write_list(&self.level_file(board, "huddle-templates.json"), &list)
    }

    /// Why nobody can be deleted here now: the board waits for its teammates to be set up.
    pub fn waits(&self, slug: &str) -> Option<&'static str> {
        self.who(slug).is_waiting().then_some(WAITING)
    }
}

pub(super) fn each_pick(p: &Value) -> impl Iterator<Item = &Value> {
    p["picks"].as_array().into_iter().flatten()
}

/// The board's own pick for the small jobs.
pub(super) fn board_job(p: Option<&Map<String, Value>>) -> Option<&str> {
    p?.get(JOBS_KEY)?.get(SMALL)?.as_str().filter(|s| !s.is_empty())
}

/// `m`'s pick `key` ("default", "task:<kind>", or a job in `jobs_key`) from `from` to `to`; anything else it reads stays.
fn swap(m: &mut Map<String, Value>, key: &str, jobs_key: &str, default_key: &str, from: &Value, to: &Value) {
    let set = |m: &mut Map<String, Value>, k: &str| {
        if m.get(k).unwrap_or(&Value::Null) != from {
            return;
        }
        if to.is_null() {
            m.shift_remove(k);
        } else {
            m.insert(k.into(), to.clone());
        }
    };
    if key == "coreAgent" || key == "coreOverride" {
        if key == "coreAgent" && m.get(key) == Some(from) && from != to {
            super::ai_rows::bump_core(m);
        }
        return set(m, key);
    }
    if key == "default" {
        return set(m, default_key);
    }
    let (jobs_key, key) = key.strip_prefix(TASK).map_or((jobs_key, key), |kind| ("taskModels", kind));
    let mut jobs = m.get(jobs_key).and_then(Value::as_object).cloned().unwrap_or_default();
    set(&mut jobs, key);
    if jobs.is_empty() {
        m.shift_remove(jobs_key);
    } else {
        m.insert(jobs_key.into(), Value::Object(jobs));
    }
}
