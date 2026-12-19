//! Caps, stalls and plan-limit waits (`src/board/board-limits.ts`) and the watcher that sends the automatic
//! "continue" once a usage limit has reset (`LimitWatcher` of `src/usage/limit.ts`).

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{RunError, RunLoop, msg_state, now_iso, obj, queued_of};
use super::limit::{AUTO_CONTINUE_PER_DAY, CONTINUE_DELAY_MS, CONTINUE_TEXT, clock_time, day_key, parse_reset};
use super::types::ChatOptions;
use crate::index::desk;
use crate::index::ticket::Tk;
use crate::provider::CLAUDE;
use crate::provider::run::DEFAULT_STALL_MINUTES;
use crate::runs::js::truthy;

fn due(t: &Tk, now: f64, delay_ms: f64, claude_ready: impl FnOnce() -> bool) -> bool {
    if !desk::waits_for_limit(t) {
        return false;
    }
    let Some(l) = t.get("limit") else { return false };
    if !truthy(l.get("auto")) || truthy(l.get("capped")) {
        return false;
    }
    let picked = truthy(l.get("userSet"));
    if !picked && truthy(l.get("recheckClaude")) && l.get("provider").and_then(Value::as_str).unwrap_or(CLAUDE) == CLAUDE {
        return claude_ready();
    }
    l.get("resetAt").and_then(Value::as_str).map(super::followup::iso_ms).is_some_and(|r| r + if picked { 0.0 } else { delay_ms } <= now)
}

/// `n.toFixed(2)`.
pub fn fixed2(n: f64) -> String {
    format!("{:.2}", (n * 100.0).round() / 100.0)
}

impl RunLoop {
    /// `stallMs`: the watchdog time for this board's runs in ms (0: off).
    pub fn stall_ms(&self, profile: &Map<String, Value>) -> u64 {
        if let Some(ms) = self.opts.stall_ms {
            return ms;
        }
        let m = profile.get("stallMinutes").and_then(Value::as_f64).unwrap_or(DEFAULT_STALL_MINUTES as f64);
        if m > 0.0 { (m * 60_000.0) as u64 } else { 0 }
    }

    /// `stallAction`: the Inbox's answer to a stalled run (stop, wait, restart).
    pub fn stall_action(&self, slug: &str, id: &str, action: &str) -> Result<Arc<Tk>, RunError> {
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        let run = self.run_of(slug, id);
        let handle = run.as_ref().and_then(|r| r.st.lock().handle.clone());
        let (Some(run), Some(h)) = (run, handle) else {
            if t.is("stalled") {
                return self.patch(slug, id, obj(json!({ "stalled": null })));
            }
            return Err(RunError::other("this ticket has no running run"));
        };
        if !t.is("stalled") || run.st.lock().restart_requested {
            return Err(RunError::other("this run is not stalled anymore"));
        }
        match action {
            "stop" => self.stop_run(&run),
            "wait" => {
                h.keep_waiting();
                self.note(slug, id, "Kept waiting on the stalled run.");
                self.patch(slug, id, obj(json!({ "stalled": null })))?;
            }
            _ => {
                run.st.lock().restart_requested = true;
                self.patch(slug, id, obj(json!({ "lastActivity": "Restarting…" })))?;
                h.stop();
            }
        }
        self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))
    }

    /// `capReached`: blocked until the user continues it with more budget.
    pub(super) fn cap_reached(&self, slug: &str, id: &str, base: Map<String, Value>, cap: f64, with_workflows: Option<f64>) {
        let msg = format!("Stopped at ${} cap", fixed2(cap));
        let why = match with_workflows {
            None => "this run spent its budget before it finished".to_string(),
            Some(w) => format!("this run and its extra agents spent ${}, so the board stopped the run and its workflow", fixed2(w)),
        };
        self.note(slug, id, &format!("{msg}: {why}. Continue it with more budget, or change the ticket's cap in its ⋯ menu."));
        let mut p = base;
        p.extend(obj(json!({ "outcome": "blocked", "error": msg, "capHit": { "capUsd": ckanban_core::jsnum::num(cap), "at": now_iso() } })));
        self.patch_quiet(slug, id, p);
    }

    /// `continueAfterCap`: "Continue with +$Y": "continue" in the same session, with a cap of add for that run.
    pub fn continue_after_cap(&self, slug: &str, id: &str, add: f64) -> Result<Arc<Tk>, RunError> {
        let _g = self.decide.lock();
        self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        if !(add.is_finite() && add > 0.0) {
            return Err(RunError::other("addUsd must be a positive amount"));
        }
        if self.is_running(slug, id) {
            return Err(RunError::other("this ticket is already running"));
        }
        self.patch(slug, id, obj(json!({ "capNextUsd": ckanban_core::jsnum::num(add) })))?;
        match self.chat(slug, id, CONTINUE_TEXT, ChatOptions::default()) {
            Ok(t) => Ok(t),
            Err(e) => {
                self.patch_quiet(slug, id, obj(json!({ "capNextUsd": null })));
                Err(e)
            }
        }
    }

    /// `limitHit`: wait for the reset (`reset_ms` when the provider knows it, else read from its words), then continue
    /// on its own unless turned off or capped. `provider`: the AI whose limit it is.
    pub(super) fn limit_hit(&self, slug: &str, id: &str, base: Map<String, Value>, message: &str, reset_ms: Option<f64>, provider: &str) {
        let Some(t) = self.get(slug, id) else { return };
        let now = self.now();
        let reset = reset_ms.filter(|r| r.is_finite() && *r > 0.0).unwrap_or_else(|| parse_reset(message, now));
        let today = day_key(now);
        let used = t.get("autoContinued").filter(|a| a.get("day").and_then(Value::as_str) == Some(&today)).and_then(|a| a.get("count")).and_then(Value::as_f64).unwrap_or(0.0);
        let capped = used >= AUTO_CONTINUE_PER_DAY as f64;
        let off = t.get("autoContinue") == Some(&Value::Bool(false));
        let auto = !off && !capped;
        let mut limit = obj(json!({ "resetAt": ckanban_core::time::iso(reset), "auto": auto, "at": ckanban_core::time::iso(now), "message": message }));
        if provider != crate::provider::CLAUDE {
            limit.insert("provider".into(), Value::String(provider.to_string()));
        }
        if capped && !off {
            limit.insert("capped".into(), Value::Bool(true));
        }
        // A message of the user's this run never read waits for the reset too, and turns the automatic continue on, as one
        // sent while it rests does (`hold`).
        let unread = queued_of(&t).iter().any(|m| msg_state(m) == "queued" && desk::of_user(m));
        let when = clock_time(reset, now);
        let next = if auto || unread {
            format!("It continues automatically at {when}.")
        } else if capped && !off {
            format!("It resets at {when}; it already continued automatically {AUTO_CONTINUE_PER_DAY} times today, so continue it yourself.")
        } else {
            format!("It resets at {when}.")
        };
        self.note(slug, id, &format!("Usage limit hit: {message}\n{next}"));
        let mut p = base;
        p.extend(obj(json!({ "outcome": "limit", "error": message, "limit": limit })));
        self.patch_quiet(slug, id, p);
        // Messages this run never read wait for the teammate (after the write above, so one sent meanwhile counts too).
        let _ = self.tickets.update_with(slug, id, |meta| {
            let mut p = Map::new();
            let mine = |m: &Value| m.as_object().is_some_and(|m| msg_state(m) == "queued" && desk::of_user(m));
            if meta.get("queued").and_then(Value::as_array).is_some_and(|q| q.iter().any(mine))
                && let Some(l) = meta.get("limit").and_then(Value::as_object).and_then(desk::hold_limit)
            {
                p.insert("limit".into(), l);
            }
            if let Some(q) = desk::set_state(meta, "queued", desk::HELD) {
                p.insert("queued".into(), q);
            }
            Ok(p)
        });
    }

    /// `continueAfterLimit`: "continue" to the same session through the normal chat path. auto: the board's own.
    pub fn continue_after_limit(&self, slug: &str, id: &str, auto: bool) -> Result<Arc<Tk>, RunError> {
        if !auto {
            self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        }
        self.snap_for_go_on(slug, id, None);
        // Read availability outside the decision lock. Recheck the current wait inside it
        // in case the user picked a later time while the snapshot was taken.
        let claude_ready = auto && self.work(CLAUDE).can;
        // One decision: Continue now and the automatic continue can't both send "continue".
        let _g = self.decide.lock();
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        if auto {
            if !due(&t, self.now(), CONTINUE_DELAY_MS, || claude_ready) || self.is_running(slug, id) {
                return Ok(t);
            }
            let day = day_key(self.now());
            let prev = t.get("autoContinued").filter(|a| a.get("day").and_then(Value::as_str) == Some(&day)).and_then(|a| a.get("count")).and_then(Value::as_f64).unwrap_or(0.0);
            self.patch(slug, id, obj(json!({ "autoContinued": { "day": day, "count": ckanban_core::jsnum::num(prev + 1.0) } })))?;
            let n = crate::index::desk::held(&t.json);
            let sent = match n {
                0 => "sent \"continue\".".to_string(),
                1 => "sent the message that waited.".to_string(),
                n => format!("sent the {n} messages that waited."),
            };
            self.note(slug, id, &format!("The usage limit has reset: {sent}"));
        }
        self.go_on(slug, id, None)
    }

    /// `setAutoContinue`: for the current wait and later limit hits of this ticket.
    pub fn set_auto_continue(&self, slug: &str, id: &str, auto: bool) -> Result<Arc<Tk>, RunError> {
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        let mut p = obj(json!({ "autoContinue": auto }));
        if let Some(Value::Object(l)) = t.get("limit") {
            let mut l = l.clone();
            l.insert("auto".into(), Value::Bool(auto));
            l.remove("capped");
            p.insert("limit".into(), Value::Object(l));
        }
        let out = self.patch(slug, id, p)?;
        if t.parent_id.is_some() {
            self.families.advance_plans(slug);
        }
        Ok(out)
    }

    /// `dueContinues`: tickets waiting for a usage limit to reset whose automatic continue is due.
    pub fn due_continues(&self, slug: &str, delay_ms: f64) -> Vec<String> {
        let now = self.now();
        let mut ready = None;
        self.tickets
            .list(slug)
            .tickets
            .iter()
            .filter(|t| due(t, now, delay_ms, || *ready.get_or_insert_with(|| self.work(CLAUDE).can)) && !self.is_running(slug, &t.id))
            .map(|t| t.id.clone())
            .collect()
    }

    pub fn limit_tick(&self) {
        self.refresh_work();
        for slug in self.boards() {
            for id in self.due_continues(&slug, CONTINUE_DELAY_MS) {
                if let Err(e) = self.continue_after_limit(&slug, &id, true) {
                    eprintln!("ticket {slug}/{id}: automatic continue after the usage limit failed: {e}");
                }
            }
        }
        // Messages to visitors who rested: the ones whose AI is back start.
        self.guest_holds_tick();
        // Resting teammates the user moved to another AI carry on there.
        self.moved_teammates_tick();
        // Tickets that wait for their own AI before their first run (a schedule's pick).
        self.ai_waits_tick();
    }

    /// The boards (folders under `profiles/`).
    pub fn boards(&self) -> Vec<String> {
        self.tickets.index.board_slugs()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Map, Value, json};

    use super::super::test_board::{board, ticket};
    use crate::provider::CLAUDE;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn saved_weekly_wait_rechecks_normal_claude_at_dispatch() {
        let b = board();
        let weekly = ckanban_core::time::iso(b.runs.now() + 6.0 * 86_400_000.0);
        let session = ckanban_core::time::iso(b.runs.now() + 3_600_000.0);
        let save = |extra: Value| {
            let mut limit = json!({"account":"b", "auto":true, "resetAt":weekly});
            limit.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            ticket(&b, "Waiting", json!({"status":"in_progress", "outcome":"limit", "limit":limit}))
        };
        let id = save(json!({}));
        save(json!({"account":"default"}));
        save(json!({"account":null}));
        save(json!({"provider":"codex"}));
        save(json!({"userSet":true}));
        save(json!({"auto":false}));
        save(json!({"auto":false,"capped":true}));
        save(json!({"capped":true}));
        // Reopen the saved tickets with a fresh index, just as on startup.
        let profile = std::fs::read(b.runs.root.join("profiles/b/profile.json")).unwrap();
        let (_, runs) = super::super::test_board::open(&b.runs.root, serde_json::from_slice(&profile).unwrap());
        let usage = b.runs.root.join("usage-last.json");
        std::fs::write(&usage, json!({"last":{"windows":[{"percent":100,"resetsAt":session}]}}).to_string()).unwrap();
        runs.limit_tick();
        assert!(runs.due_continues("b", super::CONTINUE_DELAY_MS).is_empty());
        assert!(runs.get("b", &id).unwrap().get("autoContinued").is_none());
        std::fs::write(&usage, json!({"last":{"windows":[]}}).to_string()).unwrap();
        runs.refresh_work();
        assert_eq!(runs.due_continues("b", super::CONTINUE_DELAY_MS), vec![id.clone()]);

        // A user can change the time between selection and dispatch.
        let picked = json!({"auto":true, "userSet":true, "resetAt":weekly, "recheckClaude":true});
        runs.patch("b", &id, super::obj(json!({"limit":picked}))).unwrap();
        let t = runs.continue_after_limit("b", &id, true).unwrap();
        assert_eq!(t.get("limit"), Some(&picked));
        assert!(t.get("autoContinued").is_none());
    }

    /// `limit` and the queue after a run with automatic continue off hits its limit with `queued` unread.
    fn after_limit(queued: Value) -> (Value, String, super::super::test_board::Board) {
        let b = board();
        let id = ticket(&b, "Footer", json!({ "status": "in_progress", "runCount": 1, "autoContinue": false, "queued": queued }));
        b.runs.limit_hit("b", &id, Map::new(), "You've hit your limit", None, CLAUDE);
        (b.core.tickets.get("b", &id).unwrap().get("limit").cloned().unwrap(), id, b)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unread_message_put_back_at_the_limit_turns_the_automatic_continue_on() {
        let mine = json!({ "id": "m1", "text": "blue footer", "state": "queued" });
        let peers = json!({ "id": "m2", "text": "Message from ticket", "state": "queued", "fromPlanner": true });
        let (limit, id, b) = after_limit(json!([mine, peers]));
        assert_eq!((&limit["auto"], &limit["autoFor"]), (&json!(true), &json!({ "message": true, "was": "off" })));
        assert!(b.core.tickets.get("b", &id).unwrap().get("queued").unwrap().as_array().unwrap().iter().all(|m| m["state"] == "held"));
        // Taken back: the user's own setting counts again, whatever another ticket sent.
        let t = b.runs.discard_queued("b", &id, "m1").unwrap();
        assert_eq!(t.get("limit").unwrap()["auto"], json!(false));
        // Only another ticket's message, or none: it stays off.
        assert_eq!(after_limit(json!([peers])).0["auto"], json!(false));
        assert_eq!(after_limit(json!([])).0["auto"], json!(false));
    }
}
