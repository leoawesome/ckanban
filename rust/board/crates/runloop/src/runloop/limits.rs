//! Caps, stalls and plan-limit waits (`src/board/board-limits.ts`) and the watcher that sends the automatic
//! "continue" once a usage limit has reset (`LimitWatcher` of `src/usage/limit.ts`).

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{RunError, RunLoop, now_iso, obj};
use super::limit::{AUTO_CONTINUE_PER_DAY, CONTINUE_DELAY_MS, CONTINUE_TEXT, clock_time, day_key, parse_reset};
use super::types::ChatOptions;
use crate::index::ticket::Tk;
use crate::provider::run::DEFAULT_STALL_MINUTES;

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
            Some(w) => format!("this run and its workflow's helper agents spent ${}, so the board stopped the run and its workflow", fixed2(w)),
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
    /// on its own unless turned off or capped. `provider`: the AI whose limit it is (only Claude's names an account).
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
        // With several Claude accounts: which one ran out, so the ticket can carry on with another (not Chrome's).
        if let Some(a) = t.get("claudeAccount").filter(|a| a.get("id").is_some() && provider == crate::provider::CLAUDE) {
            limit.insert("account".into(), a.get("id").cloned().unwrap_or(Value::Null));
            limit.insert("chrome".into(), a.get("chrome").cloned().unwrap_or(Value::Bool(false)));
            // Why it waits for Chrome's account ("used", "browser", "needs", "tag", "text"): the card says so.
            if let Some(why) = a.get("chromeWhy").filter(|w| w.is_string()) {
                limit.insert("chromeWhy".into(), why.clone());
            }
        }
        if capped && !off {
            limit.insert("capped".into(), Value::Bool(true));
        }
        let when = clock_time(reset, now);
        let next = if auto {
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
    }

    /// `continueAfterLimit`: "continue" to the same session through the normal chat path. auto: the board's own.
    pub fn continue_after_limit(&self, slug: &str, id: &str, auto: bool) -> Result<Arc<Tk>, RunError> {
        // One decision: Continue now and the automatic continue can't both send "continue".
        let _g = self.decide.lock();
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        if auto {
            let waits = t.s("outcome") == Some("limit") && t.get("limit").and_then(|l| l.get("auto")).is_some_and(|a| crate::runs::js::truthy(Some(a)));
            if !waits || self.is_running(slug, id) {
                return Ok(t);
            }
            let day = day_key(self.now());
            let prev = t.get("autoContinued").filter(|a| a.get("day").and_then(Value::as_str) == Some(&day)).and_then(|a| a.get("count")).and_then(Value::as_f64).unwrap_or(0.0);
            self.patch(slug, id, obj(json!({ "autoContinued": { "day": day, "count": ckanban_core::jsnum::num(prev + 1.0) } })))?;
            self.note(slug, id, "The usage limit has reset: sent \"continue\".");
        }
        self.chat(slug, id, CONTINUE_TEXT, ChatOptions::default())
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
        self.due_waits(slug, delay_ms, None).0
    }

    /// The tickets whose automatic continue is due, and those that can carry on with the account in use (`to`) now.
    fn due_waits(&self, slug: &str, delay_ms: f64, to: Option<&ckanban_core::claude_accounts::Accounts>) -> (Vec<String>, Vec<String>) {
        let now = self.now();
        let list = self.tickets.list(slug);
        let carry: Vec<String> = match to {
            Some(to) => list.tickets.iter().filter(|t| Self::carry_due(t, to) && !self.is_running(slug, &t.id)).map(|t| t.id.clone()).collect(),
            None => Vec::new(),
        };
        let due = list
            .tickets
            .iter()
            .filter(|t| !carry.contains(&t.id))
            .filter(|t| {
                let l = t.get("limit");
                t.s("outcome") == Some("limit")
                    && l.and_then(|l| l.get("auto")).is_some_and(|a| crate::runs::js::truthy(Some(a)))
                    && !self.is_running(slug, &t.id)
                    && t.status != "done"
                    && l.and_then(|l| l.get("resetAt")).and_then(Value::as_str).map(super::followup::iso_ms).is_some_and(|r| r + delay_ms <= now)
            })
            .map(|t| t.id.clone())
            .collect();
        (due, carry)
    }

    /// One pass of the limit watcher (blocking): Claude accounts that reset first, so the continues below use them.
    pub fn limit_tick(&self) {
        self.accounts_tick();
        let to = self.carry_target();
        // Whether the account in use is signed in: asked once per pass, and only when a ticket could carry on with it.
        let mut signed_in: Option<bool> = None;
        // Tickets with a lasting "Run on B" choice (their own or their main ticket's) don't wait for Chrome's account.
        let accounts = ckanban_core::claude_accounts::Accounts::load(&self.root);
        let mut usable_cache: std::collections::HashMap<String, bool> = Default::default();
        let mut usable = |c: &str| *usable_cache.entry(c.to_string()).or_insert_with(|| accounts.list.len() > 1 && accounts.get(c).is_some() && accounts.usable(&self.root, c, self.now()));
        for slug in self.boards() {
            // One account: no choice to follow, nothing to scan.
            let follow: Vec<String> = if accounts.list.len() < 2 { Vec::new() } else { self.tickets.list(&slug).tickets.iter().filter(|t| self.choice_due(&slug, t, &mut usable)).map(|t| t.id.clone()).collect() };
            for id in &follow {
                self.follow_choice(&slug, id);
            }
            let (mut due, carry) = self.due_waits(&slug, CONTINUE_DELAY_MS, to.as_ref());
            let carry: Vec<String> = carry.into_iter().filter(|id| !follow.contains(id)).collect();
            due.retain(|id| !follow.contains(id));
            if let Some(to) = &to
                && !carry.is_empty()
            {
                if *signed_in.get_or_insert_with(|| ckanban_core::claude_accounts::signed_in(&self.root, &to.active)) {
                    for id in carry {
                        self.carry_on(&slug, &id, to);
                    }
                } else {
                    // Signed out: they wait for their own account's reset, like every other limit wait.
                    due = self.due_waits(&slug, CONTINUE_DELAY_MS, None).0;
                    due.retain(|id| !follow.contains(id));
                }
            }
            for id in due {
                if let Err(e) = self.continue_after_limit(&slug, &id, true) {
                    eprintln!("ticket {slug}/{id}: automatic continue after the usage limit failed: {e}");
                }
            }
        }
        // Tickets that wait for their own AI or Claude account before their first run (a schedule's pick).
        self.ai_waits_tick();
    }

    /// The boards (folders under `profiles/`).
    pub fn boards(&self) -> Vec<String> {
        self.tickets.index.board_slugs()
    }
}
