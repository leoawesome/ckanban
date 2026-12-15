//! A helper seat's AI at run time: `seat_ai`'s rules applied before every helper run (`Agents::settle_ai`), the
//! wait and pause timers of held seats, and carrying on after them (`resume_seat`).
//!
//! - `settle_ai` reads the AIs' states off the runtime (`RunLoop::ai_infos` on the blocking pool), adds the usage
//!   limits helpers' runs hit (`Agents::limits`, until their reset), a Claude run that ended signed out
//!   (`Agents::signed_out`) and Claude being off once the huddle's Claude budget is spent (`claudeCapped`), decides, then writes the seat's `aiState`, `runsOn`, status and notes under the
//!   room's lock.
//! - A held seat (waiting or paused) has status "paused" and one timer task (`Agents::timers`): it sleeps until the
//!   seat is due (its reset, or a later check), a waiting seat also looks every 30 s whether the huddle would stall
//!   without it (nothing else going on), and then decides again. No request path polls; a restart arms them again
//!   (`rearm_timers`, from `after_recover`).
//! - No loops: a held seat starts nothing (deliveries skip it); a timer is replaced, never doubled; a fired timer
//!   that finds the AI still out re-arms for the next reset, at least a minute later.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{Map, Value};

use super::agents::{Agents, digest, typed_p};
use super::model::*;
use super::seat_ai::{self, Ctx, Decision, Step};
use super::service::Huddles;
use crate::prompts::huddle as hp;
use crate::provider::choice::AiInfo;
use crate::provider::{CLAUDE, provider_name};

/// How often a waiting seat checks whether the huddle would stall without it.
const STALL_CHECK: Duration = Duration::from_secs(30);

fn now_ms() -> f64 {
    ckanban_core::time::now_ms()
}

fn clock(at: f64) -> String {
    crate::runloop::limit::clock_time(at, now_ms())
}

impl Agents {
    /// Every AI's state for a seat of huddle `h`: the board's, plus the limits helpers hit (until their reset) and
    /// Claude off once the huddle's Claude budget is spent.
    pub(super) async fn ais_now(&self, h: &Obj) -> Vec<AiInfo> {
        let board = self.board.clone();
        let mut ais = tokio::task::spawn_blocking(move || board.ai_infos()).await.unwrap_or_default();
        let now = now_ms();
        let limits = {
            let mut l = self.limits.lock();
            l.retain(|_, (_, until)| *until > now);
            l.clone()
        };
        let signed_out = self.signed_out.lock().as_ref().is_some_and(|s| s.holds(self.login_changes(), now));
        for a in ais.iter_mut() {
            if a.id == CLAUDE && a.ready && signed_out {
                a.ready = false;
                a.why = Some("Claude isn't signed in.".into());
            }
            if let Some((r, _)) = limits.get(a.id) {
                let known = a.reset_at.as_deref().and_then(ckanban_core::time::parse_date).filter(|_| a.at_limit).unwrap_or(0.0);
                a.at_limit = true;
                a.reset_at = Some(ckanban_core::time::iso(r.max(known)));
            }
            if a.id == CLAUDE && b(h, "claudeCapped") {
                a.at_limit = true;
                a.reset_at = None;
                a.why = Some("This huddle's budget for Claude is spent".into());
            }
        }
        ais
    }

    fn login_changes(&self) -> u64 {
        self.board.claude_login().map_or(0, |c| c.changes())
    }

    /// A helper's Claude run ended because Claude isn't signed in: seats stay off Claude for a while, and the board
    /// checks its sign-in now.
    pub(super) fn claude_signed_out(&self) {
        let changes = self.login_changes();
        let mut s = self.signed_out.lock();
        *s = Some(seat_ai::SignedOut::after(s.as_ref(), changes, now_ms()));
        drop(s);
        if let Some(c) = self.board.claude_login() {
            c.check_soon();
        }
    }

    /// Decides the seat's AI now and writes what changed; Some(what to run on) when it can run now. A seat that waits
    /// or pauses gets its timer.
    pub(super) async fn settle_ai(&self, slug: &str, hid: &str, handle: &str) -> Result<Option<seat_ai::RunOn>, String> {
        let (h, p) = self.op_read(slug, hid, handle).await.ok_or_else(|| format!("huddle {hid} not found"))?;
        let profile = self.board.profile(slug);
        let ais = self.ais_now(&h).await;
        let stalled = {
            let (sl, hi, ha) = (slug.to_string(), hid.to_string(), handle.to_string());
            self.op(move |h| !h.others_busy(&sl, &hi, &ha)).await.unwrap_or(false)
        };
        let now = now_ms();
        let d = seat_ai::decide(&p, &Ctx { profile: profile.as_ref(), ais: &ais, now, stalled, clock: &clock });
        let saved = seat_ai::saved_of(&p, &ais).provider;
        let (sl, hi, ha, d2) = (slug.to_string(), hid.to_string(), handle.to_string(), d.clone());
        self.op(move |h| apply(h, &sl, &hi, &ha, &d2, saved)).await;
        Ok(match d.step {
            Step::Run(on) => Some(on),
            Step::Wait(until) => {
                self.arm(slug, hid, handle, until, true);
                None
            }
            Step::Pause(until) => {
                self.arm(slug, hid, handle, until.unwrap_or(now + seat_ai::RECHECK_MS), false);
                None
            }
        })
    }

    /// The seat's timer: replaces any it had.
    pub(super) fn arm(&self, slug: &str, hid: &str, handle: &str, due: f64, waiting: bool) {
        let me = self.arc();
        let (sl, hi, ha) = (slug.to_string(), hid.to_string(), handle.to_string());
        let task = self.rt.spawn(async move { me.timer(sl, hi, ha, due, waiting).await });
        if let Some(old) = self.timers.lock().insert(Huddles::key(slug, hid, handle), task.abort_handle()) {
            old.abort();
        }
    }

    async fn timer(self: Arc<Self>, slug: String, hid: String, handle: String, due: f64, waiting: bool) {
        loop {
            let left = (due - now_ms()).max(0.0);
            let sleep = Duration::from_millis(left as u64);
            tokio::time::sleep(if waiting { sleep.min(STALL_CHECK) } else { sleep }).await;
            let (sl, hi, ha) = (slug.clone(), hid.clone(), handle.clone());
            let seen = self
                .op(move |h| {
                    let x = h.load(&sl, &hi)?;
                    let p = participant(&x, &ha)?;
                    Some((s(&x, "status") != "closed" && seat_ai::held(p), !h.others_busy(&sl, &hi, &ha)))
                })
                .await
                .flatten();
            let Some((held, stalled)) = seen else { break };
            if !held {
                break;
            }
            if now_ms() < due && !(waiting && stalled) {
                continue;
            }
            self.timers.lock().remove(&Huddles::key(&slug, &hid, &handle));
            if let Ok(Some(_)) = self.settle_ai(&slug, &hid, &handle).await {
                let me = self.clone();
                self.op(move |h| me.resume_seat(h, &slug, &hid, &handle)).await;
            }
            return;
        }
        self.timers.lock().remove(&Huddles::key(&slug, &hid, &handle));
    }

    /// Every held seat of huddle `hid` looks again now (after a resume that added budget: Claude may run again).
    pub(super) fn recheck_held_now(&self, h: &Huddles, slug: &str, hid: &str) {
        let Some(x) = h.load(slug, hid) else { return };
        let now = now_ms();
        for p in participants(&x).into_iter().filter(|p| s(p, "kind") == "agent" && seat_ai::held(p)) {
            let waiting = p.get("aiState").and_then(|v| v.get("state")).and_then(Value::as_str) == Some("waiting");
            self.arm(slug, hid, s(p, "handle"), now, waiting);
        }
    }

    /// After a restart: every held seat of the board's open huddles gets its timer again.
    pub(super) fn rearm_timers(&self, h: &Huddles, slug: &str) {
        let now = now_ms();
        for x in h.files.open(slug).iter() {
            for p in participants(x).into_iter().filter(|p| s(p, "kind") == "agent") {
                if let Some(due) = seat_ai::due(p, now) {
                    let waiting = p.get("aiState").and_then(|v| v.get("state")).and_then(Value::as_str) == Some("waiting");
                    self.arm(slug, s(x, "id"), s(p, "handle"), due, waiting);
                }
            }
        }
    }

    /// A seat carries on after its AI hit a limit or its wait or pause ended: with what it hasn't read (system notes
    /// too), or the plain words to carry on.
    pub(super) fn resume_seat(&self, h: &Huddles, slug: &str, hid: &str, handle: &str) {
        let Some(x) = h.load(slug, hid) else { return };
        let Some(p) = participant(&x, handle).cloned() else { return };
        if s(&x, "status") != "live" || matches!(s(&p, "status"), "stopped" | "done") || seat_ai::held(&p) || Self::shutting_down(h) {
            return;
        }
        if self.run(slug, hid, handle).is_some() {
            h.deliver_now(slug, hid, handle);
            return;
        }
        if self.hold_for_restart(h, slug, hid, handle) {
            return;
        }
        let (d, tagged, prev) = match h.take_unread(slug, hid, handle, true) {
            Ok(Some((unread, tagged, prev))) => (digest(&x, &unread), tagged, Some(prev)),
            _ => (String::new(), false, None),
        };
        let text = if !b(&p, "sessionStarted") {
            hp::huddle_agent_prompt("start", &typed_p(&p), &d, false, None)
        } else if d.is_empty() {
            "Your AI can run again: carry on with your job where you stopped.".to_string()
        } else {
            hp::huddle_agent_prompt("wake", &typed_p(&p), &d, tagged, None)
        };
        self.run_agent(h, slug, hid, handle, text, prev);
    }
}

/// Writes a decision on the seat: `aiState`, `runsOn`, its status ("paused" while held), the one alert, the notes.
fn apply(h: &Huddles, slug: &str, hid: &str, handle: &str, d: &Decision, saved: &str) {
    let Some(x) = h.load(slug, hid) else { return };
    let Some(p) = participant(&x, handle).cloned() else { return };
    let was_held = seat_ai::held(&p);
    // Read again here: two settles close together decide on the same old participant, and only one may alert.
    let alert = d.alert && !b(&p, "aiAlerted");
    let mut patch = Map::new();
    patch.insert("aiState".into(), d.state.clone().unwrap_or(Value::Null));
    if alert {
        patch.insert("aiAlerted".into(), true.into());
    }
    let reason = d.state.as_ref().and_then(|v| v.get("reason")).and_then(Value::as_str).unwrap_or("").to_string();
    let held = match d.step {
        Step::Wait(u) => Some(format!("{reason}; waiting for it until {}", clock(u))),
        Step::Pause(Some(u)) => Some(format!("{reason}; paused until {}", clock(u))),
        Step::Pause(None) => Some(format!("{reason}; paused until an AI can run")),
        Step::Run(_) => None,
    };
    match &held {
        Some(why) => {
            if !matches!(s(&p, "status"), "stopped" | "done") {
                patch.insert("status".into(), "paused".into());
            }
            patch.insert("statusReason".into(), why.clone().into());
        }
        None if s(&p, "status") == "paused" => {
            patch.insert("status".into(), "idle".into());
            patch.insert("statusReason".into(), Value::Null);
            // Paused time doesn't count toward the huddle's idle checks.
            patch.insert("idleAt".into(), ckanban_core::time::iso(now_ms()).into());
        }
        None => {}
    }
    if let Step::Run(on) = &d.step {
        patch.insert("runsOn".into(), on.to_json());
    }
    let model_note = d.model_note.clone().filter(|_| !b(&p, "modelNoted"));
    if model_note.is_some() {
        patch.insert("modelNoted".into(), true.into());
    }
    let changed = patch.iter().any(|(k, v)| p.get(k) != Some(v));
    if changed {
        let _ = h.update_p(slug, hid, handle, patch);
    }
    if let Some(n) = model_note {
        let _ = h.system(slug, hid, &n, &[]);
    }
    if let Some(n) = &d.note {
        if alert {
            let text = format!("{n} @you: heads-up, you picked {} for @{handle} by hand.", provider_name(saved));
            let _ = h.system(slug, hid, &text, &[USER_HANDLE]);
        } else {
            let _ = h.system(slug, hid, n, &[]);
        }
    }
    // A lead that isn't the host: @main collects the findings meanwhile (the host's own move is `host_moved`'s).
    if held.is_some() && !was_held && b(&p, "lead") && opt_s(&x, "host") != Some(handle) && participant(&x, MAIN_HANDLE).is_some() {
        let _ = h.system(slug, hid, &format!("@{MAIN_HANDLE}: @{handle} (a lead) is paused, so collect the findings until it is back."), &[MAIN_HANDLE]);
    }
}
