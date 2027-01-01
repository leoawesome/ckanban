//! Stop, restart and resume (`src/board/board-recovery.ts`): Stop on a run, a main ticket's family Stop, the
//! restart gate (`requestRestart`: restarts once no work is active; after 6 hours it holds new work and restarts
//! within 2 minutes), shutdown (runs cut off are marked so the next start resumes them), `recover` (what the last daemon left: Bun's leftovers and Rust's are the
//! same files), and the one-click session fixes (fresh session, fresh chat, take over).

use std::sync::Arc;

use serde_json::{Value, json};

use super::board::{ActiveRun, RunError, RunLoop, corrupt, now_iso, obj, ts, uuid};
use super::rules;
use super::types::Chat;
use ckanban_core::time::{iso as iso_ms, now_ms as epoch_ms};
use crate::index::desk;
use crate::index::family::feature_rows;
use crate::index::ticket::Tk;

impl RunLoop {
    /// `stopRun`.
    pub fn stop_run(&self, run: &Arc<ActiveRun>) {
        // Not between start's register and its task (a stop there must see `started` and the run in the list).
        let _g = self.decide.lock();
        let token = run.st.lock().withdraw_start();
        self.clear_start(&run.slug, &run.id, &token);
        let (started, has_handle) = {
            let st = run.st.lock();
            (st.started, st.handle.is_some())
        };
        if !started && !has_handle && !self.git.busy(&run.slug, &run.id) {
            let end = self.end_status(run);
            let mut p = end.clone();
            if end.contains_key("status") {
                p.insert("outcome".into(), "stopped".into());
            }
            p.extend(obj(json!({ "lastActivity": null, "runStartedAt": null })));
            self.drop_run(run, p);
            self.note(&run.slug, &run.id, "Run stopped by user (it had never started).");
            return;
        }
        let first = !run.st.lock().stop_requested;
        if first && self.get(&run.slug, &run.id).is_some() {
            let line = || obj(json!({ "lastActivity": "Stopping…" }));
            // A disk with no room (`room.rs` waits for some) can't take the line: shown all the same.
            if self.patch_quiet(&run.slug, &run.id, line()).is_none() {
                self.tickets.show(&run.slug, &run.id, line());
            }
        }
        let (h, check) = {
            let mut st = run.st.lock();
            st.stop_requested = true;
            (st.handle.clone(), st.check_abort.clone())
        };
        if let Some(h) = h {
            h.stop();
        }
        // A done check running after the run: its whole process group goes too.
        if let Some(c) = check {
            c.notify_one();
        }
        self.git.stop_setup(&run.slug, &run.id);
    }

    /// `stop`: the ticket's run, a reply waiting for a slot, or a card In Progress with no run behind it.
    pub fn stop(&self, slug: &str, id: &str) -> bool {
        let _g = self.decide.lock();
        if let Some(r) = self.run_of(slug, id) {
            self.stop_run(&r);
            return true;
        }
        let Some(t) = self.get(slug, id) else { return false };
        if t.is("slotWait") {
            let _ = self.tickets.cancel_slot_wait(slug, id);
            return true;
        }
        // Waits for the online copy before its first run: it won't start by itself any more.
        if t.status == "ready" && desk::waits_for_online(&t.json) {
            self.note(slug, id, "Run stopped by user.");
            let mut p = obj(json!({ "status": "review", "outcome": "stopped", "error": null }));
            p.extend(desk::leave_online(&t.json));
            self.patch_quiet(slug, id, p);
            return true;
        }
        if t.status != "in_progress" {
            return false;
        }
        let auto = t.is("autoHuddle");
        self.note(slug, id, if auto { "Stopped by user while waiting for its auto huddle." } else { "Run stopped by user." });
        let mut p = obj(json!({ "status": "review", "outcome": "stopped", "error": null, "lastActivity": null }));
        if auto {
            p.insert("autoHuddle".into(), Value::Null);
        }
        self.patch_quiet(slug, id, p);
        true
    }

    /// Recheck the current owner under the same reentrant decision lock used by starts,
    /// chat and status changes. Return true for an unqueue, false for a stop, None for neither.
    pub fn cancel_owned(&self, slug: &str, id: &str, owns: impl Fn(&Tk) -> bool) -> Option<bool> {
        let _g = self.decide.lock();
        let t = self.get(slug, id)?;
        if !owns(&t) {
            return None;
        }
        if t.status == "ready" && !self.is_running(slug, id) {
            let mut p = obj(json!({ "status": "backlog" }));
            p.extend(desk::leave_online(&t.json));
            return self.patch_quiet(slug, id, p).map(|_| true);
        }
        self.stop(slug, id).then_some(false)
    }

    /// `toolTickets`: a main ticket's own tool tickets.
    fn tool_tickets(&self, slug: &str, main: &str) -> Vec<Arc<Tk>> {
        self.tickets.tool_tickets(slug, main)
    }

    /// `stopFamily`: a main ticket and its running tool tickets; (stopped anything, tool tickets stopped).
    pub fn stop_family(&self, slug: &str, id: &str) -> (bool, usize) {
        let stopped = self.stop(slug, id);
        let mut tools = 0;
        let mut sub_stopped = false;
        let t = self.get(slug, id);
        if let Some(t) = t.as_ref().filter(|t| t.main) {
            let mut queued = 0;
            for o in self.tool_tickets(slug, id) {
                if self.is_running(slug, &o.id) || o.status == "in_progress" {
                    if self.stop(slug, &o.id) {
                        tools += 1;
                    }
                } else if o.status == "ready" {
                    let mut p = obj(json!({ "status": "backlog" }));
                    p.extend(desk::leave_online(&o.json));
                    self.patch_quiet(slug, &o.id, p);
                    queued += 1;
                }
            }
            if let Some(now) = self.get(slug, id)
                && (tools > 0 || queued > 0)
                && matches!(now.plan_state(), Some("running" | "finishing"))
            {
                let mut plan = now.get("plan").and_then(Value::as_object).cloned().unwrap_or_default();
                plan.insert("state".into(), "paused".into());
                plan.insert("awaiting".into(), Value::Null);
                self.patch_quiet(slug, id, obj(json!({ "plan": plan })));
                self.note(slug, id, &format!("Stopped by you with {tools} running tool ticket{}; new tasks wait until you move this ticket to ready, write in its chat or press Resume.", if tools == 1 { "" } else { "s" }));
            }
            let list = self.tickets.list(slug);
            let subs: Vec<Arc<Tk>> = feature_rows(&list, id).iter().filter(|r| r.depth > 0 && list.at(r.idx).main).map(|r| list.tickets[r.idx].clone()).collect();
            for sub in subs {
                let was = sub.plan_state().map(str::to_string);
                let (s, n) = self.stop_family(slug, &sub.id);
                let paused = was.as_deref() != Some("paused") && self.get(slug, &sub.id).is_some_and(|x| x.plan_state() == Some("paused"));
                if s || paused {
                    tools += n;
                    sub_stopped |= s;
                    self.note(slug, &sub.id, &format!("Stopped with the feature \"{}\" it is part of.", t.title));
                }
            }
        }
        (stopped || tools > 0 || sub_stopped, tools)
    }

    /// `stopAll`.
    pub fn stop_all(&self) {
        let runs: Vec<Arc<ActiveRun>> = self.state.lock().runs.values().cloned().collect();
        for r in runs {
            self.stop_run(&r);
        }
    }

    /// `markInterrupted`: a chat reply cut off by shutdown is remembered so the next start resumes it.
    fn mark_interrupted(&self, r: &Arc<ActiveRun>) {
        let Some(t) = self.get(&r.slug, &r.id) else { return };
        let (chat, stop, handle, prompt, draft) = {
            let st = r.st.lock();
            (st.chat.clone(), st.stop_requested, st.handle.is_some(), st.prompt_msg_id.clone(), st.draft.clone())
        };
        let Some(chat) = chat else { return };
        if stop || t.status == "in_progress" {
            return;
        }
        if !handle && prompt.is_some() {
            return;
        }
        let mut i = obj(json!({ "at": now_iso(), "mode": chat.mode }));
        if chat.quiet {
            i.insert("quiet".into(), Value::Bool(true));
        }
        if chat.user {
            i.insert("user".into(), Value::Bool(true));
        }
        if chat.carries_on {
            i.insert("carriesOn".into(), Value::Bool(true));
        }
        chat.writer.mark(&mut i);
        if !draft.is_empty() {
            i.insert("partial".into(), Value::String(draft));
        }
        if !handle {
            i.insert("prompt".into(), if chat.raw { json!({ "text": chat.text, "raw": true }) } else { json!({ "text": chat.text }) });
        }
        self.patch_quiet(&r.slug, &r.id, obj(json!({ "interrupted": i, "lastActivity": null, "runStartedAt": null })));
    }

    /// `shutdown`: every run killed without an outcome; tickets stay as they are for `recover`. Waits at most 10 s for
    /// the stops (a wedged lock must not keep the process alive) and 6 s for the runs to end.
    pub async fn shutdown(self: &Arc<Self>) {
        let me = self.clone();
        let stops = tokio::task::spawn_blocking(move || {
            me.state.lock().shutting_down = true;
            me.families.shutdown();
            let runs: Vec<Arc<ActiveRun>> = me.state.lock().runs.values().cloned().collect();
            for r in &runs {
                me.mark_interrupted(r);
            }
            for r in &runs {
                let h = {
                    let mut st = r.st.lock();
                    st.stop_requested = true;
                    st.handle.clone()
                };
                if let Some(h) = h {
                    h.stop();
                }
                me.git.stop_setup(&r.slug, &r.id);
            }
            let asks: Vec<_> = std::mem::take(&mut *me.asks.lock());
            for (h, cut_off, _) in asks {
                cut_off();
                h.stop();
            }
        });
        if tokio::time::timeout(std::time::Duration::from_secs(10), stops).await.is_err() {
            eprintln!("ckanban-rs: stopping the runs took over 10s; going on with the shutdown");
        }
        let _ = tokio::time::timeout(std::time::Duration::from_secs(6), self.when_idle()).await;
    }

    /// `whenIdle`.
    pub async fn when_idle(&self) {
        loop {
            let runs: Vec<Arc<ActiveRun>> = self.state.lock().runs.values().cloned().collect();
            if runs.is_empty() {
                return;
            }
            for r in runs {
                r.finished().await;
            }
        }
    }

    /// `onRestartBusy`: more work a restart waits for (each call lists the board of each piece active now).
    pub fn on_restart_busy(&self, f: Arc<dyn Fn() -> Vec<String> + Send + Sync>) {
        self.restart_busy.lock().push(f);
    }

    /// `busyBoards`: the board of each piece of active work, repeats included.
    pub fn busy_boards(&self) -> Vec<String> {
        let mut out: Vec<String> = {
            let st = self.state.lock();
            st.runs.values().map(|r| r.slug.clone()).chain(st.ending.iter().cloned()).collect()
        };
        // Chat guests answering or waiting (`guest.rs`): a quiet restart waits for them too.
        out.extend(self.guest_jobs.lock().keys().filter_map(|k| k.split('/').next().map(str::to_string)));
        let fs: Vec<_> = self.restart_busy.lock().clone();
        for f in fs {
            out.extend(f());
        }
        out
    }

    /// Adds work that a restart cuts off and `active_list` names: the quick chats, the teammates in huddles.
    pub fn on_working(&self, f: super::board::WorkList) {
        self.working.lock().push(f);
    }

    /// Everything that works now on every board, for a restart that cuts it off or a deletion that would end it:
    /// `{ kind: run | visitor | question | quickChat | huddle, board, id, title, who?, carriesOn }`. `id` is the ticket
    /// (or quick chat); `carriesOn` whether it goes on by itself after a restart. As small as the list of runs.
    pub fn active_list(&self) -> Vec<Value> {
        let title = |b: &str, id: &str| self.get(b, id).map(|t| t.title.clone());
        let mut runs: Vec<(String, String)> = self.state.lock().runs.values().map(|r| (r.slug.clone(), r.id.clone())).collect();
        runs.sort();
        let mut out: Vec<Value> = runs.into_iter().map(|(b, id)| json!({ "kind": "run", "title": title(&b, &id), "board": b, "id": id, "carriesOn": true })).collect();
        // A visitor waiting in line has no answer to lose yet, but it doesn't go on after a restart either.
        let mut guests: Vec<(String, Option<String>)> = self.guest_jobs.lock().iter().map(|(k, s)| (k.clone(), s.current.clone().or_else(|| s.queue.front().map(|j| j.turn.clone())))).collect();
        guests.sort();
        for (key, turn) in guests {
            let mut p = key.splitn(3, '/');
            let (b, id, who) = (p.next().unwrap_or(""), p.next().unwrap_or(""), p.next().unwrap_or(""));
            let t = self.get(b, id);
            let named = t.as_ref().and_then(|t| {
                let turns = t.get("guestTurns")?.as_array()?;
                let turn = turns.iter().find(|x| x["id"].as_str() == turn.as_deref())?;
                match turn["teammate"].as_str() {
                    Some(n) => self.tickets.team().and_then(|w| w.who(b).choice(n).and_then(|r| r.get("handle").and_then(Value::as_str).map(|h| format!("@{h}")))).or_else(|| Some(n.to_string())),
                    None => turn["ai"].as_str().map(|a| crate::provider::provider_name(a).to_string()),
                }
            });
            out.push(json!({ "kind": "visitor", "title": t.map(|t| t.title.clone()), "board": b, "id": id, "who": named.unwrap_or_else(|| who.to_string()), "carriesOn": false }));
        }
        let asked: Vec<(String, String)> = self.asks.lock().iter().filter_map(|(_, _, about)| about.clone()).collect();
        out.extend(asked.into_iter().map(|(b, id)| json!({ "kind": "question", "title": title(&b, &id), "board": b, "id": id, "carriesOn": false })));
        let more: Vec<_> = self.working.lock().clone();
        for f in more {
            out.extend(f());
        }
        out
    }

    /// `activeWork`.
    pub fn active_work(&self) -> usize {
        self.busy_boards().len()
    }

    /// The restart's state for the page (`GET /api/restart`, `restart.updated`): `pending` true while it holds new
    /// work; `mode` "quiet" (waits for a moment with no run active, holds nothing), "holding" (the backstop or Restart
    /// now) or null; `waiting` the work active now; `since` when it was asked for and `holdAt` when a quiet wait turns
    /// into holding (ISO, null without a restart).
    pub fn restart_state(&self) -> Value {
        let (want, holding) = {
            let st = self.state.lock();
            (st.restart_want, st.restart_pending)
        };
        let mode = match (want, holding) {
            (_, true) => json!("holding"),
            (Some(_), false) => json!("quiet"),
            (None, false) => Value::Null,
        };
        json!({
            "pending": holding,
            "waiting": self.active_work(),
            "mode": mode,
            "since": want.map(|w| iso_ms(w.since_ms)),
            "holdAt": want.map(|w| iso_ms(w.hold_at_ms)),
        })
    }

    /// `emitRestart`.
    pub fn emit_restart(&self) {
        let mut e = obj(json!({ "type": "restart.updated" }));
        if let Value::Object(s) = self.restart_state() {
            e.extend(s);
        }
        self.bus.emit_json(Value::Object(e));
    }

    /// `restartWorkChanged`: a piece of work ended (or a quick chat reply) while a restart is wanted.
    pub fn restart_work_changed(&self) {
        if self.restart_wanted() {
            self.emit_restart();
        }
    }

    /// Asks for a restart when the board is quiet: nothing is held, and `on_idle` runs at the first moment no work is
    /// active on any board. If that hasn't happened `quiet_max_ms` from now, the restart holds new work (as
    /// `restart_pending`) and runs `on_idle` once the work ends, at most `hold_max_ms` later (cut-off runs carry on
    /// after the restart). Requests while one waits merge into it. (running now, a restart was already wanted).
    pub fn request_restart(self: &Arc<Self>, on_idle: Arc<dyn Fn() + Send + Sync>, quiet_max_ms: u64, hold_max_ms: u64) -> (usize, bool) {
        let running = self.active_work();
        let now = epoch_ms();
        {
            let mut st = self.state.lock();
            if st.restart_want.is_some() {
                return (running, true);
            }
            st.restart_want = Some(super::board::RestartWant { since_ms: now, hold_at_ms: now + quiet_max_ms as f64 });
        }
        self.emit_restart();
        let me = self.clone();
        self.rt.spawn(async move {
            use std::time::Duration;
            // Wall clock (as `holdAt` on the page), so a Mac asleep meanwhile doesn't stretch the waits.
            let mut hold_end: Option<f64> = None;
            let mut last = running;
            loop {
                tokio::time::sleep(Duration::from_millis(200)).await;
                if me.state.lock().restart_fired {
                    // Restart now went ahead.
                    return;
                }
                // Polled: a run ending between two looks is never missed, and no lock is held across the sleep.
                let n = me.active_work();
                if n == 0 {
                    if hold_end.is_some() {
                        break;
                    }
                    // Quiet: hold new work and look again in one step under `decide`, where every starter checks the
                    // hold and registers its run, so nothing starts in the moment before the restart and gets cut off
                    // seconds in. Something started in between: back to the quiet wait. On the blocking pool: decide
                    // may be held through a git check.
                    let m = me.clone();
                    let quiet = tokio::task::spawn_blocking(move || m.hold_if_quiet()).await.unwrap_or(false);
                    if quiet {
                        break;
                    }
                    continue;
                }
                let t = epoch_ms();
                let hold_at = me.state.lock().restart_want.map(|w| w.hold_at_ms);
                match hold_end {
                    None if hold_at.is_some_and(|h| t >= h) => {
                        me.state.lock().restart_pending = true;
                        hold_end = Some(t + hold_max_ms as f64);
                        eprintln!("restart: no quiet moment in {}s; holding new work, restarting within {}s", quiet_max_ms / 1000, hold_max_ms / 1000);
                        me.emit_restart();
                        last = n;
                        continue;
                    }
                    Some(end) if t >= end => {
                        eprintln!("restart: {n} run(s) still active after {}s; restarting anyway", hold_max_ms / 1000);
                        break;
                    }
                    _ => {}
                }
                // Runs started or ended without an event of their own: keep the page's count right.
                if n != last {
                    last = n;
                    me.emit_restart();
                }
            }
            if me.fire_restart() {
                on_idle();
            }
        });
        (running, false)
    }

    /// The quiet wait's last look, atomic with every starter (they check `restart_pending` and register their run
    /// under `decide`): holds new work, then true when no work is active; else lets new work start again (unless the
    /// backstop or Restart now holds it meanwhile) and false. Blocking: takes `decide` (never while asking the other
    /// work's counts).
    pub(crate) fn hold_if_quiet(&self) -> bool {
        let g = self.decide.lock();
        let runs_active = {
            let mut st = self.state.lock();
            st.restart_pending = true;
            !st.runs.is_empty() || !st.ending.is_empty()
        };
        // The other work (quick chats, huddle helpers, schedule commands) is counted outside `decide`: their locks are
        // their own, and they see the hold already.
        drop(g);
        if !runs_active && self.active_work() == 0 {
            return true;
        }
        let _g = self.decide.lock();
        let mut st = self.state.lock();
        let now_asked = st.restart_fired || st.restart_want.is_some_and(|w| w.hold_at_ms <= epoch_ms());
        if !now_asked {
            st.restart_pending = false;
        }
        false
    }

    /// Restart now: holds new work and runs `on_idle` at once (after a moment, so the answer to the asker goes out);
    /// a quiet wait in progress is dropped. Runs cut off carry on after the restart.
    pub fn restart_now(self: &Arc<Self>, on_idle: Arc<dyn Fn() + Send + Sync>) -> usize {
        let running = self.active_work();
        let now = epoch_ms();
        {
            let mut st = self.state.lock();
            st.restart_pending = true;
            let want = st.restart_want.get_or_insert(super::board::RestartWant { since_ms: now, hold_at_ms: now });
            want.hold_at_ms = want.hold_at_ms.min(now);
        }
        self.emit_restart();
        let me = self.clone();
        self.rt.spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            if me.fire_restart() {
                on_idle();
            }
        });
        running
    }

    /// Marks the restart as gone ahead: true for the first caller only, so it runs once.
    fn fire_restart(&self) -> bool {
        let mut st = self.state.lock();
        !std::mem::replace(&mut st.restart_fired, true)
    }

    /// `recover`: what the last daemon left: work runs to resume, follow-up wakes, main tickets to wake from their
    /// events, chat replies cut off or held, and queued messages no run got to. Blocking.
    pub fn recover(&self) {
        let _g = self.decide.lock();
        let mut starts = Vec::new();
        for slug in self.boards() {
            // Read saved work before an interrupted child is put back in Ready.
            let saved = self.tickets.list(&slug);
            for t in saved.planners().filter(|t| t.main && t.status == "planning") {
                self.families.sync_build(&slug, &saved, t);
            }
            let list = self.tickets.list(&slug);
            for t in list.tickets.iter() {
                if let Some(token) = t.get("startRequested").filter(|_| t.is("startRequested"))
                    && matches!(t.status.as_str(), "planning" | "backlog")
                {
                    starts.push((slug.clone(), t.id.clone(), token.clone()));
                    continue;
                }
                self.cut_ghosts(&slug, t);
                // Older daemons parked work for a review slot. Resume it through normal
                // restart handling below. A live room still owns its host until it closes.
                let recovered;
                let t = if t.get("autoHuddle").and_then(|a| a.get("state")).and_then(Value::as_str) == Some("waiting") {
                    let Some(updated) = self.patch_quiet(&slug, &t.id, obj(json!({ "autoHuddle": null, "lastActivity": null }))) else { continue };
                    recovered = updated;
                    &recovered
                } else {
                    t
                };
                // A run asked to do the job as one session and the daemon stopped before that run's end switched it:
                // switch it now and continue the same session as a work run (instead of waking it as a main ticket).
                if t.is("oneSessionAsked") && !self.is_running(&slug, &t.id) {
                    if self.switch_to_one_session(&slug, t) {
                        self.note(&slug, &t.id, rules::ONE_SESSION_RECOVERED);
                        let p = obj(json!({ "status": "ready", "outcome": null, "lastActivity": null, "runStartedAt": null, "interrupted": null, "waitingOn": null, "stalled": null, "followUpRun": null }));
                        self.patch_quiet(&slug, &t.id, p);
                    }
                    continue;
                }
                if t.status != "in_progress" || t.is("slotWait") || t.is("autoHuddle") || self.is_running(&slug, &t.id) {
                    continue;
                }
                if let Some(rt) = t.get("followUpRun").filter(|v| crate::runs::js::truthy(Some(v))) {
                    self.note(&slug, &t.id, "Follow-up interrupted by daemon restart; resuming.");
                    let back = rt.get("returnTo").and_then(Value::as_str).unwrap_or("review").to_string();
                    self.patch_quiet(&slug, &t.id, obj(json!({ "status": back, "lastActivity": null })));
                    let chat = Chat { text: crate::prompts::chat::interrupted_prompt(), mode: "act".into(), raw: true, return_to: Some(back), follow_up: true, writer: super::writer::By::Board.into(), ..Default::default() };
                    self.start(&slug, &t.id, Some(chat), None);
                    continue;
                }
                if t.main {
                    // A delegating main can be In Progress with only its children running.
                    // Let the plan pass settle it. Replaying a wake would reopen a closed plan.
                    if !t.is("runStartedAt") && !t.is("interrupted")
                        && !t.get("plan").is_some_and(|p| crate::runs::js::truthy(p.get("awaiting")))
                        && list.direct_tasks(&t.id).any(|k| crate::families::board::Families::build_task(k))
                    {
                        continue;
                    }
                    self.note(&slug, &t.id, "Interrupted by daemon restart; waking it again from its saved events.");
                    let mut plan = t
                        .get("plan")
                        .and_then(Value::as_object)
                        .cloned()
                        .unwrap_or_else(|| obj(json!({ "state": "running", "wakeups": 0, "startedAt": now_iso(), "originalCount": 0, "inbox": [], "seen": {}, "retries": {}, "awaiting": null })));
                    let st = plan.get("state").and_then(Value::as_str).unwrap_or("").to_string();
                    let awaiting_final = plan.get("awaiting").and_then(Value::as_str) == Some("final");
                    let next = if awaiting_final || st == "done" || st == "finishing" { "running".to_string() } else { st };
                    plan.insert("state".into(), Value::String(next));
                    plan.insert("awaiting".into(), Value::Null);
                    let mut inbox = plan.get("inbox").and_then(Value::as_array).cloned().unwrap_or_default();
                    inbox.push(json!("The board restarted while your last run was going; check where things stand before you continue."));
                    plan.insert("inbox".into(), Value::Array(inbox));
                    self.patch_quiet(&slug, &t.id, obj(json!({ "status": "review", "outcome": null, "lastActivity": null, "plan": plan })));
                    continue;
                }
                let awaiting = t.get("plan").and_then(|p| p.get("awaiting")).filter(|a| crate::runs::js::truthy(Some(a))).cloned();
                if let Some(a) = awaiting
                    && crate::index::attention::plan_active(t)
                {
                    self.note(&slug, &t.id, "Planner interrupted by daemon restart; waking it again.");
                    let mut plan = t.get("plan").and_then(Value::as_object).cloned().unwrap_or_default();
                    if a.as_str() == Some("final") {
                        plan.insert("state".into(), "finishing".into());
                    }
                    plan.insert("awaiting".into(), Value::Null);
                    plan.insert("seen".into(), json!({}));
                    self.patch_quiet(&slug, &t.id, obj(json!({ "status": "review", "outcome": null, "lastActivity": null, "plan": plan })));
                    continue;
                }
                self.note(&slug, &t.id, "Interrupted by daemon restart; resuming.");
                self.patch_quiet(&slug, &t.id, obj(json!({ "status": "ready" })));
            }
            self.dispatch(&slug);
            self.families.advance_plans(&slug);
            // Chat replies a restart cut off (or held back): continue them in the same session and mode.
            let list = self.tickets.list(&slug);
            for t in list.tickets.iter() {
                let Some(i) = t.get("interrupted").filter(|v| crate::runs::js::truthy(Some(v))).cloned() else { continue };
                if t.is("startRequested") || self.is_running(&slug, &t.id) || t.status == "in_progress" || corrupt(t) {
                    continue;
                }
                if !crate::runs::js::truthy(i.get("held")) {
                    self.note(&slug, &t.id, "Reply interrupted by daemon restart; resuming.");
                }
                let b = |k: &str| crate::runs::js::truthy(i.get(k));
                let mode = i.get("mode").and_then(Value::as_str).unwrap_or("act").to_string();
                if let Some(p) = i.get("prompt").filter(|v| crate::runs::js::truthy(Some(v))) {
                    let chat = Chat { text: p.get("text").and_then(Value::as_str).unwrap_or("").into(), mode, raw: crate::runs::js::truthy(p.get("raw")), writer: i.as_object().map(super::writer::Writer::of).unwrap_or_default(), quiet: b("quiet"), user: b("user"), carries_on: b("carriesOn"), ..Default::default() };
                    self.start(&slug, &t.id, Some(chat), None);
                } else if self.waiting(&slug, &t.id).is_empty() {
                    let chat = Chat { text: crate::prompts::chat::interrupted_prompt(), mode, raw: true, writer: super::writer::By::Board.into(), quiet: b("quiet"), user: b("user"), carries_on: b("carriesOn"), ..Default::default() };
                    self.start(&slug, &t.id, Some(chat), None);
                }
            }
            // Messages a restarted chat run never got to: answer them now.
            let list = self.tickets.list(&slug);
            for t in list.tickets.iter() {
                // A resting teammate reads the user's messages when it is back, not because the board restarted.
                if crate::index::desk::rest(t).is_some() {
                    self.keep_held(&slug, &t.id);
                }
                if !t.is("startRequested") {
                    self.answer_waiting(&slug, &t.id);
                }
            }
        }
        // after_update dispatches on another thread. Release decide before waiting on it.
        drop(_g);
        for (slug, id, token) in starts {
            if self.get(&slug, &id).is_some_and(|t| t.get("startRequested") == Some(&token)) {
                if let Some(h) = crate::tickets::huddle_gate::start_gate(&*self.tickets.hooks(), &slug, &id, true) {
                    self.note(&slug, &id, &crate::tickets::huddle_gate::user_message(&h));
                } else if let Err((_, reason)) = self.tickets.start_from_chat(&slug, &id, &token) {
                    self.clear_start(&slug, &id, &token);
                    if !self.fix_design(&slug, &id) {
                        self.note(&slug, &id, &format!("Could not start: {reason}"));
                    }
                } else {
                    continue;
                }
                self.clear_start(&slug, &id, &token);
            }
        }
        // Requests to turn version history on saved before the restart, once their folder is free.
        self.check_version_history_requests();
    }

    /// Starts a reply to the first message that waits in an idle ticket's queue (the rest follow in its run). A ticket in
    /// Ready or waiting for the folder takes them when it starts.
    pub(super) fn answer_waiting(&self, slug: &str, id: &str) {
        // Skip idle tickets cheaply. Pause may hold the input before we take
        // the same decision lock as dispatch, so read the queue again inside.
        if self.waiting(slug, id).is_empty() {
            return;
        }
        let _g = self.decide.lock();
        let Some(next) = self.waiting(slug, id).into_iter().next() else { return };
        let Some(t) = self.get(slug, id) else { return };
        if self.is_running(slug, id) || t.status == "ready" || t.is("slotWait") || corrupt(&t) {
            return;
        }
        let chat = rules::chat_for(&t.json, &next);
        if rules::takes_slot(Some(&chat), t.main) && chat.act() && self.folder_busy(slug, &t) {
            let _ = self.wait_for_slot(slug, id);
        } else {
            self.start(slug, id, Some(chat), Some(super::board::msg_id(&next).to_string()));
        }
    }

    // ---- One-click recovery from a lost or busy session ----

    /// `requeue`: the ticket's work run starts now if it can, otherwise when it may.
    pub fn requeue(&self, slug: &str, id: &str) -> Result<Arc<Tk>, RunError> {
        if let Some(t) = self.get(slug, id) {
            if !t.tool && matches!(t.status.as_str(), "planning" | "backlog") {
                return Err(RunError::conflict(crate::tickets::start::NEED_START));
            }
            if let Err(why) = self.tickets.check_start_asked(slug, &t) {
                if self.fix_design(slug, id) {
                    return self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")));
                }
                return Err(RunError::conflict(why));
            }
        }
        self.patch(slug, id, obj(json!({ "status": "ready", "outcome": null, "error": null })))?;
        self.dispatch(slug);
        self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))
    }

    /// `recoverable`.
    pub(crate) fn recoverable(&self, slug: &str, id: &str) -> Result<Arc<Tk>, RunError> {
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        if corrupt(&t) {
            return Err(RunError::other("ticket file is corrupt"));
        }
        if self.is_running(slug, id) {
            return Err(RunError::conflict("A teammate is already working on this ticket"));
        }
        Ok(t)
    }

    /// `startFresh`: a new session, the copy kept, a work run queued that continues from the branch.
    pub fn start_fresh(&self, slug: &str, id: &str) -> Result<Arc<Tk>, RunError> {
        self.recoverable(slug, id)?;
        self.patch(slug, id, obj(json!({ "sessionId": uuid(), "sessionStarted": false, "freshSession": true, "carryChat": null })))?;
        self.note(slug, id, "Started a fresh session: the previous conversation is gone, so your teammate continues from the ticket, its last result and the branch as it is now.");
        self.requeue(slug, id)
    }

    /// `freshChat`: the next message starts a new Claude session; history, status and outputs stay.
    pub fn fresh_chat(&self, slug: &str, id: &str) -> Result<Arc<Tk>, RunError> {
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        if corrupt(&t) {
            return Err(RunError::other("ticket file is corrupt"));
        }
        if self.is_running(slug, id) {
            return Err(RunError::conflict("A teammate is working on this ticket; start a fresh chat once they are done"));
        }
        if t.is("freshSession") {
            return Ok(t);
        }
        self.start_fresh_chat(slug, id, false)
    }

    /// `takeOver`: the session is no longer open in a terminal (or was in the board's own, closed here): resume
    /// here. (ticket, external: open in a terminal the board can't close).
    pub async fn take_over(self: &Arc<Self>, slug: &str, id: &str) -> Result<(Arc<Tk>, bool), RunError> {
        let me = self.clone();
        let (s, i) = (slug.to_string(), id.to_string());
        let t = tokio::task::spawn_blocking(move || me.recoverable(&s, &i)).await.map_err(|e| RunError::other(e.to_string()))??;
        if let Some(sid) = ts(&t, "sessionId") {
            // STAND-IN (R9/R7b): a session open in the board's own terminal (the dock) isn't closed here yet.
            if self.provider.open_elsewhere(sid, ts(&t, "workdir")).await {
                return Ok((t, true));
            }
        }
        let me = self.clone();
        let (s, i) = (slug.to_string(), id.to_string());
        let t = tokio::task::spawn_blocking(move || {
            me.note(&s, &i, "Took over the session: it was no longer open in a terminal, so the run resumed here.");
            me.requeue(&s, &i)
        })
        .await
        .map_err(|e| RunError::other(e.to_string()))??;
        Ok((t, false))
    }

    /// `endQuietly`: a quiet schedule's ticket whose run found nothing goes, noted in the schedule's history with its
    /// cost (also counted in today's spend, R10).
    pub(super) async fn end_quietly(self: &Arc<Self>, slug: &str, id: &str, end: &(String, f64)) -> bool {
        let me = self.clone();
        let (s, i, end) = (slug.to_string(), id.to_string(), end.clone());
        tokio::task::spawn_blocking(move || {
            let Some(t) = me.get(&s, &i) else { return false };
            if !t.is("scheduleId") || t.status != "done" || me.is_running(&s, &i) || !me.waiting(&s, &i).is_empty() {
                return false;
            }
            let sid = t.s("scheduleId").unwrap_or("").to_string();
            match me.tickets.delete(&s, &i) {
                Ok(()) => {
                    me.look_nothing(&s, &t, &super::board::RunEnd { summary: end.0.clone(), cost: end.1, ..Default::default() });
                    if let Some(h) = me.schedules.get() {
                        h.quiet_ended(&s, &sid, &i, &end.0, end.1);
                    }
                    true
                }
                Err((_, e)) => {
                    eprintln!("ticket {s}/{i}: could not remove the quiet schedule run: {e}");
                    false
                }
            }
        })
        .await
        .unwrap_or(false)
    }

    /// `nudgeStatus`: after a chat reply or plan wake of a feature's top ticket that didn't update the status while
    /// the family changed, one short quiet turn asking Claude to update it. At most once per run.
    pub(super) async fn nudge_status(self: Arc<Self>, run: Arc<ActiveRun>, started_at: String) -> bool {
        let me = self.clone();
        let r = run.clone();
        let go = tokio::task::spawn_blocking(move || me.nudge_turn(&r, &started_at)).await.unwrap_or(false);
        if go {
            self.execute_once(run, false, None).await;
        }
        go
    }

    fn nudge_turn(&self, run: &Arc<ActiveRun>, started_at: &str) -> bool {
        {
            let st = run.st.lock();
            if st.nudged || !st.status_eligible || st.stop_requested || st.limit_hit {
                return false;
            }
        }
        if self.shutting_down() || self.restart_pending() || !self.waiting(&run.slug, &run.id).is_empty() {
            return false;
        }
        let list = self.tickets.list(&run.slug);
        let Some(top) = crate::index::family::feature_root(&list, &run.id).map(|i| list.tickets[i].clone()) else { return false };
        if top.id != run.id || !crate::families::rules::is_feature(&list, &top) {
            return false;
        }
        let dir = self.tickets.ticket_dir(&run.slug, &run.id).join("outputs");
        let Some(saved) = crate::families::status::read_status(&dir) else { return false };
        if saved.get("claudeAt").and_then(Value::as_str).is_some_and(|c| c >= started_at) {
            return false;
        }
        let rows: Vec<Arc<Tk>> = feature_rows(&list, &top.id).into_iter().skip(1).map(|r| list.tickets[r.idx].clone()).collect();
        let sig = crate::families::plan::family_sig(rows.iter().map(|t| &**t));
        let before = saved.get("familySig").and_then(Value::as_str).unwrap_or("").to_string();
        if before == sig {
            return false;
        }
        run.st.lock().nudged = true;
        let Some(path) = self.families.refresh_status_file(&run.slug, &run.id) else { return false };
        let mode = run.chat().map(|c| c.mode).unwrap_or_else(|| "act".into());
        let open: Vec<crate::prompts::types::Question> = self.get(&run.slug, &run.id).map(|t| self.open_form(&t)).unwrap_or_default().into_iter().filter_map(|q| serde_json::from_value(q).ok()).collect();
        let titles: Vec<(String, String)> = rows.iter().map(|t| (t.id.clone(), t.title.clone())).collect();
        let changes = rules::sig_changes(&before, &sig, &titles);
        let text = crate::prompts::planning::status_nudge_prompt(&path.to_string_lossy(), &changes, &open);
        {
            let mut st = run.st.lock();
            st.chat = Some(Chat { text, mode, raw: true, quiet: true, nudge: true, writer: super::writer::By::Board.into(), ..Default::default() });
            st.prompt_msg_id = None;
            st.in_flight.clear();
            st.handle = None;
            st.retried = false;
            st.restart_requested = false;
        }
        self.begin(run).is_ok()
    }

    /// Bun's `addComment` route call: a comment by the user, or with `from` a note another ticket's run left.
    pub fn add_comment(&self, slug: &str, id: &str, text: &str, from: Option<&str>) -> Result<Value, RunError> {
        Ok(self.tickets.add_comment(slug, id, text, from)?)
    }

    /// `linkSession`: a Claude session the user already started in the board's folder (None unlinks).
    pub async fn link_session(self: &Arc<Self>, slug: &str, id: &str, session: Option<&str>) -> Result<Arc<Tk>, RunError> {
        let (profile, t) = (self.profile(slug), self.get(slug, id));
        let (Some(profile), Some(t)) = (profile, t) else { return Err(RunError::other("ticket not found")) };
        if self.is_running(slug, id) {
            return Err(RunError::other("ticket is running; stop it before linking a session"));
        }
        if let Some(s) = session
            && !(s.len() == 36 && s.chars().all(|c| c.is_ascii_hexdigit() || c == '-'))
        {
            return Err(RunError::other("invalid session id"));
        }
        if let (Some(wt), Some(_)) = (ts(&t, "worktree"), session) {
            let r = self.git.remove_ticket_worktree(&Value::Object(profile.clone()), std::path::Path::new(wt)).await;
            if !r.removed {
                return Err(RunError::other(format!("ticket already has a worktree with changes ({wt}); cannot switch session")));
            }
        }
        let p = match session {
            None => obj(json!({ "sessionId": null, "workdir": null })),
            Some(s) => obj(json!({ "sessionId": s, "workdir": profile.get("path").cloned().unwrap_or(Value::Null), "worktree": null, "runCount": 0, "lastRunAt": now_iso(), "status": "review" })),
        };
        let me = self.clone();
        let (s, i) = (slug.to_string(), id.to_string());
        tokio::task::spawn_blocking(move || me.patch(&s, &i, p)).await.map_err(|e| RunError::other(e.to_string()))?
    }
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use parking_lot::Mutex;
    use tokio::sync::watch;

    use super::super::board::{RunLoopDeps, RunLoopOptions, RunSt};
    use super::*;
    use crate::api::StandIn;
    use crate::core::{Core, Services};
    use crate::families::Families;
    use crate::git::landing::Git;
    use crate::git::ops::mem::MemBoard;

    fn test_loop(d: &std::path::Path) -> Arc<RunLoop> {
        let core = Core::new(d, Services::stand_ins());
        let git = Git::new(d, Arc::new(MemBoard::default()));
        RunLoop::new(RunLoopDeps {
            root: d.to_path_buf(),
            tickets: core.tickets.clone(),
            bus: core.bus.clone(),
            families: Families::new(core.tickets.clone(), core.reads.clone()),
            git,
            sessions: Arc::new(StandIn),
            huddles: Arc::new(StandIn),
            browsers: None,
            devices: Arc::new(StandIn),
            satellite: Arc::new(StandIn),
            opts: RunLoopOptions::new("claude"),
        })
    }

    fn add_run(runs: &RunLoop, id: &str) {
        let run = Arc::new(ActiveRun { slug: "b".into(), id: id.into(), no_edit: false, st: Mutex::new(RunSt::default()), done: watch::channel(false).0 });
        runs.state.lock().runs.insert(RunLoop::key("b", id), run);
    }

    fn end_run(runs: &RunLoop, id: &str) {
        runs.state.lock().runs.remove(&RunLoop::key("b", id));
    }

    /// An `on_idle` that counts its calls.
    fn counter() -> (Arc<std::sync::atomic::AtomicUsize>, Arc<dyn Fn() + Send + Sync>) {
        let n = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let n2 = n.clone();
        (n, Arc::new(move || {
            n2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }))
    }

    async fn wait_for(what: &str, f: impl Fn() -> bool) {
        let t0 = Instant::now();
        while !f() {
            assert!(t0.elapsed() < Duration::from_secs(10), "timed out waiting for {what}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_quiet_restart_holds_nothing_merges_requests_and_goes_when_the_last_run_ends() {
        let d = tempfile::tempdir().unwrap();
        let runs = test_loop(d.path());
        add_run(&runs, "t1");
        let (fired, on_idle) = counter();
        assert_eq!(runs.request_restart(on_idle.clone(), 60_000, 1_000), (1, false));
        let st = runs.restart_state();
        assert_eq!((st["pending"].clone(), st["mode"].clone(), st["waiting"].clone()), (json!(false), json!("quiet"), json!(1)));
        assert!(st["since"].is_string() && st["holdAt"].is_string());
        assert!(!runs.restart_pending(), "a quiet wait holds no new work");
        // A second request merges into the first.
        assert_eq!(runs.request_restart(on_idle.clone(), 60_000, 1_000), (1, true));
        // New work starts meanwhile; the restart waits for it too.
        add_run(&runs, "t2");
        end_run(&runs, "t1");
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert_eq!(fired.load(std::sync::atomic::Ordering::SeqCst), 0);
        end_run(&runs, "t2");
        wait_for("the restart", || fired.load(std::sync::atomic::Ordering::SeqCst) == 1).await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(fired.load(std::sync::atomic::Ordering::SeqCst), 1, "merged requests restart once");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_run_starting_in_the_quiet_moment_is_never_cut_off() {
        let d = tempfile::tempdir().unwrap();
        let runs = test_loop(d.path());
        add_run(&runs, "t1");
        let (fired, on_idle) = counter();
        runs.request_restart(on_idle, 60_000, 1_000);
        // A starter holds `decide`: it has checked the hold (none yet) and is about to register its run.
        let (r2, (go_tx, go_rx)) = (runs.clone(), std::sync::mpsc::channel::<()>());
        let (held_tx, held_rx) = std::sync::mpsc::channel::<()>();
        let starter = std::thread::spawn(move || {
            let _g = r2.decide.lock();
            assert!(!r2.restart_pending());
            held_tx.send(()).unwrap();
            go_rx.recv().unwrap();
            add_run(&r2, "t2");
        });
        held_rx.recv().unwrap();
        // The last run ends: the quiet look can't finish while the starter is mid-start.
        end_run(&runs, "t1");
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert_eq!(fired.load(std::sync::atomic::Ordering::SeqCst), 0, "fired while a run was starting");
        go_tx.send(()).unwrap();
        starter.join().unwrap();
        // The run it started is counted: no restart, and new work isn't held.
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert_eq!(fired.load(std::sync::atomic::Ordering::SeqCst), 0, "cut off the run that just started");
        assert!(!runs.restart_pending());
        end_run(&runs, "t2");
        wait_for("the restart", || fired.load(std::sync::atomic::Ordering::SeqCst) == 1).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_runs_end_leaves_the_restart_once_and_only_its_own_entry() {
        let d = tempfile::tempdir().unwrap();
        let runs = test_loop(d.path());
        let run = Arc::new(ActiveRun { slug: "b".into(), id: "t1".into(), no_edit: false, st: Mutex::new(RunSt::default()), done: watch::channel(false).0 });
        runs.state.lock().ending.push("b".into());
        run.st.lock().ending = true;
        assert_eq!(runs.active_work(), 1);
        runs.end_ending(&run);
        assert_eq!(runs.active_work(), 0);
        // Only once, and never another run's entry.
        runs.state.lock().ending.push("b".into());
        runs.end_ending(&run);
        assert_eq!(runs.active_work(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn with_no_quiet_moment_the_backstop_holds_new_work_and_restarts_anyway() {
        let d = tempfile::tempdir().unwrap();
        let runs = test_loop(d.path());
        add_run(&runs, "t1");
        let (fired, on_idle) = counter();
        runs.request_restart(on_idle, 300, 700);
        wait_for("holding", || runs.restart_pending()).await;
        assert_eq!(runs.restart_state()["mode"], json!("holding"));
        assert_eq!(runs.restart_state()["pending"], json!(true));
        // The run never ends: the restart goes anyway once the hold wait is over.
        wait_for("the restart", || fired.load(std::sync::atomic::Ordering::SeqCst) == 1).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn restart_now_wins_over_a_quiet_wait() {
        let d = tempfile::tempdir().unwrap();
        let runs = test_loop(d.path());
        add_run(&runs, "t1");
        let (quiet, on_quiet) = counter();
        let (now, on_now) = counter();
        runs.request_restart(on_quiet, 60_000, 1_000);
        assert_eq!(runs.restart_now(on_now), 1);
        assert_eq!(runs.restart_state()["mode"], json!("holding"));
        wait_for("restart now", || now.load(std::sync::atomic::Ordering::SeqCst) == 1).await;
        // The quiet wait stops: ending the run later doesn't restart a second time.
        end_run(&runs, "t1");
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert_eq!(quiet.load(std::sync::atomic::Ordering::SeqCst), 0);
        // A request after Restart now merges into it.
        let (_, again) = counter();
        assert!(runs.request_restart(again, 60_000, 1_000).1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn no_restart_wanted_reads_as_null() {
        let d = tempfile::tempdir().unwrap();
        let runs = test_loop(d.path());
        assert_eq!(runs.restart_state(), json!({ "pending": false, "waiting": 0, "mode": null, "since": null, "holdAt": null }));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stopping_a_run_and_the_shutdown_never_wait_on_a_wedged_setups_lock() {
        let d = tempfile::tempdir().unwrap();
        let core = Core::new(d.path(), Services::stand_ins());
        let git = Git::new(d.path(), Arc::new(MemBoard::default()));
        let runs = RunLoop::new(RunLoopDeps {
            root: d.path().to_path_buf(),
            tickets: core.tickets.clone(),
            bus: core.bus.clone(),
            families: Families::new(core.tickets.clone(), core.reads.clone()),
            git: git.clone(),
            sessions: Arc::new(StandIn),
            huddles: Arc::new(StandIn),
            browsers: None,
            devices: Arc::new(StandIn),
            satellite: Arc::new(StandIn),
            opts: RunLoopOptions::new("claude"),
        });
        let run = Arc::new(ActiveRun { slug: "b".into(), id: "t1".into(), no_edit: false, st: Mutex::new(RunSt::default()), done: watch::channel(false).0 });
        runs.state.lock().runs.insert(RunLoop::key("b", "t1"), run);
        // Another caller holds the setups lock and doesn't let go (what the old run_setup did).
        let (tx, rx) = std::sync::mpsc::channel();
        let g2 = git.clone();
        std::thread::spawn(move || {
            let _held = g2.hold_setups();
            tx.send(()).unwrap();
            std::thread::sleep(Duration::from_secs(40));
        });
        rx.recv().unwrap();

        let t0 = Instant::now();
        let r2 = runs.clone();
        let stopped = tokio::time::timeout(Duration::from_secs(10), tokio::task::spawn_blocking(move || r2.stop("b", "t1"))).await;
        assert!(stopped.expect("stopping the run hung on the setups lock").unwrap());
        assert!(t0.elapsed() < Duration::from_secs(3), "stop took {:?}", t0.elapsed());

        // The run never ends (its task is gone): the shutdown still returns, after its 6 s wait for runs.
        let t0 = Instant::now();
        tokio::time::timeout(Duration::from_secs(20), runs.shutdown()).await.expect("the shutdown hung on the setups lock");
        assert!(t0.elapsed() < Duration::from_secs(10), "shutdown took {:?}", t0.elapsed());
    }
}
