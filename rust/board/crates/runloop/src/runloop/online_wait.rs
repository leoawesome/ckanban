//! A schedule's ticket whose first start can't fetch the project's latest version (its online copy can't be reached: no
//! internet, a Mac that sleeps). It goes back to Ready with `waitsForAi {online: true, why, since, until, error}`, tries
//! again in the background and starts once the fetch works. 4 hours after the schedule was due it ends blocked, as any
//! other ticket does at once.
//!
//! - Only the first start of a ticket with `scheduleDue` (set when the schedule fires) waits. A message, a stop or a move
//!   takes both fields away (`desk::leave_online`), so nothing starts beside what the user did.
//! - `waitsForAi` stays on the ticket while a new start goes, so a start that fails again goes on waiting without a
//!   second note.
//! - Times are the clock's, so time the Mac sleeps counts.
//!
//! Cheap: called from `ai_waits_tick`, which looks only at tickets that wait, in the in-memory lists.

use std::sync::Arc;

use serde_json::json;

use super::board::{ActiveRun, RunLoop, obj, ts};
use super::followup::iso_ms;
use super::limit::clock_time;
use super::rules;
use crate::git::repo::UNREACHABLE;
use crate::index::desk;
use crate::index::ticket::Tk;

/// How long after the schedule was due the ticket keeps trying.
const WAIT_MS: f64 = 4.0 * 3_600_000.0;
/// Time between two tries (the watcher looks every 30 s).
pub const RETRY_MS: f64 = 60_000.0;

/// The latest try of a waiting ticket: when, and whether it still goes.
pub struct Try {
    at: f64,
    going: bool,
}

/// When the ticket's wait ends (ms); None: it has none.
fn until(t: &Tk) -> Option<f64> {
    t.get("waitsForAi")?.get("until")?.as_str().map(iso_ms).filter(|x| x.is_finite())
}

impl RunLoop {
    /// A start failed because the online copy can't be reached (blocking). True: handled here (the ticket waits, or the
    /// user stopped it meanwhile); false: it ends as usual.
    pub(super) fn wait_for_online(&self, run: &Arc<ActiveRun>, msg: &str) -> bool {
        let _g = self.decide.lock();
        let (slug, id) = (run.slug.as_str(), run.id.as_str());
        let Some(t) = self.get(slug, id) else { return false };
        let again = desk::waits_for_online(&t.json);
        if let Some(chat) = run.chat() {
            // Another ticket's message couldn't be answered now: the ticket itself waits on.
            if chat.quiet && again {
                self.patch_quiet(slug, id, obj(json!({ "lastActivity": t.get("waitsForAi").and_then(|w| w.get("why")) })));
                return true;
            }
            return false;
        }
        let Some(due) = ts(&t, desk::SCHEDULE_DUE).map(iso_ms).filter(|x| x.is_finite()) else { return false };
        // Its state is kept as it is: the next start of the board resumes it.
        if self.shutting_down() {
            return true;
        }
        let mut p = self.end_status(run);
        p.extend(desk::leave_online(&t.json));
        if run.st.lock().stop_requested {
            self.note(slug, id, "Run stopped by user.");
            p.extend(obj(json!({ "outcome": "stopped", "lastActivity": null })));
            self.patch_quiet(slug, id, p);
            return true;
        }
        let (now, end) = (self.now(), due + WAIT_MS);
        // Over, or the user wrote meanwhile (their message starts its own run right after this one).
        if now >= end || !self.waiting(slug, id).is_empty() {
            self.patch_quiet(slug, id, desk::leave_online(&t.json));
            return false;
        }
        self.online_tries.lock().insert(Self::key(slug, id), Try { at: now, going: false });
        let why = format!("Can't reach the online copy of your project, trying again until {}", clock_time(end, now));
        let since = t.get("waitsForAi").filter(|_| again).and_then(|w| w.get("since")).cloned().unwrap_or_else(|| ckanban_core::time::iso(now).into());
        let provider = self.tickets.provider_of(slug, &t, self.profile(slug).as_ref());
        self.patch_quiet(slug, id, obj(json!({
            "status": "ready", "outcome": null, "error": null, "lastActivity": why,
            "waitsForAi": { "provider": provider, "online": true, "why": why, "since": since, "until": ckanban_core::time::iso(end), "error": msg },
        })));
        if !again {
            self.note(slug, id, &format!("{why}."));
        }
        true
    }

    /// The first start of a schedule's ticket has its copy of the project (blocking).
    pub(super) fn reached_online(&self, run: &Arc<ActiveRun>) {
        let _g = self.decide.lock();
        let (slug, id) = (run.slug.as_str(), run.id.as_str());
        let Some(t) = self.get(slug, id) else { return };
        let waited = desk::waits_for_online(&t.json);
        let mut p = desk::leave_online(&t.json);
        // The card shows the start's own line.
        p.remove("lastActivity");
        self.patch_quiet(slug, id, p);
        if waited {
            self.online_tries.lock().remove(&Self::key(slug, id));
            if run.chat().is_none() && !run.st.lock().stop_requested {
                self.note(slug, id, "The online copy of your project can be reached again: the run starts.");
            }
        }
    }

    /// One look at a ticket in Ready that waits for the online copy: ends the wait when its time is over, else starts a
    /// try in the background when the last one is long enough ago.
    pub(super) fn online_wait_tick(&self, slug: &str, seen: &Tk) {
        let _g = self.decide.lock();
        let id = seen.id.as_str();
        // Read again: the user may have taken it over since the list was read.
        let Some(t) = self.get(slug, id).filter(|t| t.status == "ready" && desk::waits_for_online(&t.json) && !self.is_running(slug, id)) else { return };
        if self.shutting_down() {
            return;
        }
        // The user's message came just as its start gave up: it starts the ticket, as a message does.
        if let Some(next) = self.waiting(slug, id).into_iter().next() {
            if !self.restart_pending() && !self.folder_busy(slug, &t) {
                self.start(slug, id, Some(rules::chat_for(&t.json, &next)), Some(super::board::msg_id(&next).to_string()));
            }
            return;
        }
        let now = self.now();
        let key = Self::key(slug, id);
        if until(&t).is_none_or(|end| now >= end) {
            self.online_tries.lock().remove(&key);
            self.end_online_wait(slug, &t);
            return;
        }
        {
            let mut tries = self.online_tries.lock();
            // A clock set back doesn't stop the tries.
            if tries.get(&key).is_some_and(|x| x.going || (now >= x.at && now - x.at < self.opts.online_retry_ms)) {
                return;
            }
            tries.insert(key, Try { at: now, going: true });
        }
        let (me, slug, id) = (self.arc(), slug.to_string(), id.to_string());
        self.rt.spawn(async move {
            // Its own task: a crash there still ends the try.
            let (git, s, i) = (me.git.clone(), slug.clone(), id.clone());
            let r = tokio::spawn(async move { git.reach_online(&s, &i).await }).await.unwrap_or_else(|e| Err(format!("{UNREACHABLE}: {e}")));
            let _ = tokio::task::spawn_blocking(move || me.after_online_try(&slug, &id, r)).await;
        });
    }

    /// A background try ended: the run starts when it got through (blocking).
    fn after_online_try(&self, slug: &str, id: &str, r: Result<(), String>) {
        let _g = self.decide.lock();
        let now = self.now();
        let key = Self::key(slug, id);
        let waits = |t: &Arc<Tk>| t.status == "ready" && desk::waits_for_online(&t.json) && !self.is_running(slug, id);
        let Some(t) = self.get(slug, id).filter(waits) else {
            self.online_tries.lock().remove(&key);
            return;
        };
        self.online_tries.lock().insert(key, Try { at: now, going: false });
        if let Err(msg) = &r
            && msg.starts_with(UNREACHABLE)
        {
            // The newest reason, for the message when the wait ends.
            if let Some(w) = t.get("waitsForAi").filter(|w| w.get("error").and_then(|e| e.as_str()) != Some(msg)) {
                let mut w = w.clone();
                w["error"] = json!(msg);
                self.patch_quiet(slug, id, obj(json!({ "waitsForAi": w })));
            }
            return;
        }
        // Any other failure shows when it starts, as for every ticket. What holds it now: the next try looks again.
        if until(&t).is_none_or(|end| now >= end) || self.restart_pending() || self.shutting_down() || self.folder_busy(slug, &t) {
            return;
        }
        if self.wait_for_seat(slug, &t) {
            return;
        }
        if let Some(why) = self.start(slug, id, None, None) {
            eprintln!("ticket {slug}/{id}: couldn't start once the online copy was back: {why}");
        }
    }

    /// The wait is over and the online copy never answered: the ticket ends as one that couldn't start.
    fn end_online_wait(&self, slug: &str, t: &Tk) {
        let msg = t.get("waitsForAi").and_then(|w| w.get("error")).and_then(|e| e.as_str()).unwrap_or(UNREACHABLE).to_string();
        self.note(slug, &t.id, &format!("Could not start: {msg}"));
        let mut p = desk::leave_online(&t.json);
        p.extend(obj(json!({ "status": "review", "outcome": "blocked", "error": msg })));
        self.patch_quiet(slug, &t.id, p);
        // What a run's end tells its feature (`after_run`).
        self.families.advance_after_run(slug, &t.id, false);
        self.families.after_run_end(slug, &t.id);
    }
}
