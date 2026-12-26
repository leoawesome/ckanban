//! Caps, stalls and plan-limit waits (`src/board/board-limits.ts`) and the watcher that sends the automatic
//! "continue" once a usage limit has reset (`LimitWatcher` of `src/usage/limit.ts`).

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{RunError, RunLoop, msg_state, obj, queued_of};
use super::limit::{AUTO_CONTINUE_PER_DAY, CONTINUE_DELAY_MS, clock_time, day_key, parse_reset};
use crate::index::desk;
use crate::index::ticket::Tk;
use crate::provider::CLAUDE;
use crate::provider::run::DEFAULT_STALL_MINUTES;
use crate::runs::js::truthy;

/// A follow-up cut off by a limit comes again no sooner than this: a reset that has passed already would wake it at once,
/// again and again.
const FOLLOW_UP_AGAIN_MS: f64 = 5.0 * 60_000.0;

fn unread_of_user(queued: &[Map<String, Value>]) -> bool {
    queued.iter().any(|m| msg_state(m) == "queued" && desk::of_user(m))
}

/// `claude_ready`: Claude can work now. `moves`: this board's Claude work may use another account, so a wait ends as
/// soon as one of them can work, also before the reset it was given.
fn due(t: &Tk, now: f64, delay_ms: f64, claude_ready: impl FnOnce() -> bool, moves: impl FnOnce() -> bool) -> bool {
    if !desk::waits_for_limit(t) {
        return false;
    }
    let Some(l) = t.get("limit") else { return false };
    if !truthy(l.get("auto")) || truthy(l.get("capped")) {
        return false;
    }
    let picked = truthy(l.get("userSet"));
    let claude = !picked && l.get("provider").and_then(Value::as_str).unwrap_or(CLAUDE) == CLAUDE;
    if claude && truthy(l.get("recheckClaude")) {
        return claude_ready();
    }
    let Some(r) = l.get("resetAt").and_then(Value::as_str).map(super::followup::iso_ms) else { return false };
    if claude && r > now && moves() {
        return claude_ready();
    }
    r + if picked { 0.0 } else { delay_ms } <= now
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
        let unread = unread_of_user(&queued_of(&t));
        // A follow-up's run on a ticket parked in Done. Such a ticket never continues by itself (one the user closed would
        // start again), so its follow-up comes back. With an unread message it goes to Review and continues as any other.
        // A main ticket's run gives its card no column (`end_status`): the one it is in counts.
        let ends_in = base.get("status").and_then(Value::as_str).unwrap_or(&t.status);
        let parked = ends_in == "done" && t.get("followUpRun").and_then(|f| f.get("returnTo")).and_then(Value::as_str) == Some("done");
        let again = if parked && !unread { self.follow_up_again(&t, (reset + CONTINUE_DELAY_MS).max(now + FOLLOW_UP_AGAIN_MS)) } else { None };
        let when = clock_time(reset, now);
        let next = if let Some((_, due, _)) = &again {
            format!("Its follow-up comes again at {}.", clock_time(*due, now))
        } else if parked && !unread {
            format!("It resets at {when}.")
        } else if auto || unread {
            format!("It continues automatically at {when}.")
        } else if capped && !off {
            format!("It resets at {when}; it already continued automatically {AUTO_CONTINUE_PER_DAY} times today, so continue it yourself.")
        } else {
            format!("It resets at {when}.")
        };
        self.note(slug, id, &format!("Usage limit hit: {message}\n{next}"));
        let mut p = base;
        p.extend(obj(json!({ "outcome": "limit", "error": message, "limit": limit })));
        if parked && unread {
            p.insert("status".into(), "review".into());
        }
        let comes_again = again.is_some();
        if let Some((f, _, log)) = again {
            p.extend(obj(json!({ "followUp": f, "followUpLog": log })));
        }
        if !self.end_patch(slug, id, p) {
            return;
        }
        // Messages this run never read wait for the teammate (after the write above, so one sent meanwhile counts too).
        let _ = self.tickets.update_with(slug, id, |meta| {
            let mut p = Map::new();
            let queue: Vec<Map<String, Value>> = meta.get("queued").and_then(Value::as_array).into_iter().flatten().filter_map(|m| m.as_object().cloned()).collect();
            let mine = unread_of_user(&queue);
            if mine && let Some(l) = meta.get("limit").and_then(Value::as_object).and_then(desk::hold_limit) {
                p.insert("limit".into(), l);
            }
            if mine && parked {
                p.insert("status".into(), "review".into());
                if comes_again {
                    p.insert("followUp".into(), Value::Null);
                }
            }
            if let Some(q) = desk::set_state(meta, "queued", desk::HELD) {
                p.insert("queued".into(), q);
            }
            // Its own words, put back because it never started: the follow-up that comes again says them.
            if comes_again && !mine && let Some(Value::Array(q)) = p.get_mut("queued") {
                q.retain(|m| !truthy(m.get("followUp")));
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
        let moves = auto && self.claude_moves(slug);
        // One decision: Continue now and the automatic continue can't both send "continue".
        let _g = self.decide.lock();
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        if auto {
            if !due(&t, self.now(), CONTINUE_DELAY_MS, || claude_ready, || moves) || self.is_running(slug, id) {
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
            let early = moves && t.get("limit").and_then(|l| l.get("resetAt")).and_then(Value::as_str).is_some_and(|r| super::followup::iso_ms(r) > self.now());
            self.note(slug, id, &format!("{}: {sent}", if early { "Claude can work again" } else { "The usage limit has reset" }));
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
        let (mut ready, mut moves) = (None, None);
        self.tickets
            .list(slug)
            .tickets
            .iter()
            .filter(|t| due(t, now, delay_ms, || *ready.get_or_insert_with(|| self.work(CLAUDE).can), || *moves.get_or_insert_with(|| self.claude_moves(slug))) && !self.is_running(slug, &t.id))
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
    use std::sync::{Arc, Mutex};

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

    // ---- a follow-up cut off by the limit on a Done ticket (t_20261212_1cvr: it was lost) ----

    /// A board whose clock the test moves (ms).
    fn clocked() -> (super::super::test_board::Board, Arc<Mutex<f64>>) {
        let mut b = board();
        let clock = Arc::new(Mutex::new(1_797_500_000_000.0));
        let (core, runs) = again(&b, &clock);
        (b.core, b.runs) = (core, runs);
        (b, clock)
    }
    /// The board after a restart: the same files, read afresh.
    fn again(b: &super::super::test_board::Board, clock: &Arc<Mutex<f64>>) -> (Arc<crate::core::Core>, Arc<super::RunLoop>) {
        let profile = std::fs::read(b.runs.root.join("profiles/b/profile.json")).unwrap();
        let c = clock.clone();
        super::super::test_board::open_at(&b.runs.root, serde_json::from_slice(&profile).unwrap(), Arc::new(move || *c.lock().unwrap()))
    }
    fn at(b: &super::super::test_board::Board, id: &str) -> Arc<super::Tk> {
        b.runs.get("b", id).unwrap()
    }
    fn woke(b: &super::super::test_board::Board, id: &str) -> usize {
        super::RunLoop::log_of(&at(b, id)).iter().filter(|e| e["kind"] == "woke").count()
    }
    fn due_at(b: &super::super::test_board::Board, id: &str) -> Option<f64> {
        at(b, id).get("followUp").and_then(|f| f.get("dueAt")).and_then(Value::as_str).map(super::super::followup::iso_ms)
    }
    /// A ticket in `fields` whose follow-up is due now.
    fn waiting(b: &super::super::test_board::Board, fields: Value) -> String {
        let now = b.runs.now();
        let mut f = json!({ "status": "done", "outcome": "done", "runCount": 1, "sessionStarted": true,
            "followUp": { "dueAt": ckanban_core::time::iso(now), "note": "check the reply", "cancelOnReply": true, "setAt": ckanban_core::time::iso(now - 3_600_000.0) } });
        f.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        ticket(b, "Waiter", f)
    }
    /// The watcher wakes it (the stand-in run ends at once), and that run is then cut by a limit resetting at `reset`.
    async fn woken_and_cut(b: &super::super::test_board::Board, id: &str, reset: f64, during: Value) {
        assert_eq!(b.runs.due_follow_ups("b"), [id.to_string()]);
        let from = at(b, id).status.clone();
        b.runs.follow_up_tick();
        // The whole end, not just `is_running`: after that the stand-in run (it fails, no AI to start) still moves its
        // card from Done to Review, which could come after the cut below and undo it.
        for _ in 0..1500 {
            if !b.runs.is_running("b", id) && b.runs.state.lock().ending.is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(!b.runs.is_running("b", id) && b.runs.state.lock().ending.is_empty());
        // The run the limit cuts is still in the column it was woken in.
        b.runs.patch("b", id, super::obj(json!({ "status": from }))).unwrap();
        cut(b, id, reset, during);
    }
    /// What the end of a follow-up's run does at the limit.
    fn cut(b: &super::super::test_board::Board, id: &str, reset: f64, during: Value) {
        let t = at(b, id);
        let back = if t.main { t.status.clone() } else { during["back"].as_str().unwrap_or("done").to_string() };
        let mut p = super::obj(json!({ "followUpRun": { "returnTo": back }, "outcome": null, "followUpStopped": null }));
        if !t.main {
            p.insert("status".into(), "in_progress".into());
        }
        p.extend(during.as_object().unwrap().clone().into_iter().filter(|(k, _)| k != "back"));
        b.runs.patch("b", id, p).unwrap();
        // A main ticket's run gives its card no column (`end_status`).
        let base = if t.main { Map::new() } else { super::obj(json!({ "status": back })) };
        b.runs.limit_hit("b", id, base, "You've hit your limit", Some(reset), CLAUDE);
        b.runs.patch("b", id, super::obj(json!({ "followUpRun": null }))).unwrap();
    }
    fn says(b: &super::super::test_board::Board, id: &str) -> String {
        std::fs::read_to_string(b.runs.root.join("profiles/b/tickets").join(id).join("comments.jsonl")).unwrap()
    }
    const MIN: f64 = 60_000.0;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_follow_up_on_a_done_ticket_cut_by_the_limit_comes_again_once_after_the_reset() {
        for main in [false, true] {
            let (mut b, clock) = clocked();
            let id = waiting(&b, json!({ "main": main }));
            let start = *clock.lock().unwrap();
            let reset = start + 60.0 * MIN;
            woken_and_cut(&b, &id, reset, json!({})).await;
            let t = at(&b, &id);
            assert_eq!((t.status.as_str(), t.s("outcome")), ("done", Some("limit")), "main {main}");
            assert_eq!(due_at(&b, &id), Some(reset + MIN), "main {main}: due a minute after the reset");
            let f = t.get("followUp").unwrap();
            assert_eq!((&f["note"], &f["cancelOnReply"]), (&json!("check the reply"), &json!(true)));
            assert_eq!(super::RunLoop::log_of(&t).last().unwrap()["kind"], "set");
            let when = super::clock_time(reset + MIN, start);
            assert!(says(&b, &id).contains(&format!("Its follow-up comes again at {when}.")), "{}", says(&b, &id));
            assert!(!says(&b, &id).contains("It continues automatically"));
            // The board restarts in between: it is still there, and not before its time.
            (b.core, b.runs) = again(&b, &clock);
            *clock.lock().unwrap() = reset;
            assert!(b.runs.due_follow_ups("b").is_empty());
            assert!(b.runs.due_continues("b", super::CONTINUE_DELAY_MS).is_empty(), "a closed ticket doesn't continue by itself");
            *clock.lock().unwrap() = reset + MIN;
            assert_eq!(b.runs.due_follow_ups("b"), [id.clone()], "main {main}");
            b.runs.follow_up_tick();
            b.runs.follow_up_tick();
            assert_eq!(woke(&b, &id), 2, "main {main}: the first wake and this one");
            assert!(!at(&b, &id).is("followUp"));
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_follow_up_cut_by_the_limit_twice_comes_again_each_time_and_never_at_once() {
        let (b, clock) = clocked();
        let id = waiting(&b, json!({}));
        let start = *clock.lock().unwrap();
        woken_and_cut(&b, &id, start + 60.0 * MIN, json!({})).await;
        *clock.lock().unwrap() = start + 61.0 * MIN;
        // The second time the reset it is given has passed already.
        woken_and_cut(&b, &id, start + 60.0 * MIN, json!({})).await;
        assert_eq!(due_at(&b, &id), Some(start + 66.0 * MIN));
        assert!(b.runs.due_follow_ups("b").is_empty());
        *clock.lock().unwrap() = start + 66.0 * MIN;
        assert_eq!(b.runs.due_follow_ups("b"), [id.clone()]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_tracked_ticket_keeps_its_follow_up_at_the_limit_too() {
        let (b, clock) = clocked();
        let id = waiting(&b, json!({ "tracking": { "on": true, "since": "2026-12-01T00:00:00.000Z" } }));
        let reset = *clock.lock().unwrap() + 60.0 * MIN;
        woken_and_cut(&b, &id, reset, json!({})).await;
        assert_eq!((at(&b, &id).status.as_str(), due_at(&b, &id)), ("done", Some(reset + MIN)));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn what_a_follow_up_waited_for_isnt_waited_for_again_but_told_again() {
        let (b, clock) = clocked();
        let id = waiting(&b, json!({}));
        let set = at(&b, &id).get("followUp").unwrap()["setAt"].clone();
        let mut f = at(&b, &id).get("followUp").unwrap().clone();
        f["wait"] = json!({ "kind": "restart" });
        b.runs.patch("b", &id, super::obj(json!({ "followUp": f }))).unwrap();
        let reset = *clock.lock().unwrap() + 60.0 * MIN;
        woken_and_cut(&b, &id, reset, json!({})).await;
        let f = at(&b, &id).get("followUp").unwrap().clone();
        assert_eq!((&f["event"], &f["setAt"], f.get("wait")), (&json!("The board restarted"), &set, None));
        assert!(b.runs.due_follow_ups("b").is_empty(), "the restart that happened doesn't wake it before the reset");
        assert_eq!(b.runs.waited(&f, None).event.as_deref(), Some("The board restarted"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_message_a_done_tickets_follow_up_never_read_goes_out_after_the_reset() {
        for main in [false, true] {
            let (b, clock) = clocked();
            let id = waiting(&b, json!({ "main": main }));
            let reset = *clock.lock().unwrap() + 60.0 * MIN;
            woken_and_cut(&b, &id, reset, json!({ "queued": [{ "id": "m1", "text": "use blue", "state": "queued" }] })).await;
            let t = at(&b, &id);
            assert_eq!((t.status.as_str(), t.s("outcome"), t.is("followUp")), ("review", Some("limit"), false), "main {main}");
            assert_eq!(super::desk::held(&t.json), 1);
            assert!(says(&b, &id).contains("It continues automatically at"));
            *clock.lock().unwrap() = reset + MIN;
            assert_eq!(b.runs.due_continues("b", super::CONTINUE_DELAY_MS), [id.clone()], "main {main}");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_follow_up_that_never_started_isnt_told_twice() {
        let (b, clock) = clocked();
        let id = waiting(&b, json!({}));
        let reset = *clock.lock().unwrap() + 60.0 * MIN;
        // Held before it reached Claude: its words went back to the queue (`keep_unread`), beside another ticket's.
        let queued = json!([{ "id": "w", "text": "wake", "state": "queued", "followUp": true }, { "id": "p", "text": "from a task", "state": "queued", "fromPlanner": true }]);
        woken_and_cut(&b, &id, reset, json!({ "queued": queued })).await;
        let t = at(&b, &id);
        assert_eq!((t.status.as_str(), due_at(&b, &id)), ("done", Some(reset + MIN)));
        let left: Vec<_> = t.get("queued").unwrap().as_array().unwrap().iter().map(|m| (m["id"].clone(), m["state"].clone())).collect();
        assert_eq!(left, [(json!("p"), json!("held"))]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_ais_own_word_on_the_next_follow_up_stands_at_the_limit() {
        let (b, clock) = clocked();
        let now = *clock.lock().unwrap();
        // It set the next one before the limit came.
        let next = json!({ "dueAt": ckanban_core::time::iso(now + 600.0 * MIN), "note": "tomorrow", "cancelOnReply": true, "setAt": ckanban_core::time::iso(now) });
        let id = waiting(&b, json!({}));
        woken_and_cut(&b, &id, now + 60.0 * MIN, json!({ "followUp": next })).await;
        assert_eq!(at(&b, &id).get("followUp"), Some(&next));
        assert!(!says(&b, &id).contains("continues automatically") && !says(&b, &id).contains("comes again"));
        // It stopped following up.
        let id = waiting(&b, json!({}));
        let mut log = super::RunLoop::log_of(&at(&b, &id));
        log.extend([json!({ "at": "2026-12-01T00:00:00.000Z", "kind": "woke" }), json!({ "at": "2026-12-01T00:00:01.000Z", "kind": "cancelled", "by": "claude" })]);
        b.runs.patch("b", &id, super::obj(json!({ "followUp": null }))).unwrap();
        cut(&b, &id, now + 60.0 * MIN, json!({ "followUpLog": log }));
        assert!(!at(&b, &id).is("followUp"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn at_the_limit_review_goes_on_as_before_and_a_plain_run_in_done_gets_no_follow_up() {
        let (b, clock) = clocked();
        let id = waiting(&b, json!({ "status": "review" }));
        let reset = *clock.lock().unwrap() + 60.0 * MIN;
        woken_and_cut(&b, &id, reset, json!({ "back": "review" })).await;
        assert_eq!((at(&b, &id).status.as_str(), at(&b, &id).is("followUp")), ("review", false));
        assert!(says(&b, &id).contains("It continues automatically at"));
        *clock.lock().unwrap() = reset + MIN;
        assert_eq!(b.runs.due_continues("b", super::CONTINUE_DELAY_MS), [id]);
        // A run no follow-up woke, on a ticket closed meanwhile.
        let closed = ticket(&b, "Closed", json!({ "status": "in_progress" }));
        b.runs.limit_hit("b", &closed, super::obj(json!({ "status": "done" })), "You've hit your limit", Some(reset), CLAUDE);
        assert_eq!((at(&b, &closed).status.as_str(), at(&b, &closed).is("followUp")), ("done", false));
    }
}
