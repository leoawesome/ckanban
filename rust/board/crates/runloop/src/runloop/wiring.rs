//! The run loop plugged into the rest of the Rust board: `api::RunControl` (who runs; `LateRuns` lets the services
//! made before the loop ask it), R2b's `families::PlanRuns` (plan wakes, dispatch, the Planning interview), the run
//! half of the ticket writes' `BoardHooks` (`RunHooks`, used by `tickets::wiring::Wired`), and `api::BoardActions`
//! (comments).

use std::sync::{Arc, OnceLock};

use futures_util::future::BoxFuture;
use serde_json::{Map, Value, json};

use super::board::{RunLoop, now_iso, obj};
use super::types::{Chat, ChatOptions};
use crate::api::{BoardActions, Failure, RunControl};
use crate::families::PlanRuns;
use crate::tickets::hooks::{RunState, SelfMove};

// A proposal, a design choice and a request to skip mockups are never sufficient.
// The teammate requests the move. Check the actual user turn too, not its generated reply.
pub(super) fn explicit_start(text: &str) -> bool {
    let lower = text.trim().to_ascii_lowercase();
    let words: Vec<_> = lower.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect();
    if lower.contains('?') {
        return false;
    }
    let line = words.join(" ");
    let line = line.trim_start_matches("please ").trim_start_matches("yes ").trim_start_matches("skip mockups and ");
    let line = line.trim_end_matches(" please");
    let line = [" right now", " now", " right away", " immediately"]
        .iter().find_map(|suffix| line.strip_suffix(suffix)).unwrap_or(line);
    // Match the whole request. An arbitrary continuation can change either
    // the object ("on a design") or the timing ("after I approve").
    if matches!(line, "build this feature" | "implement this feature" | "implement this design"
        | "build this ticket" | "implement this ticket") {
        return true;
    }
    let commands = [
        "build this", "implement this", "start the work", "start work", "start working",
        "start building", "start implementation", "start the implementation", "start the build",
        "start coding", "build it", "implement it", "go ahead and build", "go ahead and implement",
        "go ahead with the build", "move to ready", "move it to ready",
    ];
    commands.iter().any(|command| {
        let Some(rest) = line.strip_prefix(command) else { return false };
        matches!(rest, "" | " it" | " this" | " this ticket" | " this feature" | " the feature"
            | " the plan" | " the agreed plan" | " on it" | " on this" | " on this ticket"
            | " on this feature" | " on the feature" | " on the plan" | " the approved design" | " as planned")
    })
}

#[test]
fn start_scope_design_only() {
    for text in ["Start work on a design", "Start working on mockups", "Start building a prototype"] {
        assert!(!explicit_start(text), "{text}");
    }
}

#[test]
fn start_scope_deferred() {
    for text in ["Start building after I approve", "Start work once ready", "Build it tomorrow",
        "Start coding when I say so", "Start work at noon", "Start building if approved"] {
        assert!(!explicit_start(text), "{text}");
    }
    for text in ["Start work on this ticket", "Start building the feature now", "Build it right away",
        "Implement this now please", "Start working", "Go ahead and build it", "Start building immediately", "Implement this feature right now"] {
        assert!(explicit_start(text), "{text}");
    }
}

#[test]
fn design_and_generic_approval_are_not_build_permission() {
    for text in ["go ahead with the design", "go ahead", "do it", "skip mockups", "don't start work", "start building?", "start work on the design now", "start building a mockup"] {
        assert!(!explicit_start(text), "{text}");
    }
    for text in ["Start work", "Please start building now.", "go ahead and implement it", "Skip mockups and start building"] {
        assert!(explicit_start(text), "{text}");
    }
}

/// `RunControl` for services made before the run loop: answers "nothing running" until `set` is called.
#[derive(Default)]
pub struct LateRuns {
    runs: OnceLock<Arc<RunLoop>>,
}

impl LateRuns {
    pub fn new() -> Arc<LateRuns> {
        Arc::new(LateRuns::default())
    }
    pub fn set(&self, r: Arc<RunLoop>) {
        let _ = self.runs.set(r);
    }
    pub fn get(&self) -> Option<&Arc<RunLoop>> {
        self.runs.get()
    }
}

impl RunControl for LateRuns {
    fn start_guard(&self) -> Option<parking_lot::ReentrantMutexGuard<'_, ()>> {
        self.get().map(|r| r.decide.lock())
    }
    fn is_running(&self, slug: &str, id: &str) -> bool {
        self.get().is_some_and(|r| r.is_running(slug, id))
    }
    fn running_key(&self, slug: &str, _id: &str) -> Option<String> {
        self.get().map(|r| r.running_key(slug))
    }
    fn holds_slot(&self, slug: &str, id: &str) -> bool {
        self.get().is_some_and(|r| r.holds_slot(slug, id))
    }
    fn start(&self, slug: &str, id: &str) -> BoxFuture<'_, Result<(), Failure>> {
        let r = self.get().cloned();
        let (slug, id) = (slug.to_string(), id.to_string());
        Box::pin(async move {
            let Some(r) = r else { return Err("the board is still starting".into()) };
            match tokio::task::spawn_blocking(move || r.start(&slug, &id, None, None)).await {
                Ok(None) => Ok(()),
                Ok(Some(e)) => Err(e),
                Err(e) => Err(e.to_string()),
            }
        })
    }
    fn stop(&self, slug: &str, id: &str) -> BoxFuture<'_, Result<(), Failure>> {
        let r = self.get().cloned();
        let (slug, id) = (slug.to_string(), id.to_string());
        Box::pin(async move {
            if let Some(r) = r {
                let _ = tokio::task::spawn_blocking(move || r.stop(&slug, &id)).await;
            }
            Ok(())
        })
    }
    fn chat(&self, slug: &str, id: &str, text: &str) -> BoxFuture<'_, Result<(), Failure>> {
        let r = self.get().cloned();
        let (slug, id, text) = (slug.to_string(), id.to_string(), text.to_string());
        Box::pin(async move {
            let Some(r) = r else { return Err("the board is still starting".into()) };
            match tokio::task::spawn_blocking(move || r.chat(&slug, &id, &text, ChatOptions::default())).await {
                Ok(Ok(_)) => Ok(()),
                Ok(Err(e)) => Err(e.message),
                Err(e) => Err(e.to_string()),
            }
        })
    }
    fn active_work(&self) -> Vec<String> {
        self.get().map(|r| r.busy_boards()).unwrap_or_default()
    }
    fn busy_boards(&self) -> Vec<String> {
        self.get().map(|r| r.busy_boards()).unwrap_or_default()
    }
    fn running_tickets(&self) -> Vec<(String, String)> {
        self.get().map(|r| r.running_tickets()).unwrap_or_default()
    }
    fn folder_wait(&self, slug: &str, ticket: &Value) -> bool {
        let Some(r) = self.get() else { return false };
        let Value::Object(m) = ticket else { return false };
        r.folder_wait(slug, &crate::index::ticket::Tk::from_json(m.clone(), false))
    }
    fn folder_share(&self, slug: &str, ticket: &Value) -> Value {
        let Some(r) = self.get() else { return Value::Null };
        let Value::Object(m) = ticket else { return Value::Null };
        r.folder_share(slug, &crate::index::ticket::Tk::from_json(m.clone(), false))
    }
    fn hold_folder(&self, path: &str) -> bool {
        self.get().is_none_or(|r| r.hold_folder(path))
    }
    fn release_folder(&self, path: &str) {
        if let Some(r) = self.get() {
            r.release_folder(path);
        }
    }
    fn folder_cards_changed(&self, path: &str) {
        if let Some(r) = self.get() {
            r.folder_cards_changed(path);
        }
    }
    fn folder_editors(&self, path: &str) -> Vec<(String, String)> {
        self.get().map(|r| r.folder_editors(path)).unwrap_or_default()
    }
}

/// R2b's plans call the loop through this. Each call runs on the caller's thread (a blocking one) unless it says
/// otherwise.
impl PlanRuns for RunLoop {
    fn wake(&self, slug: &str, id: &str, text: String, return_to: Option<String>) {
        let chat = Chat { text, mode: "act".into(), raw: true, return_to, writer: super::writer::By::Board.into(), ..Default::default() };
        if let Some(e) = self.start(slug, id, Some(chat), None) {
            eprintln!("[board] plan wake of {slug}/{id}: {e}");
        }
    }
    fn dispatch(&self, slug: &str) {
        RunLoop::dispatch(self, slug);
    }
    fn auto_fresh(&self, slug: &str, id: &str) {
        if let Some(t) = self.tickets.get(slug, id) {
            RunLoop::auto_fresh(self, slug, t, false);
        }
    }
    fn auto_refine(&self, slug: &str, id: &str) {
        RunLoop::auto_refine(self, slug, id);
    }
    fn fresh_for_work(&self, slug: &str, id: &str, choice: Option<bool>) {
        RunLoop::fresh_for_work(self, slug, id, choice);
    }
    fn fix_design(&self, slug: &str, id: &str) -> bool {
        RunLoop::fix_design(self, slug, id)
    }
    fn notify(&self, title: &str, body: &str, slug: &str, id: &str) {
        // The helper's Mac-only notice (P1b): the banner, or this Mac's browser; a click opens the ticket.
        match self.mac_only.get() {
            Some(f) => f(title, body, slug, id),
            None => eprintln!("[board] notify {slug}/{id}: {title}: {body}"),
        }
    }
}

/// The run half of the ticket writes' hooks (`tickets::wiring::Wired` calls these).
pub struct RunHooks {
    pub runs: Arc<RunLoop>,
}

impl RunHooks {
    pub fn run_state(&self, slug: &str, id: &str) -> RunState {
        let Some(r) = self.runs.run_of(slug, id) else { return RunState::default() };
        let st = r.st.lock();
        let chat = st.chat.as_ref();
        RunState {
            active: !st.stop_requested,
            chat_mode: chat.map(|c| c.mode.clone()),
            chat_user: chat.is_some_and(|c| c.user),
            chat_slash: chat.is_some_and(|c| c.slash.is_some()),
            chat_quiet: chat.is_some_and(|c| c.quiet),
            user_steered: st.user_steered,
            user_asked: st.user_asked,
        }
    }

    /// `requestSelfMove`: the run's own move, stored for when the run ends (`apply_self_move`).
    pub fn request_self_move(&self, slug: &str, id: &str, status: &str) -> SelfMove {
        let _decision = self.runs.decide.lock();
        let Some(r) = self.runs.run_of(slug, id) else { return SelfMove::Refused };
        if !self.run_state(slug, id).active {
            return SelfMove::Refused;
        }
        let Some(ticket) = self.runs.get(slug, id) else { return SelfMove::Refused };
        let mut token = Value::Null;
        if status == "ready" && matches!(ticket.status.as_str(), "planning" | "backlog") {
            let pending = r.st.lock().start_request.clone();
            if !pending.is_null() {
                return if ticket.get("startRequested") == Some(&pending) { SelfMove::Asked } else { SelfMove::NeedsStart };
            }
            let Ok(saved) = self.runs.tickets.save_chat_start(slug, &ticket) else { return SelfMove::SaveFailed };
            token = saved;
        } else if ticket.is("oneSessionAsked") && self.runs.patch_quiet(slug, id, obj(json!({"oneSessionAsked":null}))).is_none() {
            return SelfMove::SaveFailed;
        }
        let mut st = r.st.lock();
        let old = std::mem::replace(&mut st.start_request, token);
        st.self_move = Some(status.to_string());
        drop(st);
        if status != "ready" { self.runs.clear_start(slug, id, &old); }
        SelfMove::Asked
    }

    /// `requestOneSession`: a main ticket's own run asks to do the job itself as one session. Saved on the ticket
    /// (`oneSessionAsked`) for when the run ends (`apply_one_session`), or for recovery when the daemon restarts first:
    /// the run's edit tools were fixed when it started. Refused for a ticket with tasks.
    pub fn request_one_session(&self, slug: &str, id: &str) -> Result<(), String> {
        // Serialize with moves and run completion. Only the latest accepted action survives recovery.
        let _decision = self.runs.decide.lock();
        let Some(r) = self.runs.run_of(slug, id) else { return Err("only this ticket's own run can ask to run as one session".into()) };
        if let Some(why) = self.runs.families.one_session_refused(slug, id) {
            return Err(why);
        }
        let token = r.st.lock().start_request.clone();
        self.runs.tickets.update_with(slug, id, |meta| {
            let mut patch = obj(json!({"oneSessionAsked":true}));
            if !token.is_null() && meta.get("startRequested") == Some(&token) {
                patch.insert("startRequested".into(), Value::Null);
            }
            Ok(patch)
        }).map_err(|(_, e)| e)?;
        let mut st = r.st.lock();
        st.withdraw_start();
        st.self_move = None;
        Ok(())
    }

    /// The user moved a running ticket: its run stops and ends in `target`; waits for its end. None: the ticket is being
    /// deleted.
    pub fn stop_run(&self, slug: &str, id: &str, target: Option<&str>) -> BoxFuture<'static, ()> {
        let r = self.runs.run_of(slug, id);
        let runs = self.runs.clone();
        let target = target.map(str::to_string);
        Box::pin(async move {
            let Some(r) = r else { return };
            {
                let mut st = r.st.lock();
                st.deleting = target.is_none();
                st.target_status = target;
            }
            let (rl, r2) = (runs.clone(), r.clone());
            let _ = tokio::task::spawn_blocking(move || rl.stop_run(&r2)).await;
            r.finished().await;
        })
    }

    /// A key card's or connect card's answer goes to a new run (`board.chat(..., {nextRun: true})`), as a board
    /// message the chat hides (`boardResume`; the text is already marked `hidden`).
    pub fn chat_next_run(&self, slug: &str, id: &str, text: &str) -> Result<(), String> {
        self.runs.chat(slug, id, text, ChatOptions { next_run: true, board_resume: true, ..Default::default() }).map(|_| ()).map_err(|e| e.message)
    }

    /// `closeForm`: the user closes the open questions form without answering.
    pub fn closes_form(&self, slug: &str, id: &str, uuid: &str) -> Result<Map<String, Value>, (u16, String)> {
        let t = self.runs.tickets.get(slug, id).ok_or((404, format!("ticket {id} not found")))?;
        if self.runs.is_running(slug, id) {
            return Err((409, "A teammate is working on this ticket; close the question once it has finished".into()));
        }
        // Closed already, in this conversation (an older board kept no conversation with it).
        if t.get("closedForms").and_then(|c| c.get(uuid)).is_some_and(|c| c.get("sessionId").is_none_or(|s| s.as_str() == t.s("sessionId"))) {
            return Ok(t.json.clone());
        }
        let open = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| self.runs.sessions.summary(s)).and_then(|s| s.get("openFormId").and_then(Value::as_str).map(str::to_string));
        if open.as_deref() != Some(uuid) {
            return Err((409, "This question isn't the one waiting now; reload the page to see the latest question".into()));
        }
        let run = t.get("runEndedAt").cloned().filter(|v| !v.is_null()).unwrap_or_else(|| json!(""));
        let u = uuid.to_string();
        let sid = t.s("sessionId").unwrap_or("").to_string();
        let t = self
            .runs
            .tickets
            .update_with(slug, id, move |meta| {
                let mut c = meta.get("closedForms").and_then(Value::as_object).cloned().unwrap_or_default();
                c.insert(u, json!({ "at": now_iso(), "by": "user", "run": run, "sessionId": sid }));
                Ok(obj(json!({ "closedForms": c })))
            })?;
        // A closed form may be all that kept a main ticket's plan stuck.
        if t.main {
            self.runs.families.advance_plans(slug);
        }
        Ok(self.runs.tickets.get(slug, id).map(|n| n.json.clone()).unwrap_or_else(|| t.json.clone()))
    }

    /// `reopenForm` ("Answer after all"): the user takes their own Skip of the newest form back, so it waits for their
    /// answers again and the next message says nothing of a Skip. Only that one mark goes, and only while nothing has
    /// moved on since: no run, no message waiting, no Start work. A main ticket's plan that went on goes on.
    pub fn reopens_form(&self, slug: &str, id: &str, uuid: &str) -> Result<Map<String, Value>, (u16, String)> {
        let late = || (409, "Something has happened since you skipped this question, so it can't come back; write your answer in the message box instead".to_string());
        // Runs start under this lock: none begins between the check and the write.
        let _decision = self.runs.decide.lock();
        let t = self.runs.tickets.get(slug, id).ok_or((404, format!("ticket {id} not found")))?;
        if self.runs.is_running(slug, id) {
            return Err(late());
        }
        let newest = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| self.runs.sessions.summary(s)).and_then(|s| s.get("openFormId").and_then(Value::as_str).map(str::to_string));
        if newest.as_deref() != Some(uuid) {
            return Err(late());
        }
        let t = self.runs.tickets.update_with(slug, id, |meta| {
            let s = |v: Option<&Value>| v.and_then(Value::as_str).unwrap_or("").to_string();
            let mut c = meta.get("closedForms").and_then(Value::as_object).cloned().unwrap_or_default();
            let mark = c.shift_remove(uuid).ok_or_else(late)?;
            let same = s(mark.get("by")) == "user" && s(mark.get("run")) == s(meta.get("runEndedAt")) && s(mark.get("sessionId")) == s(meta.get("sessionId"));
            let moved = matches!(s(meta.get("status")).as_str(), "ready" | "in_progress") || meta.get("queued").and_then(Value::as_array).is_some_and(|q| !q.is_empty());
            if !same || moved {
                return Err(late());
            }
            Ok(obj(json!({ "closedForms": if c.is_empty() { Value::Null } else { Value::Object(c) } })))
        })?;
        Ok(t.json.clone())
    }
}

/// What the board's own parts ask of the run loop (the notifier's comments).
pub struct RunActions {
    pub runs: Arc<RunLoop>,
}

impl BoardActions for RunActions {
    fn add_comment(&self, slug: &str, id: &str, author: &str, text: &str) -> Result<(), Failure> {
        self.runs.tickets.store_comment(slug, id, author, text, None).map(|_| ()).map_err(|(_, e)| e)
    }
}

fn compress_ticket(t: &crate::index::ticket::Tk) -> crate::runs::run_log_compress::CompressTicket {
    crate::runs::run_log_compress::CompressTicket {
        id: t.id.clone(),
        status: t.status.clone(),
        done_at: t.s("doneAt").filter(|s| !s.is_empty()).map(str::to_string),
        updated_at: t.updated_at.clone(),
        run_count: t.get("runCount").and_then(Value::as_f64),
    }
}

/// The run log compressor's view of the board (R3's `CompressBoard`): the index's listings, the runs going now.
impl crate::runs::run_log_compress::CompressBoard for RunLoop {
    fn profiles(&self) -> Vec<String> {
        self.boards()
    }
    fn tickets(&self, slug: &str) -> Vec<crate::runs::run_log_compress::CompressTicket> {
        self.tickets.list(slug).tickets.iter().map(|t| compress_ticket(t)).collect()
    }
    fn ticket(&self, slug: &str, id: &str) -> Option<crate::runs::run_log_compress::CompressTicket> {
        self.tickets.get(slug, id).map(|t| compress_ticket(&t))
    }
    fn is_running(&self, slug: &str, id: &str) -> bool {
        RunLoop::is_running(self, slug, id)
    }
    fn activity_compressed(&self, _slug: &str, _id: &str) {}
}
