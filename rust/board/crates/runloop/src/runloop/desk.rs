//! The desk's routes (`/tickets/:id/desk/...`): who can carry on, carry on with someone else and undo it, start again at
//! a time, and try now. For the user and any working run or chat of the board; a run's change is noted on the ticket.
//!
//! - Carry on is the hand-off (`handoff.rs` `reseat`); messages that waited go along (`resting.rs`).
//! - Undo (`deskUndo` on the ticket, offered until the user's next message, another hand-over or a move by hand) stops
//!   the new one if it works, then puts back who sat there, their conversation and the wait they were in, with the
//!   messages that waited for them. Files changed meanwhile stay; the answer names them.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{Map, Value, json};

use super::board::{RunError, RunLoop, msg_id, msg_state, now_iso, obj, queued_of};
use super::seat::{Look, Seat};
use crate::index::desk::{self, HELD, UNDO};
use crate::index::ticket::Tk;
use crate::provider::{PROVIDER_IDS, provider_name};
use crate::team::presets::ai_of;
use crate::team::who::Who;
use crate::tickets::routes::{Reply, Req, Writes, body_obj};
use crate::tickets::writer::{Refusal, bad, block};

/// The ticket's fields a hand-over changes, put back by Undo.
const KEPT: [&str; 22] = [
    "provider", "conversationProvider", "sessionId", "sessionStarted", "refineStarted", "freshSession", "freshAuto", "freshFromPlanning", "handoffPending", "model", "effort", "ultracode", "teammate",
    "teammateAt", "teammatePrompt", "status", "outcome", "error", "limit", "waitsForAi", "lastActivity", "runPlan",
];
/// Changed files named in an Undo's answer.
const FILES_NAMED: usize = 30;

/// What Undo needs (`deskUndo`): `t` before the hand-over `handoff`, who sat there (`who`) and who came (`next`), the
/// folder's saved state then (`head`) and the messages that waited.
pub(super) fn before(t: &Tk, handoff: &Value, who: &str, next: &str, head: Option<String>) -> Value {
    let was: Map<String, Value> = KEPT.iter().map(|k| (k.to_string(), t.get(k).cloned().unwrap_or(Value::Null))).collect();
    json!({ "at": handoff["at"], "who": who, "next": next, "head": head, "queued": queued_of(t), "before": was })
}

pub(super) fn answer(runs: &Arc<RunLoop>, w: &Writes, req: &Req, slug: &str, id: &str, what: &str) -> Result<Reply, Refusal> {
    let err = |e: RunError| (e.status, e.message);
    if what == "options" {
        return Ok(Reply::Json(200, runs.desk_options(slug, id).map_err(err)?));
    }
    req.no_strangers("Changing who works at a desk and when")?;
    let out = act(runs, w, req, slug, id, what)?;
    super::routes::credit(runs, req, slug, id, match what {
        "settings" => "Desk settings changed",
        "pause" => "Paused",
        "resume" => "Resumed",
        "carry" => "Handed over",
        "undo" => "Hand-over undone",
        "wait" => "Set to start again later",
        _ => "Started again now",
    });
    Ok(out)
}

fn act(runs: &Arc<RunLoop>, w: &Writes, req: &Req, slug: &str, id: &str, what: &str) -> Result<Reply, Refusal> {
    let err = |e: RunError| (e.status, e.message);
    match what {
        "settings" | "pause" | "resume" => {
            let b = body_obj(req)?;
            let t = runs.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
            let out = match what {
                "settings" => runs.save_settings(slug, &t, &b)?,
                "pause" => {
                    let _g = runs.decide.lock();
                    if let Some(run) = runs.run_of(slug, id) {
                        runs.stop_run(&run);
                        runs.get(slug, id).unwrap_or(t)
                    } else {
                        // Dispatch takes decide too. Remove its trigger and hold the input in
                        // the same write so restart recovery cannot pick up a queued reply.
                        runs.tickets.update_with(slug, id, |meta| {
                            let idle = || (409, "This ticket isn't running.".to_string());
                            if meta.get("status").and_then(Value::as_str) != Some("in_progress")
                                || !meta.get("slotWait").is_some_and(Value::is_object)
                                || meta.get("autoHuddle").and_then(|h| h.get("state")).and_then(Value::as_str) == Some("live")
                            {
                                return Err(idle());
                            }
                            let q = desk::set_state(meta, "queued", HELD).ok_or_else(idle)?;
                            Ok(obj(json!({ "status": "review", "outcome": "stopped", "slotWait": null,
                                "queued": q, "lastActivity": null, "lastActivityAt": null })))
                        })?
                    }
                }
                _ => {
                    if t.s("outcome") != Some("stopped") || runs.is_running(slug, id) {
                        return Err((409, "This ticket isn't paused.".into()));
                    }
                    runs.snap_for_go_on(slug, id, None);
                    let _g = runs.decide.lock();
                    if runs.is_running(slug, id) || runs.get(slug, id).is_none_or(|now| now.json != t.json) {
                        return Err((409, "This ticket changed. Reload it before resuming.".into()));
                    }
                    runs.resume_ticket(slug, id).map_err(err)?
                }
            };
            Ok(Reply::Json(if what == "settings" { 200 } else { 202 }, w.view_pub(slug, &out)))
        }
        "carry" => {
            let b = body_obj(req)?;
            let Some(who) = b.get("who").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) else {
                return Err(bad("who is required: a teammate ID"));
            };
            let (t, handoff) = runs.carry(slug, id, who).map_err(err)?;
            Ok(Reply::Json(202, json!({ "ticket": w.view_pub(slug, &t), "handoff": handoff })))
        }
        "undo" => {
            let (t, undone) = runs.desk_undo(slug, id).map_err(err)?;
            Ok(Reply::Json(200, json!({ "ticket": w.view_pub(slug, &t), "undone": undone })))
        }
        "wait" => {
            let b = body_obj(req)?;
            let t = runs.desk_wait(slug, id, b.get("at").and_then(Value::as_str)).map_err(err)?;
            Ok(Reply::Json(200, w.view_pub(slug, &t)))
        }
        "try-now" => {
            let t = runs.try_now(slug, id, None).map_err(err)?;
            Ok(Reply::Json(202, w.view_pub(slug, &t)))
        }
        _ => Err((404, "not found".into())),
    }
}

/// The picker sends the opening ticket revision, never a conversation id. Older callers
/// still get the request-time check. Both save paths recheck under the start lock.
/// `working`: the ticket's run writes its file all the time and may name its chat, so only who sits there and the
/// settings must still be what the page showed.
pub(super) fn check_opening(t: &Tk, seat: &Seat, expected: Option<&Value>, working: bool) -> Result<(), RunError> {
    let seen = |v: &Value| {
        let mut v = v.clone();
        if working && let Some(o) = v.as_object_mut() {
            o.shift_remove("updatedAt");
            o.shift_remove("sessionRevision");
        }
        v
    };
    if let Some(expected) = expected && seen(expected) != seen(&json!({
        "updatedAt": t.get("updatedAt"), "who": seat.who, "ai": seat.ai,
        "model": seat.model, "effort": seat.effort,
        "ultracode": t.get("ultracode").filter(|_| t.s("provider").is_none_or(|p| p == seat.ai)),
        "sessionRevision": t.s("sessionId").map(|id| crate::chat::sha256::hex(id.as_bytes())),
    })) {
        return Err(RunError::conflict("This ticket changed. Close settings and reopen them to see the latest choices."));
    }
    Ok(())
}

pub(super) fn keep_legacy_ultracode(t: &Tk, from: &str, to: &str, patch: &mut Map<String, Value>) {
    if from == crate::provider::CLAUDE && to == from && t.s("effort") == Some("ultracode") && t.get("ultracode").is_none_or(Value::is_null) {
        patch.insert("ultracode".into(), Value::Bool(true));
    }
}

impl RunLoop {
    fn save_settings(&self, slug: &str, t: &Tk, b: &Map<String, Value>) -> Result<Arc<Tk>, Refusal> {
        let err = |e: RunError| (e.status, e.message);
        let id = t.id.as_str();
        let name = b.get("who").and_then(Value::as_str).filter(|s| !s.trim().is_empty()).ok_or_else(|| bad("Choose a teammate."))?;
        if !b.contains_key("model") || !b.contains_key("effort") {
            return Err(bad("Send model and effort, or null for each default."));
        }
        let old = self.seat_of(slug, t);
        let expected = b.get("expected");
        check_opening(t, &old, expected, self.is_running(slug, id)).map_err(err)?;
        let keep = name == old.who && self.who(slug).is_some_and(|w| w.personal && w.get(name).is_some_and(|r| r.contains_key("botId")));
        let chosen = if keep { old.clone() } else { self.seat(slug, name).map_err(err)? };
        let mut seat = chosen.clone();
        crate::tickets::routes::check_model_effort(b, seat.ai)?;
        let change = old.who != seat.who || old.ai != seat.ai;
        if change && self.is_running(slug, id) {
            return Err((409, format!("{} is working on this ticket right now: stop it first, then switch to {}. Another teammate starts a new chat from a summary of the finished work.", self.mention(slug, &old.who), self.mention(slug, &seat.who))));
        }
        let look = self.look();
        if change && let Some(blocked) = self.seat_blocked(slug, &seat, &look, Some(t)) {
            return Err((409, blocked.why));
        }
        if keep {
            // Null is the teammate's own setting as it is now, not the ticket's last one (none: its runs take the board's).
            // A chat still on the AI the teammate ran on before can't take its new model.
            let row = self.who(slug).and_then(|w| w.get(name).map(|r| self.settled(r)));
            let own = row.and_then(|r| Seat::of_row(&r)).filter(|s| s.ai == seat.ai);
            (seat.model, seat.effort) = own.map(|s| (s.model, s.effort)).unwrap_or_default();
        }
        if let Some(m) = b["model"].as_str() {
            seat.model = Some(m.into());
        }
        if let Some(e) = b["effort"].as_str() {
            seat.effort = Some(e.into());
        }
        if let Some(ai) = look.ais.iter().find(|a| a.id == seat.ai) {
            let profile = self.profile(slug);
            let (mk, ek) = crate::tickets::norm::provider_setting_keys(seat.ai);
            let board = |k: &str| profile.as_ref()?.get(k)?.as_str().filter(|s| !s.is_empty());
            let model = seat.model.as_deref().or(seat.own_model.as_deref()).or_else(|| board(mk));
            let who = self.who(slug);
            let own_effort = who.as_ref().and_then(|w| w.of_ai(seat.ai)).and_then(|r| r.get("effort")).and_then(Value::as_str).filter(|e| seat.teammate.is_none() && !e.is_empty());
            let effort = seat.effort.as_deref().or(own_effort).or_else(|| board(ek));
            if !ai.models.is_empty() && model.is_some_and(|m| !ai.knows_model(m)) {
                return Err(bad("Choose a model this AI offers."));
            }
            let offered = ai.efforts(model);
            if effort.is_some_and(|e| !offered.iter().any(|x| x == e)) {
                if !b["effort"].is_null() || offered.is_empty() {
                    return Err(bad("Choose an effort this model offers."));
                }
                // Only pin a fallback when inheritance would pass an unsupported argument.
                let choice = model.and_then(|m| ai.model(m)).or_else(|| ai.default_model());
                seat.effort = choice.and_then(|m| m.default_effort.as_ref()).filter(|e| offered.contains(e)).or_else(|| offered.first()).cloned();
            }
        }
        if change {
            return self.reseat_checked(slug, t, &seat, false, Some((&chosen, expected))).map(|(t, _)| t).map_err(err);
        }
        let team = self.team.get();
        let _n = team.map(|t| t.naming());
        if !keep && self.seat(slug, name).map_err(err)? != chosen {
            return Err((409, "The teammate changed. Reload before saving.".into()));
        }
        // Changing just model and effort keeps the conversation and pending summary.
        let _g = self.decide.lock();
        let now = self.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
        let working = self.is_running(slug, id);
        let sits = self.seat_of(slug, &now);
        check_opening(&now, &sits, expected, working).map_err(err)?;
        // The reply in progress keeps the settings it started with; its own writes to the ticket don't matter here.
        let moved = if working {
            sits.who != old.who || sits.ai != old.ai || ["model", "effort", "ultracode"].iter().any(|k| now.get(k) != t.get(k))
        } else {
            now.json != t.json
        };
        if moved {
            return Err((409, "The ticket changed. Reload it before saving.".into()));
        }
        let mut patch = obj(json!({ "provider": seat.ai, "model": seat.model, "effort": seat.effort, "modelGone": null }));
        if t.s("provider").is_some_and(|p| p != seat.ai) {
            patch.insert("ultracode".into(), Value::Null);
        } else {
            keep_legacy_ultracode(t, old.ai, seat.ai, &mut patch);
        }
        if !working && t.s("outcome") == Some("limit") {
            patch.extend(obj(json!({ "outcome": "stopped", "error": null, "limit": null })));
        }
        self.patch(slug, id, patch).map_err(err)
    }

    /// `POST desk/wait`: the resting teammate starts again by itself at `at` (an ISO time still to come; none: when its
    /// limit resets), also after the day's automatic continues are used up or were turned off.
    pub fn desk_wait(&self, slug: &str, id: &str, at: Option<&str>) -> Result<Arc<Tk>, RunError> {
        let _g = self.decide.lock();
        let t = self.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        let key = if desk::waits_for_limit(&t) && !self.is_running(slug, id) {
            "limit"
        } else if desk::waits_to_start(&t) {
            "waitsForAi"
        } else {
            return Err(RunError::conflict("nobody rests at this desk"));
        };
        let mut l = t.get(key).and_then(Value::as_object).cloned().unwrap_or_default();
        if let Some(at) = at {
            let ms = ckanban_core::time::parse_date(at).filter(|x| x.is_finite()).ok_or_else(|| RunError { status: 400, message: "at must be a time, like 2026-12-17T16:00:00Z".into() })?;
            if ms <= self.now() {
                return Err(RunError { status: 400, message: "at must be a time that is still to come".into() });
            }
            l.insert("resetAt".into(), ckanban_core::time::iso(ms).into());
            l.insert("userSet".into(), Value::Bool(true));
        } else if l.get("resetAt").and_then(Value::as_str).is_none() {
            return Err(RunError { status: 400, message: "at is required: nobody knows when this limit resets".into() });
        }
        if key == "limit" {
            l.insert("auto".into(), Value::Bool(true));
            l.shift_remove("capped");
            l.shift_remove("autoFor");
        }
        let when = l.get("resetAt").and_then(Value::as_str).map(super::followup::iso_ms).map(|r| super::limit::clock_time(r, self.now())).unwrap_or_default();
        self.note(slug, id, &format!("It starts again at {when}, as you picked."));
        let t = self.patch(slug, id, obj(json!({ key: l })))?;
        if t.parent_id.is_some() {
            self.families.advance_plans(slug);
        }
        Ok(t)
    }

    /// `POST desk/undo`. Blocking: waits for the new one's run to stop and asks git for the changed files, both outside
    /// the board's choice.
    pub fn desk_undo(&self, slug: &str, id: &str) -> Result<(Arc<Tk>, Value), RunError> {
        let gone = || RunError::conflict("There is nothing to undo at this desk any more.");
        let t0 = self.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        let undo = t0.get(UNDO).and_then(Value::as_object).cloned().ok_or_else(gone)?;
        let s = |k: &str| undo.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let (at, who, next) = (s("at"), s("who"), s("next"));
        let back = self.mention(slug, &who);
        let leaving = self.mention(slug, &next);
        let was = undo.get("before").and_then(Value::as_object).cloned().unwrap_or_default();
        // Deleted since: nobody is there to come back.
        if self.who(slug).is_some_and(|w| desk::undo_gone(&undo, &w)) {
            return Err(RunError::conflict(format!("{back} was deleted, so it can't come back to this desk.")));
        }
        // Stopped first, so two never work at one desk; its end puts the card back where it was.
        let run = self.run_of(slug, id);
        // Left for the user before this stop, which leaves every message the new one never read.
        let parked: Vec<String> = queued_of(&t0).iter().filter(|m| msg_state(m) == "unsent").map(|m| msg_id(m).to_string()).collect();
        let stopped = run.is_some();
        if let Some(r) = run {
            r.st.lock().target_status = was.get("status").and_then(Value::as_str).map(str::to_string);
            self.stop_run(&r);
            if block(async { tokio::time::timeout(Duration::from_secs(60), r.finished()).await }).is_err() {
                return Err(RunError::conflict(format!("{leaving} is still stopping: try again in a moment.")));
            }
        }
        let worked = stopped || self.get(slug, id).is_some_and(|t| t.is("sessionStarted"));
        let files = match self.work_dir(slug, &t0).filter(|_| worked) {
            Some(d) => super::guest::turn_files(&d, super::followup::iso_ms(&at), undo.get("head").and_then(Value::as_str), None),
            None => Vec::new(),
        };
        let _g = self.decide.lock();
        let t = self.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        // Two undos at once, or the user wrote meanwhile: the first one counts.
        if t.get(UNDO).and_then(|u| u.get("at")).and_then(Value::as_str) != Some(at.as_str()) {
            return Err(gone());
        }
        if self.is_running(slug, id) {
            return Err(RunError::conflict(format!("{leaving} started again meanwhile: try again in a moment.")));
        }
        let mut p = was;
        p.insert(UNDO.into(), Value::Null);
        p.insert("runStartedAt".into(), Value::Null);
        // The new one's chat stays on the ticket too, when it had one.
        let mut earlier: Vec<Value> = t.get("earlierSessions").and_then(Value::as_array).cloned().unwrap_or_default();
        let handed = earlier.iter().position(|e| e.get("handoff").and_then(|h| h.get("at")).and_then(Value::as_str) == Some(at.as_str()));
        if let Some(i) = handed {
            earlier.remove(i);
            if t.is("sessionStarted")
                && let Some(sid) = t.s("sessionId")
            {
                earlier.push(json!({ "sessionId": sid, "endedAt": now_iso(), "provider": t.s("conversationProvider"), "undone": true, "who": next }));
            }
            p.insert("earlierSessions".into(), Value::Array(earlier));
        }
        // The plan the new one wrote goes; the list before it comes back from where it was kept.
        if let Some(Value::Array(h)) = t.get("runPlanHistory")
            && h.first().is_some_and(|x| Some(x) == p.get("runPlan"))
        {
            p.insert("runPlanHistory".into(), Value::Array(h[1..].to_vec()));
        }
        p.insert("queued".into(), Value::Array(requeue(undo.get("queued"), &queued_of(&t), &parked, desk::waits_to_start_json(&p) || p.get("limit").is_some_and(Value::is_object))));
        self.note(slug, id, &format!("Undone: {back} is back at this desk, with its own chat. {}", files_words(&leaving, files.len())));
        let mut t = self.patch(slug, id, p)?;
        // With nobody resting, what other tickets and the board sent goes out to the one who is back. A restart on its way
        // starts it after.
        if desk::rest(&t).is_none() && !self.restart_pending() && !self.shutting_down() {
            self.answer_waiting(slug, id);
            t = self.get(slug, id).unwrap_or(t);
        }
        let named: Vec<Value> = files.iter().take(FILES_NAMED).map(|(f, how)| json!({ "path": f, "how": how })).collect();
        Ok((t, json!({ "who": who, "from": next, "stopped": stopped, "files": named, "moreFiles": files.len().saturating_sub(FILES_NAMED), "message": files_words(&leaving, files.len()) })))
    }

    /// `GET desk/options`: who can carry on at this desk and why, what they'd do without, who rests till when (together
    /// when they share a credit), and the likely one. Blocking: the AIs' states and the teammate files once, and one
    /// pass over the board's list in memory.
    pub fn desk_options(&self, slug: &str, id: &str) -> Result<Value, RunError> {
        let t = self.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        let team = self.who(slug);
        let people = self.tickets.index.people(slug);
        let look = self.look();
        let sits = self.seat_of(slug, &t);
        let profile = self.profile(slug).unwrap_or_default();
        let seats = self.all_seats(team.as_deref());
        let desks = self.desks_of(slug, id, &profile, &people);
        let been = desk::been(&t, &sits.who, &people, self.is_running(slug, id));
        let uses = (
            super::handoff::chrome_why(&t.json).is_some() || super::handoff::used_chrome(&t.json),
            t.is("usedConnections"),
        );
        let started = been.iter().find(|b| b["kind"] == "desk").and_then(|b| b["who"].as_str()).map(str::to_string);
        let mut resting: Vec<(String, f64, Vec<String>, &'static str)> = Vec::new();
        let mut options: Vec<Value> = Vec::new();
        for s in &seats {
            let blocked = self.seat_blocked(slug, s, &look, Some(&t));
            if let Some(b) = blocked.as_ref().filter(|b| b.limit) {
                let credit = s.ai.to_string();
                let till = b.reset.unwrap_or(0.0);
                match resting.iter_mut().find(|(c, ..)| *c == credit) {
                    Some(g) => g.2.push(s.who.clone()),
                    None => resting.push((credit, till, vec![s.who.clone()], s.ai)),
                }
            }
            if s.who == sits.who && s.ai == sits.ai {
                continue;
            }
            options.push(self.option(s, blocked, &look, &been, started.as_deref(), desks.get(&s.who), uses, &sits));
        }
        // Who can work comes first, and of those who knows this desk; the rest in the list's own order.
        options.sort_by_key(|o| (o["canWork"] != json!(true), o["knows"].is_null()));
        let can = |o: &&Value| o["canWork"] == json!(true);
        // On another AI when one can: a teammate on the same AI shares the credit that ran out.
        let best = |f: &dyn Fn(&Value) -> bool| options.iter().filter(can).filter(|o| f(o)).min_by_key(|o| o["ai"] == json!(sits.ai)).and_then(|o| o["who"].as_str()).map(str::to_string);
        let default = team.as_ref().and_then(|w| w.default()).and_then(|r| r.get("name")).and_then(Value::as_str).map(str::to_string);
        let likely = best(&|o| !o["knows"].is_null()).or_else(|| best(&|o| default.as_deref().is_some_and(|d| o["who"] == json!(d)))).or_else(|| best(&|_| true));
        let mut rest: Vec<Value> = resting
            .into_iter()
            .map(|(credit, till, who, ai)| json!({ "credit": credit, "name": provider_name(ai), "restsTill": if till > 0.0 { json!(ckanban_core::time::iso(till)) } else { Value::Null }, "who": who }))
            .collect();
        rest.sort_by_key(|g| g["restsTill"].as_str().unwrap_or("~").to_string());
        Ok(json!({
            "who": sits.who, "running": self.is_running(slug, id), "options": options, "resting": rest, "likely": likely,
            "uses": { "chrome": uses.0, "connections": uses.1 },
        }))
    }

    #[allow(clippy::too_many_arguments)]
    fn option(&self, s: &Seat, blocked: Option<super::ai_wait::Blocked>, look: &Look, been: &[Value], started: Option<&str>, desks: Option<&usize>, uses: (bool, bool), sits: &Seat) -> Value {
        let here: Vec<&Value> = been.iter().filter(|b| b["who"] == json!(s.who)).collect();
        let visiting = here.iter().any(|b| b["kind"] == "visit" && b["to"].is_null());
        let knows = if started == Some(s.who.as_str()) {
            Some("started")
        } else if here.iter().any(|b| b["kind"] == "desk") {
            Some("worked")
        } else if !here.is_empty() {
            Some("visited")
        } else {
            None
        };
        let at = here.iter().rev().find_map(|b| b["to"].as_str().or(b["from"].as_str()));
        let caps = self.providers.get(s.ai).map(|p| p.capabilities()).unwrap_or_default();
        let mut loses = Vec::new();
        if uses.0 && !caps.browser {
            loses.push("chrome");
        }
        if uses.1 && !caps.connections {
            loses.push("connections");
        }
        let desks = desks.copied().unwrap_or(0);
        json!({
            "who": s.who, "kind": if s.teammate.is_some() { "teammate" } else { "ai" }, "ai": s.ai, "aiName": provider_name(s.ai),
            "modelLabel": crate::team::ai::ai_label(&look.ais, s.ai, s.model.as_deref().or(s.own_model.as_deref())),
            "canWork": blocked.is_none(), "why": blocked.as_ref().map(|b| b.why.trim_end_matches(", the run waits for it").trim_end_matches(", the run waits").to_string()),
            "restsTill": blocked.as_ref().filter(|b| b.limit).and_then(|b| b.reset).map(ckanban_core::time::iso),
            "knows": knows, "lastHere": at, "visiting": visiting, "desks": desks, "free": desks == 0 && !visiting,
            "sameAi": s.ai == sits.ai, "loses": loses,
        })
    }

    /// At how many other open desks each one sits or visits now: work going on, resting or waiting for the user.
    fn desks_of(&self, slug: &str, id: &str, profile: &Map<String, Value>, people: &desk::People) -> std::collections::HashMap<String, usize> {
        let mut out = std::collections::HashMap::new();
        let list = self.tickets.list(slug);
        for t in list.tickets.iter().filter(|t| t.id != id) {
            let sits = matches!(t.status.as_str(), "in_progress" | "review") || desk::rest(t).is_some() || self.is_running(slug, &t.id);
            let mut who: Vec<String> = if sits && t.status != "done" { vec![people.sits(&list, t, profile)] } else { Vec::new() };
            who.extend(desk::visiting(t, people));
            who.sort_unstable();
            who.dedup();
            for w in who {
                *out.entry(w).or_insert(0) += 1;
            }
        }
        out
    }
}

impl RunLoop {
    /// Everyone who could sit at a desk: the teammates, then each AI that has none of its own (`aiOf`).
    fn all_seats(&self, who: Option<&Who>) -> Vec<Seat> {
        let rows = who.map(|w| w.rows.as_slice()).unwrap_or_default();
        let mut out: Vec<Seat> = rows.iter().filter_map(|r| Seat::of_row(&self.settled(r))).collect();
        if who.is_some_and(|w| w.personal) {
            return out;
        }
        for ai in PROVIDER_IDS.into_iter().filter(|ai| !crate::provider::in_use::removed(ai)) {
            if !rows.iter().any(|r| ai_of(r) == Some(ai)) && !out.iter().any(|s| s.who == ai) {
                out.push(Seat::of_ai(ai));
            }
        }
        out
    }
}

/// "3 files @codex changed stay as they are."
fn files_words(next: &str, n: usize) -> String {
    match n {
        0 => format!("{next} changed no files."),
        1 => format!("1 file changed while {next} was here; it stays as it is."),
        n => format!("{n} files changed while {next} was here; they stay as they are."),
    }
}

/// The queue after an undo: the messages that waited before the hand-over first (also one the new one read: the one who
/// is back hasn't), then what came since. Each once. `rests`: they wait again; else the user's own are theirs to send and
/// the others' (another ticket, the board) go out. `parked`: the ones the user had left unsent before the undo.
fn requeue(then: Option<&Value>, now: &[Map<String, Value>], parked: &[String], rests: bool) -> Vec<Value> {
    let was: Vec<Map<String, Value>> = then.and_then(Value::as_array).into_iter().flatten().filter_map(|m| m.as_object().cloned()).collect();
    let had: Vec<String> = was.iter().map(|m| msg_id(m).to_string()).collect();
    let since = now.iter().filter(|m| !had.iter().any(|h| h == msg_id(m))).cloned();
    let state = |mut m: Map<String, Value>| {
        let (mine, unsent) = (desk::of_user(&m), msg_state(&m) == "unsent");
        let goes = !mine && !parked.iter().any(|p| p == msg_id(&m)) && !(unsent && had.iter().any(|h| h == msg_id(&m)));
        if goes || !unsent || had.iter().any(|h| h == msg_id(&m)) {
            m.insert("state".into(), if rests { HELD } else if goes { "queued" } else { "unsent" }.into());
        }
        Value::Object(m)
    };
    was.clone().into_iter().chain(since).map(state).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn undo_gives_every_waiting_message_back_once() {
        let m = |id: &str, state: &str| json!({ "id": id, "text": id, "state": state });
        let then = json!([m("a", "held"), m("b", "held")]);
        let now: Vec<Map<String, Value>> = [m("b", "unsent"), m("c", "queued")].into_iter().map(|v| v.as_object().cloned().unwrap()).collect();
        let ids = |v: &[Value]| v.iter().map(|m| format!("{}:{}", m["id"].as_str().unwrap(), m["state"].as_str().unwrap())).collect::<Vec<_>>();
        assert_eq!(ids(&requeue(Some(&then), &now, &[], true)), ["a:held", "b:held", "c:held"]);
        assert_eq!(ids(&requeue(Some(&then), &now, &[], false)), ["a:unsent", "b:unsent", "c:unsent"]);
        assert!(requeue(None, &[], &[], true).is_empty());
    }

    #[test]
    fn undo_sends_what_other_tickets_and_the_board_sent() {
        let m = |id: &str, state: &str, from: &str| json!({ "id": id, "state": state, from: true }).as_object().cloned().unwrap();
        // "p" was stopped unread by the undo; the user had left "left" unsent before it.
        let now = [m("mine", "unsent", "x"), m("p", "unsent", "peer"), m("f", "queued", "followUp"), m("left", "unsent", "fromPlanner")];
        let states = |rests: bool| requeue(None, &now, &["left".into()], rests).iter().map(|m| m["state"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(states(false), ["unsent", "queued", "queued", "unsent"]);
        assert_eq!(states(true), ["unsent", "held", "held", "unsent"]);
    }
}
