//! Repeating schedules (`src/schedules/scheduler.ts`): each tick, every switched-on schedule whose `nextRunAt` has
//! passed creates a ticket that runs right away (or a task of a feature). Runs missed while the board was off fire once
//! on the first tick, then the schedule moves on from now. Plus the list's figures (`src/api/schedules.ts`: spend over
//! 7 days, quiet checks per day, who paused it) and a quiet run's prompt context (`scheduleContext`).

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Value, json};

use super::cron;
use super::files::Obj;
use super::runs_on;
use super::text::{fill_title, links_in, quiet_days, schedule_spend};
use crate::index::desk;
use crate::index::ticket::Tk;
use super::{Fail, Schedules, fail, js_str, now_iso, obj, st};
use crate::runs::js;

/// A due time older than this when the scheduler sees it was missed.
pub(super) const MISSED_AFTER_MS: f64 = 90_000.0;
const HISTORY_LIMIT: usize = 100;
/// Old prompt, title or cron kept in an "updated" history entry, cut to this many characters.
const PREVIOUS_MAX: usize = 2000;
const EDITABLE: [&str; 15] = ["name", "title", "body", "mode", "cron", "enabled", "skipIfRunning", "tags", "quiet", "model", "teammate", "provider", "effort", "partOf", "browsers"];

static MODEL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._\-\[\]]{0,79}$").unwrap());
pub(crate) static ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,80}$").unwrap());

/// The hidden schedule follows Look around settings. Direct schedule edits would be lost.
fn not_look(s: &Obj) -> Result<(), Fail> {
    if super::look::is_look(s) {
        return Err(fail(409, "This is Look around of a teammate. Use bot_routines or the teammate's Look around window to change it."));
    }
    Ok(())
}

/// Who made an edit: "user" or `{ticketId}`.
/// Who changed a schedule: the user, or a ticket's run; `board` when that ticket is on another board.
pub fn editor(run: Option<&str>, board: Option<&str>) -> Value {
    match (run, board) {
        (Some(t), Some(b)) => json!({ "ticketId": t, "board": b }),
        (Some(t), None) => json!({ "ticketId": t }),
        (None, _) => Value::from("user"),
    }
}

/// The board an editor's ticket is on: its own `board`, else the schedule's.
fn editor_board<'a>(by: &'a Value, slug: &'a str) -> &'a str {
    by.get("board").and_then(Value::as_str).filter(|b| !b.is_empty()).unwrap_or(slug)
}

fn editor_text(by: &Value) -> String {
    match (by.get("ticketId").and_then(Value::as_str), by.get("board").and_then(Value::as_str)) {
        (Some(t), Some(b)) => format!("ticket {t} on board {b}"),
        (Some(t), None) => format!("ticket {t}"),
        _ => "the user".into(),
    }
}

/// `str(v, fallback)`: the fallback when the field is missing, else `String(v ?? "")`.
fn text_or(input: &Obj, k: &str, fallback: &str) -> String {
    match input.get(k) {
        None => fallback.to_string(),
        Some(v) => js_str(v),
    }
}

impl Schedules {
    fn emit_schedule(&self, slug: &str, id: &str, s: Option<&Obj>) {
        self.emit(json!({ "type": "schedule.updated", "profile": slug, "id": id, "schedule": s.cloned().map(Value::Object).unwrap_or(Value::Null) }));
    }

    pub(super) fn next_run_at(&self, expr: &str) -> Option<String> {
        let c = cron::parse(expr).ok()?;
        cron::next_fire(&c, self.now()).map(ckanban_core::time::iso)
    }

    /// `activeTicket`: the schedule's previous ticket while it is still queued or running.
    pub fn active_ticket(&self, slug: &str, id: &str) -> Option<String> {
        self.ticket_where(slug, id, |_| false)
    }

    /// The schedule's ticket that isn't finished: `active_ticket`, or one that rests at a usage limit and goes on by
    /// itself after it.
    pub(super) fn unfinished_ticket(&self, slug: &str, id: &str) -> Option<String> {
        self.ticket_where(slug, id, |t| desk::rest(t).is_some_and(|(_, by_itself)| by_itself))
    }

    fn ticket_where(&self, slug: &str, id: &str, also: impl Fn(&Tk) -> bool) -> Option<String> {
        let list = self.d.tickets.list(slug);
        list.tickets
            .iter()
            .find(|t| t.s("scheduleId") == Some(id) && (t.status == "ready" || t.status == "in_progress" || self.d.runs.is_running(slug, &t.id) || also(t)))
            .map(|t| t.id.clone())
    }

    /// `view`: the schedule with its cron in words, whether a run is going, and its feature's title.
    pub fn schedule_view(&self, slug: &str, s: &Obj) -> Obj {
        self.view_with_active(slug, s, self.active_ticket(slug, st(s, "id")).is_some())
    }

    fn view_with_active(&self, slug: &str, s: &Obj, active: bool) -> Obj {
        let mut v = s.clone();
        v.insert("summary".into(), cron::describe(st(s, "cron")).into());
        v.insert("active".into(), active.into());
        // Its teammate's name to show: `teammate` may be a permanent id. Left out when it is gone or has none.
        if let Some(key) = s.get("teammate").and_then(Value::as_str).filter(|t| !t.is_empty()) {
            let who = self.team.get().map(|t| t.who(slug));
            let handle = crate::runloop::seat::display_handle(who.as_deref(), key);
            if !handle.is_empty() {
                v.insert("teammateHandle".into(), handle.into());
            }
        }
        if js::truthy(s.get("partOf")) {
            v.insert("partOfTitle".into(), self.title_of(slug, st(s, "partOf")).map(Value::from).unwrap_or(Value::Null));
        }
        v
    }

    /// The list's row: the view plus spend over 7 days, quiet checks per day and, for a paused one, when and by whom.
    pub fn schedule_row(&self, slug: &str, s: &Obj) -> Obj {
        self.row_with_active(slug, s, self.active_ticket(slug, st(s, "id")).is_some())
    }

    pub(super) fn row_with_active(&self, slug: &str, s: &Obj, active: bool) -> Obj {
        let h = self.files.history_digest(slug, st(s, "id"));
        let cost_of = |tid: &str| if self.d.tickets.get(slug, tid).is_some() { self.spend.ticket(slug, tid).cost_usd } else { 0.0 };
        let from = ckanban_core::time::iso(self.now() - 7.0 * 86_400_000.0);
        let mut v = self.view_with_active(slug, s, active);
        let spend = schedule_spend(&h.recent, &from, &cost_of);
        v.insert("spend7dUsd".into(), ckanban_core::jsnum::num(spend));
        // The same spend as plan % at the recent dollar → % rate (`plan.rs`); null without window history.
        let plan = crate::extras::plan::meter().map_or(serde_json::Value::Null, |m| m.usd_to_plan(spend, self.now()));
        v.insert("spend7dPlan".into(), plan);
        v.insert("quietPerDay".into(), Value::Array(quiet_days(&h.quiet_per_day).into_iter().take(7).collect()));
        // The newest fired ticket's model: the version it really used, and whether Claude said the schedule's model is
        // gone (only while the schedule still names that model). One ticket lookup in the index per row.
        let last = h.last_fired.iter().rev().find_map(|e| e.get("ticketId").and_then(Value::as_str)).and_then(|tid| self.d.tickets.get(slug, tid));
        if let Some(t) = last {
            if let Some(m) = t.s("lastModel") {
                v.insert("lastModel".into(), m.into());
            }
            if let Some(g) = t.s("modelGone").filter(|g| Some(*g) == s.get("model").and_then(Value::as_str)) {
                v.insert("modelGone".into(), g.into());
            }
        }
        // A teammate schedule: the teammate's AI now (`teammateAi`), or `teammateGone` when it no longer exists (it
        // doesn't fire then). The team's small files are read only for such a row.
        if let Some(tm) = s.get("teammate").and_then(Value::as_str).filter(|t| !t.is_empty()) {
            let team = self.teammates(slug);
            match runs_on::find(&team, tm) {
                Some(p) => {
                    let (provider, model, effort) = runs_on::teammate_ai(p);
                    v.insert("teammateAi".into(), json!({ "provider": provider, "model": model, "effort": effort }));
                }
                None => {
                    v.insert("teammateGone".into(), Value::Bool(true));
                }
            }
        }
        // Whose job it is, also when it only names an AI or nobody (`runs_on::worker`).
        if let Some(w) = self.team.get().and_then(|t| runs_on::worker(s, &t.who(slug))) {
            v.insert("runsAs".into(), w.name.into());
        }
        if !js::truthy(s.get("enabled"))
            && let Some((at, by)) = h.last_pause
        {
            v.insert("pausedAt".into(), at.into());
            let by = match by.get("ticketId").and_then(Value::as_str) {
                Some(t) => {
                    let board = editor_board(&by, slug);
                    let mut v = json!({ "ticketId": t, "title": self.title_of(board, t) });
                    if board != slug {
                        v["board"] = board.into();
                    }
                    v
                }
                None => Value::from("user"),
            };
            v.insert("pausedBy".into(), by);
        }
        v
    }

    pub fn list_schedule_rows(&self, slug: &str) -> Vec<Value> {
        self.files.list_schedules(slug).iter().map(|s| Value::Object(self.schedule_row(slug, s))).collect()
    }

    /// `validate`: the editable fields in Bun's order, over `base` for an edit.
    fn validate_schedule(&self, slug: &str, input: &Obj, base: Option<&Obj>) -> Result<Obj, Fail> {
        let b = |k: &str| base.map(|b| st(b, k)).unwrap_or("");
        let name = js::trim(&text_or(input, "name", b("name"))).to_string();
        let title = js::trim(&text_or(input, "title", b("title"))).to_string();
        let cron_expr = js::squash_ws(js::trim(&text_or(input, "cron", b("cron"))));
        if name.is_empty() {
            return Err(fail(400, "name is required"));
        }
        if title.is_empty() {
            return Err(fail(400, "ticket title is required"));
        }
        if cron_expr.is_empty() {
            return Err(fail(400, "cron expression is required"));
        }
        if let Some(e) = cron::error(&cron_expr) {
            return Err(fail(400, format!("invalid cron expression: {e}")));
        }
        let base_or = |k: &str, d: Value| base.and_then(|b| b.get(k)).filter(|v| !v.is_null()).cloned().unwrap_or(d);
        let mode = match input.get("mode") {
            None => base_or("mode", "auto".into()),
            Some(v) => Value::from(if v.as_str() == Some("interview") { "interview" } else { "auto" }),
        };
        let mut model = base_or("model", Value::Null);
        if let Some(v) = input.get("model") {
            let m = if v.is_null() { String::new() } else { js::trim(&js_str(v)).to_string() };
            if !m.is_empty() && !MODEL_RE.is_match(&m) {
                return Err(fail(400, format!("invalid model \"{m}\": use sonnet, opus, haiku or a model id")));
            }
            model = if m.is_empty() { Value::Null } else { m.into() };
        }
        // Runs on: a teammate, or an AI with its model and effort (`runs_on`).
        let runs_on = {
            let ai_touched = ["provider", "model", "effort"].iter().any(|k| input.contains_key(*k));
            let ais = if ai_touched { self.d.runs.ai_infos() } else { Vec::new() };
            let names: Vec<String> = if let Some(w) = self.team.get().map(|t| t.who(slug)).filter(|w| w.personal) {
                w.rows.iter().filter_map(|r| r.get("name")?.as_str().map(str::to_owned)).collect()
            } else if js::truthy(input.get("teammate")) {
                self.teammates(slug).iter().filter_map(|p| p.get("name").and_then(Value::as_str).map(str::to_string)).collect()
            } else {
                Vec::new()
            };
            runs_on::check(input, base, model.as_str().map(str::to_string), &ais, &names).map_err(|e| fail(400, e))?
        };
        let mut part_of = base_or("partOf", Value::Null);
        if let Some(v) = input.get("partOf") {
            let p = if v.is_null() { String::new() } else { js::trim(&js_str(v)).to_string() };
            if !p.is_empty() && !ID_RE.is_match(&p) {
                return Err(fail(400, format!("invalid partOf \"{p}\": use a ticket id")));
            }
            part_of = if p.is_empty() { Value::Null } else { p.into() };
        }
        // The browsers its tickets get (a ticket's `browsers` list, checked the same way); null or [] is none.
        let mut browsers = base_or("browsers", Value::Null);
        if let Some(v) = input.get("browsers") {
            browsers = match v {
                Value::Null => Value::Null,
                Value::Array(a) if a.is_empty() => Value::Null,
                v => self.d.tickets.hooks().browsers(slug, false, Some(v), None).map_err(|(st, m)| fail(st, m))?.1,
            };
        }
        let flag = |k: &str, d: bool| match input.get(k) {
            None => base_or(k, d.into()),
            Some(v) => Value::Bool(*v == Value::Bool(true)),
        };
        let mut out = Obj::new();
        out.insert("name".into(), name.into());
        out.insert("title".into(), title.into());
        out.insert("cron".into(), cron_expr.into());
        out.insert("mode".into(), mode);
        out.insert("body".into(), text_or(input, "body", b("body")).into());
        out.insert("enabled".into(), flag("enabled", true));
        out.insert("skipIfRunning".into(), flag("skipIfRunning", true));
        let tags = match input.get("tags") {
            None => base_or("tags", json!([])),
            Some(v) => json!(crate::tickets::norm::normalize_tags(Some(v))),
        };
        out.insert("tags".into(), tags);
        out.insert("quiet".into(), flag("quiet", false));
        runs_on::put(&mut out, &runs_on);
        if let Some(old) = base.filter(|b| b.get("teammate").is_some_and(Value::is_string) && b.get("teammate") == out.get("teammate")) {
            for k in ["provider", "model", "effort"] {
                if let Some(v) = old.get(k).filter(|v| v.is_string()) {
                    out.insert(k.into(), v.clone());
                }
            }
        }
        if let Some(w) = self.team.get().map(|t| t.who(slug)).filter(|w| w.personal)
            && runs_on.teammate.is_none()
            && (base.is_none()
                || ["teammate", "provider"].iter().any(|k| out.get(*k).and_then(Value::as_str) != base.unwrap().get(*k).and_then(Value::as_str)))
        {
            let agent = runs_on.provider.as_deref();
            let r = match agent {
                Some(_) => None,
                None => w.starter().and_then(|n| w.choice(n)),
            }
            .ok_or_else(|| fail(409, "Choose a saved teammate for this schedule"))?;
            out.insert("teammate".into(), r["name"].clone());
        }
        out.insert("partOf".into(), part_of);
        out.insert("browsers".into(), browsers);
        Ok(out)
    }

    pub fn get_schedule(&self, slug: &str, id: &str) -> Result<Obj, Fail> {
        self.files.get_schedule(slug, id).ok_or_else(|| fail(404, format!("schedule {id} not found")))
    }

    fn log_edit(&self, slug: &str, id: &str, action: &str, fields: Vec<String>, by: &Value, previous: Option<Obj>) {
        let mut e = obj(json!({ "at": now_iso(), "kind": "edited", "action": action, "fields": fields, "by": by }));
        if let Some(p) = previous.filter(|p| !p.is_empty()) {
            e.insert("previous".into(), Value::Object(p));
        }
        self.files.append_history(slug, id, &Value::Object(e));
    }

    /// `checkPartOf`: a feature picked for the runs must be one they can go into now.
    fn check_part_of(&self, slug: &str, input: &Obj, fields: &Obj) -> Result<(), Fail> {
        if !input.contains_key("partOf") {
            return Ok(());
        }
        let p = st(fields, "partOf");
        if p.is_empty() {
            return Ok(());
        }
        self.task_place_for(slug, p).map(|_| ()).map_err(|e| fail(400, format!("partOf: {e}")))
    }

    pub fn create_schedule(&self, slug: &str, input: &Obj, by: &Value) -> Result<Obj, Fail> {
        // A teammate it names isn't deleted between the check and the save.
        let team = self.team.get().cloned();
        let _n = team.as_ref().map(|t| t.naming());
        // Edits wait for a tick or run now in progress, which re-reads each schedule before it moves it on.
        let _g = self.fire_lock.lock();
        let fields = self.validate_schedule(slug, input, None)?;
        self.check_part_of(slug, input, &fields)?;
        let at = now_iso();
        let enabled = fields.get("enabled") == Some(&Value::Bool(true));
        let next = if enabled { self.next_run_at(st(&fields, "cron")) } else { None };
        let mut s = Obj::new();
        s.insert("id".into(), ckanban_core::atomic::new_id().into());
        s.extend(fields);
        runs_on::strip_unset(&mut s);
        s.insert("createdAt".into(), at.clone().into());
        s.insert("updatedAt".into(), at.into());
        s.insert("lastFiredAt".into(), Value::Null);
        s.insert("lastError".into(), Value::Null);
        s.insert("nextRunAt".into(), next.map(Value::from).unwrap_or(Value::Null));
        self.files.save_schedule(slug, &s).map_err(|e| fail(500, e))?;
        let id = st(&s, "id").to_string();
        self.log_edit(slug, &id, "created", vec![], by, None);
        self.emit_schedule(slug, &id, Some(&s));
        Ok(s)
    }

    pub fn update_schedule(&self, slug: &str, id: &str, input: &Obj, by: &Value) -> Result<Obj, Fail> {
        let team = self.team.get().cloned();
        let _n = team.as_ref().map(|t| t.naming());
        let _g = self.fire_lock.lock();
        let current = self.get_schedule(slug, id)?;
        not_look(&current)?;
        let fields = self.validate_schedule(slug, input, Some(&current))?;
        self.check_part_of(slug, input, &fields)?;
        let mut next = current.clone();
        for (k, v) in fields {
            next.insert(k, v);
        }
        // A schedule that never had them keeps its file as it was.
        runs_on::strip_unset(&mut next);
        next.insert("updatedAt".into(), now_iso().into());
        let on = |o: &Obj| o.get("enabled") == Some(&Value::Bool(true));
        // Resuming starts from now (no backfill); edits that keep the timing keep the pending slot.
        if !on(&next) {
            next.insert("nextRunAt".into(), Value::Null);
        } else if !on(&current) || st(&next, "cron") != st(&current, "cron") || !js::truthy(current.get("nextRunAt")) {
            let n = self.next_run_at(st(&next, "cron"));
            next.insert("nextRunAt".into(), n.map(Value::from).unwrap_or(Value::Null));
        }
        self.files.save_schedule(slug, &next).map_err(|e| fail(500, e))?;
        let nul = |o: &Obj, k: &str| o.get(k).cloned().unwrap_or(Value::Null);
        let changed: Vec<String> = EDITABLE
            .iter()
            .filter(|k| match **k {
                "tags" => {
                    let j = |o: &Obj| o.get("tags").and_then(Value::as_array).map(|a| a.iter().map(js::to_string).collect::<Vec<_>>().join(",")).unwrap_or_default();
                    j(&next) != j(&current)
                }
                "quiet" => js::truthy(next.get("quiet")) != js::truthy(current.get("quiet")),
                "model" | "teammate" | "provider" | "effort" | "partOf" | "browsers" => nul(&next, k) != nul(&current, k),
                k => match (next.get(k), current.get(k)) {
                    (Some(a), Some(b)) => !js::strict_eq(a, b),
                    (None, None) => false,
                    _ => true,
                },
            })
            .map(|k| k.to_string())
            .collect();
        if !changed.is_empty() {
            let toggle = changed.len() == 1 && changed[0] == "enabled";
            let mut previous = Obj::new();
            for k in ["title", "body", "cron"] {
                if changed.iter().any(|c| c == k) {
                    previous.insert(k.into(), js::head16(st(&current, k), PREVIOUS_MAX).into());
                }
            }
            // Which browsers it had, in words, so the history shows who moved it from which browser.
            if changed.iter().any(|c| c == "browsers") {
                previous.insert("browsers".into(), picks_text(current.get("browsers")).into());
            }
            let action = if toggle { if on(&next) { "resumed" } else { "paused" } } else { "updated" };
            self.log_edit(slug, id, action, changed, by, Some(previous));
        }
        self.emit_schedule(slug, id, Some(&next));
        Ok(next)
    }

    /// A teammate was renamed: every schedule on `boards` that runs as `old` runs as `new` now (one "updated" History
    /// entry each, by the user). Answers what changed as `<board>:<id>`. Reads each board's schedule list (small,
    /// kept by mtime).
    pub fn rename_teammate(&self, old: &str, new: &str, boards: &[String]) -> Vec<String> {
        let _g = self.fire_lock.lock();
        let mut changed = Vec::new();
        for slug in boards {
            for listed in self.files.list_schedules(slug) {
                if listed.get("teammate").and_then(Value::as_str) != Some(old) {
                    continue;
                }
                let Some(mut s) = self.files.get_schedule(slug, st(&listed, "id")) else { continue };
                if s.get("teammate").and_then(Value::as_str) != Some(old) {
                    continue;
                }
                let id = st(&s, "id").to_string();
                s.insert("teammate".into(), new.into());
                s.insert("updatedAt".into(), now_iso().into());
                if let Err(e) = self.files.save_schedule(slug, &s) {
                    eprintln!("[schedules] can't save {slug}/{id} after a teammate rename: {e}");
                    continue;
                }
                let mut previous = Obj::new();
                previous.insert("teammate".into(), old.into());
                self.log_edit(slug, &id, "updated", vec!["teammate".into()], &Value::from("user"), Some(previous));
                self.emit_schedule(slug, &id, Some(&s));
                changed.push(format!("{slug}:{id}"));
            }
        }
        changed
    }

    /// A schedule gets another teammate (`runs_on::WORKER_FIELDS`): `to` where it still reads `from`, with an "updated"
    /// History entry by the user. False: somebody changed it meanwhile, or it is gone.
    pub fn hand_schedule(&self, slug: &str, id: &str, from: &Value, to: &Value) -> Result<bool, Fail> {
        let _g = self.fire_lock.lock();
        self.hand_schedule_held(slug, id, from, to)
    }

    /// No schedule fires, and none is created or edited, while the guard lives. Take `Team::naming` first, if at all.
    pub fn fires_held(&self) -> parking_lot::MutexGuard<'_, ()> {
        self.fire_lock.lock()
    }

    /// `hand_schedule` under `fires_held`.
    pub fn hand_schedule_held(&self, slug: &str, id: &str, from: &Value, to: &Value) -> Result<bool, Fail> {
        let Some(mut s) = self.files.get_schedule(slug, id) else { return Ok(false) };
        let was = runs_on::worker_fields(&s);
        if was != *from {
            return Ok(false);
        }
        for k in runs_on::WORKER_FIELDS {
            s.insert(k.into(), to.get(k).cloned().unwrap_or(Value::Null));
        }
        runs_on::strip_unset(&mut s);
        s.insert("updatedAt".into(), now_iso().into());
        self.files.save_schedule(slug, &s).map_err(|e| fail(500, e))?;
        let changed: Vec<String> = runs_on::WORKER_FIELDS.iter().filter(|k| was.get(*k) != Some(to.get(*k).unwrap_or(&Value::Null))).map(|k| k.to_string()).collect();
        let previous = obj(Value::Object(changed.iter().map(|k| (k.clone(), was[k.as_str()].clone())).collect()));
        self.log_edit(slug, id, "updated", changed, &Value::from("user"), Some(previous));
        self.emit_schedule(slug, id, Some(&s));
        Ok(true)
    }

    /// `remove`: the schedule and its history go (the server's log is the only trace).
    pub fn remove_schedule(&self, slug: &str, id: &str, by: &Value) -> Result<String, Fail> {
        let _g = self.fire_lock.lock();
        let s = self.get_schedule(slug, id)?;
        not_look(&s)?;
        eprintln!("schedule {slug}/{id} ({}) deleted by {}", st(&s, "name"), editor_text(by));
        self.files.delete_schedule(slug, id);
        self.emit_schedule(slug, id, None);
        Ok(st(&s, "name").to_string())
    }

    /// `history`: newest first, each fire, skip or edit with its ticket's current state (null once it's gone).
    pub fn schedule_history(&self, slug: &str, id: &str) -> Result<Vec<Value>, Fail> {
        self.get_schedule(slug, id)?;
        let mut want = HISTORY_LIMIT * 2;
        let shown = loop {
            let (entries, complete) = self.files.history_tail(slug, id, want);
            let s = |e: &Value, k: &str| e.get(k).and_then(Value::as_str).unwrap_or("").to_string();
            let quiet: HashSet<String> = entries.iter().filter(|e| s(e, "kind") == "quiet").map(|e| s(e, "ticketId")).collect();
            let shown: Vec<Value> = entries.into_iter().filter(|e| !(s(e, "kind") == "fired" && quiet.contains(&s(e, "ticketId")))).collect();
            if complete || shown.len() >= HISTORY_LIMIT {
                break shown;
            }
            want *= 4;
        };
        let start = shown.len().saturating_sub(HISTORY_LIMIT);
        Ok(shown[start..]
            .iter()
            .rev()
            .map(|e| {
                let kind = e.get("kind").and_then(Value::as_str).unwrap_or("");
                let tid = if kind == "fired" || kind == "skipped" {
                    e.get("ticketId").and_then(Value::as_str).map(str::to_string)
                } else if kind == "edited" {
                    e.get("by").and_then(|b| b.get("ticketId")).and_then(Value::as_str).map(str::to_string)
                } else {
                    None
                };
                // An edit by a run on another board: its ticket is looked up there.
                let board = if kind == "edited" { e.get("by").map_or(slug, |b| editor_board(b, slug)) } else { slug };
                let t = tid.and_then(|tid| self.d.tickets.get(board, &tid));
                let mut out = obj(e.clone());
                let ticket = match t {
                    Some(t) => {
                        let mut m = obj(json!({ "id": t.id, "title": t.title, "status": t.status }));
                        if let Some(o) = t.get("outcome") {
                            m.insert("outcome".into(), o.clone());
                        }
                        m.insert("running".into(), self.d.runs.is_running(board, &t.id).into());
                        Value::Object(m)
                    }
                    None => Value::Null,
                };
                out.insert("ticket".into(), ticket);
                Value::Object(out)
            })
            .collect())
    }

    /// `runNow`: fires now (skip-if-running applies); `by` is the run's ticket noted on the entry.
    pub fn run_schedule_now(&self, slug: &str, id: &str, by: Option<&str>) -> Result<Value, Fail> {
        let _naming = self.d.tickets.team().map(|t| t.naming());
        let _g = self.fire_lock.lock();
        let s = self.get_schedule(slug, id)?;
        not_look(&s)?;
        Ok(self.fire(slug, &s, "manual", self.now(), by, None))
    }

    pub(super) fn fire(&self, slug: &str, s: &Obj, trigger: &str, due: f64, by: Option<&str>, round_start: Option<Value>) -> Value {
        let now = self.now();
        let at = ckanban_core::time::iso(now);
        let sid = st(s, "id").to_string();
        let prev = if s.get("skipIfRunning") == Some(&Value::Bool(true)) { self.unfinished_ticket(slug, &sid) } else { None };
        let mut last_error = s.get("lastError").cloned().unwrap_or(Value::Null);
        let mut fired = false;
        let mut entry = match prev {
            Some(p) => obj(json!({ "at": at, "kind": "skipped", "trigger": trigger, "ticketId": p })),
            None => match self.fire_ticket(slug, s, now, due, round_start) {
                Ok((tid, note)) => {
                    last_error = Value::Null;
                    fired = true;
                    let mut e = obj(json!({ "at": at, "kind": "fired", "trigger": trigger, "ticketId": tid }));
                    if let Some(n) = note {
                        e.insert("note".into(), n.into());
                    }
                    e
                }
                Err(message) => {
                    eprintln!("schedule {slug}/{sid} ({}) could not create its ticket: {message}", st(s, "name"));
                    last_error = message.clone().into();
                    obj(json!({ "at": at, "kind": "error", "trigger": trigger, "message": message }))
                }
            },
        };
        if let Some(t) = by {
            entry.insert("by".into(), json!({ "ticketId": t }));
        }
        // The schedule may have been edited or deleted while the ticket was being created.
        if let Some(mut current) = self.files.get_schedule(slug, &sid) {
            self.files.append_history(slug, &sid, &Value::Object(entry.clone()));
            current.insert("lastError".into(), last_error);
            // `lastFiredAt: fired ? at : current.lastFiredAt` (a missing one stays missing).
            if fired {
                current.insert("lastFiredAt".into(), at.into());
            }
            if let Err(e) = self.files.save_schedule(slug, &current) {
                eprintln!("[schedules] can't save {slug}/{sid}: {e}");
            }
            self.emit_schedule(slug, &sid, Some(&current));
        }
        Value::Object(entry)
    }

    /// `due`: when it should have fired (its first start may wait for the online copy until 4 hours after).
    /// The schedule's ticket (a task of its feature when it has one), and the note when it got its own card instead.
    fn fire_ticket(&self, slug: &str, s: &Obj, now: f64, due: f64, round_start: Option<Value>) -> Result<(String, Option<String>), String> {
        match self.board_folder(slug) {
            Err((false, _)) => return Err(format!("board {slug} no longer exists")),
            Err((true, p)) => return Err(format!("board folder {p} does not exist")),
            Ok(_) => {}
        }
        // Who runs it (`runs_on`): a teammate as it is now, else the schedule's AI, model and effort.
        let mut extra = Obj::new();
        let w = self.team.get().map(|t| t.who(slug));
        let personal = w.as_ref().is_some_and(|w| w.personal);
        let named = s.get("teammate").and_then(Value::as_str).filter(|t| !t.is_empty());
        let inherited = w.as_ref().filter(|w| w.personal).and_then(|w| runs_on::worker(s, w));
        if personal && inherited.is_none() {
            return Err("Didn't run: choose a saved teammate".into());
        }
        let (provider, model, effort) = match inherited.as_ref().map(|x| x.name.as_str()).or(named) {
            Some(tm) => {
                let team = self.teammates(slug);
                let p = runs_on::find(&team, tm).ok_or_else(|| format!("Didn't run: @{tm} no longer exists"))?;
                let (provider, model, effort) = runs_on::teammate_ai(p);
                // A pin to an AI the user removed since says nothing any more, nor does the model that went with it.
                let unpinned = st(s, "provider") != provider && crate::provider::in_use::removed(st(s, "provider"));
                let field = |k: &str| s.get(k).and_then(Value::as_str).filter(|v| !v.is_empty() && !unpinned).map(str::to_owned);
                if personal && field("provider").is_some_and(|v| v != provider) {
                    return Err("Didn't run: the teammate changed Agent. Check the schedule pin.".into());
                }
                let model = field("model").or(model);
                let effort = field("effort").or(effort);
                extra.insert("teammate".into(), tm.into());
                extra.insert("teammatePrompt".into(), crate::team::presets::own_prompt(p).map(Value::from).unwrap_or(Value::Null));
                (Some(provider), model, effort)
            }
            None => {
                let text = |k: &str| s.get(k).and_then(Value::as_str).filter(|v| !v.is_empty()).map(str::to_string);
                let provider = text("provider");
                (provider, text("model"), text("effort"))
            }
        };
        if let Some(mark) = self.look_mark(s)? {
            extra.insert(crate::team::look::ROUND.into(), mark);
            if let Some(chain) = round_start {
                extra.insert("startedBy".into(), chain);
            }
        }
        extra.insert(desk::SCHEDULE_DUE.into(), ckanban_core::time::iso(due).into());
        let wait = provider.as_deref().and_then(|p| self.d.runs.wait_for_ai(p));
        if let Some((w, why)) = &wait {
            extra.insert("waitsForAi".into(), w.clone());
            extra.insert("lastActivity".into(), why.clone().into());
        }
        let place = js::truthy(s.get("partOf")).then(|| self.task_place_for(slug, st(s, "partOf")));
        let note = match &place {
            Some(Err(p)) => Some(format!("{p}, so this run got its own card.")),
            _ => None,
        };
        let note = match (note, &wait) {
            (Some(n), Some((_, why))) => Some(format!("{n} {why}.")),
            (None, Some((_, why))) => Some(format!("{why}.")),
            (n, None) => n,
        };
        let mut input = obj(json!({
            "title": fill_title(st(s, "title"), now), "body": s.get("body").cloned().unwrap_or(Value::Null), "status": "in_progress",
            "mode": s.get("mode").cloned().unwrap_or(Value::Null), "scheduleId": st(s, "id"), "tags": s.get("tags").cloned().unwrap_or(json!([])),
        }));
        for (k, v) in [("provider", provider), ("model", model), ("effort", effort)] {
            if let Some(v) = v {
                input.insert(k.into(), v.into());
            }
        }
        if !extra.is_empty() {
            input.insert(crate::tickets::writer::EXTRA_FIELDS.into(), Value::Object(extra));
        }
        if let Some(list) = s.get("browsers").and_then(Value::as_array).filter(|l| !l.is_empty()) {
            let picks: Vec<_> = list.iter().filter_map(crate::browsers::chromes::BrowserPick::from_json).collect();
            if let Some(c) = crate::browsers::chromes::legacy_chrome(Some(&picks)) {
                input.insert("chrome".into(), c.into());
            }
            input.insert("browsers".into(), Value::Array(list.clone()));
        }
        let t = match place {
            Some(Ok(p)) => self.create_feature_task(slug, &p, input, "schedule", st(s, "name"))?,
            _ => self.d.tickets.create_under_naming(slug, input).map_err(|(_, e)| e)?,
        };
        Ok((t.id.clone(), note))
    }

    /// `tick`: fire every enabled schedule that is due (one catch-up however many slots were missed).
    pub fn tick_schedules(&self) {
        let _naming = self.d.tickets.team().map(|t| t.naming());
        let _g = self.fire_lock.lock();
        let now = self.now();
        for (slug, _) in self.files.boards() {
            if self.d.runs.closing(&slug) {
                continue;
            }
            for listed in self.files.list_schedules(&slug) {
                // The file as it is now: a schedule paused, changed or deleted since the list was read isn't brought back.
                let Some(s) = self.files.get_schedule(&slug, st(&listed, "id")) else { continue };
                if s.get("enabled") != Some(&Value::Bool(true)) || !js::truthy(s.get("nextRunAt")) {
                    continue;
                }
                let due = crate::runloop::followup::iso_ms(st(&s, "nextRunAt"));
                if due.is_nan() || due > now {
                    continue;
                }
                let trigger = if now - due > MISSED_AFTER_MS { "missed" } else { "schedule" };
                let mut moved = s.clone();
                moved.insert("nextRunAt".into(), self.next_run_at(st(&s, "cron")).map(Value::from).unwrap_or(Value::Null));
                if let Err(e) = self.files.save_schedule(&slug, &moved) {
                    eprintln!("[schedules] can't save {slug}/{}: {e}", st(&s, "id"));
                    continue;
                }
                self.fire(&slug, &moved, trigger, due, None, None);
            }
        }
    }

    /// `scheduleContext` (`board-tickets.ts`): for a quiet schedule, its last check and what it raised still open.
    pub fn schedule_context(&self, slug: &str, t: &crate::index::ticket::Tk) -> Option<crate::prompts::types::ScheduleRef> {
        use crate::prompts::types::{QuietContext, QuietOpen, ScheduleRef};
        let sid = t.s("scheduleId")?.to_string();
        let Some(s) = self.files.get_schedule(slug, &sid) else { return Some(ScheduleRef { id: sid, name: None, board: slug.into(), quiet: None }) };
        // A round reads its own rules instead (`prompts::look`).
        if super::look::is_look(&s) {
            return None;
        }
        let quiet = js::truthy(s.get("quiet")).then(|| {
            let h = self.files.history_digest(slug, &sid);
            let last = h
                .last_fired
                .iter()
                .filter(|e| e.get("ticketId").and_then(Value::as_str) != Some(t.id.as_str()))
                .filter_map(|e| e.get("at").and_then(Value::as_str).map(str::to_string))
                .next_back();
            let list = self.d.tickets.list(slug);
            let mut open: Vec<_> = list
                .tickets
                .iter()
                .filter(|o| o.status != "done" && o.get("raisedBy").and_then(|r| r.get("scheduleId")).and_then(Value::as_str) == Some(sid.as_str()))
                .collect();
            open.sort_by(|a, b| js::locale_compare(&a.created_at, &b.created_at));
            QuietContext {
                last_check_at: last,
                open: open
                    .into_iter()
                    .map(|o| QuietOpen { id: o.id.clone(), title: o.title.clone(), status: o.status.clone(), created_at: o.created_at.clone(), links: links_in(&o.body) })
                    .collect(),
            }
        });
        Some(ScheduleRef { id: st(&s, "id").to_string(), name: Some(st(&s, "name").to_string()), board: slug.into(), quiet })
    }

    /// The history line of a quiet run whose ticket was removed (`endQuietly`), its cost in today's spend.
    pub fn quiet_ended(&self, slug: &str, sid: &str, ticket_id: &str, summary: &str, cost: f64) {
        self.add_day_spend(slug, cost);
        if let Some(s) = self.files.get_schedule(slug, sid) {
            let e = json!({
                "at": now_iso(), "kind": "quiet", "ticketId": ticket_id, "summary": js::head16(summary, 500),
                "costUsd": ckanban_core::jsnum::num((cost * 10_000.0).round() / 10_000.0),
            });
            self.files.append_history(slug, sid, &e);
            self.emit_schedule(slug, sid, Some(&s));
        }
    }
}

impl crate::runloop::board::ScheduleHooks for Schedules {
    fn context(&self, slug: &str, t: &crate::index::ticket::Tk) -> Option<crate::prompts::types::ScheduleRef> {
        self.schedule_context(slug, t)
    }
    fn quiet_ended(&self, slug: &str, schedule_id: &str, ticket_id: &str, summary: &str, cost_usd: f64) {
        Schedules::quiet_ended(self, slug, schedule_id, ticket_id, summary, cost_usd);
    }
}

/// A schedule's browser picks in words, for its history: "board browser biz, Chrome dev-1"; none is "none".
fn picks_text(v: Option<&Value>) -> String {
    let picks = v.and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
    if picks.is_empty() {
        return "none (the board's choice)".into();
    }
    let id = |p: &Value| p.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    picks
        .iter()
        .map(|p| match p.get("kind").and_then(Value::as_str) {
            Some("board") => format!("board browser {}", id(p)),
            Some("any") => "any board browser".into(),
            Some("ask") => "ask which Chrome".into(),
            _ => format!("Chrome {}", id(p)),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

#[cfg(test)]
mod picks_text_tests {
    use super::picks_text;
    use serde_json::json;

    #[test]
    fn says_each_pick_in_words() {
        assert_eq!(picks_text(None), "none (the board's choice)");
        assert_eq!(picks_text(Some(&json!([]))), "none (the board's choice)");
        let v = json!([{ "kind": "board", "id": "biz" }, { "kind": "chrome", "id": "dev-1" }, { "kind": "any" }, { "kind": "ask" }]);
        assert_eq!(picks_text(Some(&v)), "board browser biz, Chrome dev-1, any board browser, ask which Chrome");
    }
}
