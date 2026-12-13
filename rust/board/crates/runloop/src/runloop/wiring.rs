//! The run loop plugged into the rest of the Rust board: `api::RunControl` (who runs; `LateRuns` lets the services
//! made before the loop ask it), R2b's `families::PlanRuns` (plan wakes, dispatch, the Planning interview), the run
//! half of the ticket writes' `BoardHooks` (`RunHooks`, used by `tickets::wiring::Wired`), and `api::BoardActions`
//! (what the Bun satellite asks of the board: Telegram messages and marks, comments).

use std::sync::{Arc, OnceLock};

use futures_util::future::BoxFuture;
use serde_json::{Map, Value, json};

use super::board::{RunLoop, now_iso, obj, queued_of};
use super::rules::TELEGRAM_KEEP;
use super::types::{Chat, ChatOptions};
use crate::api::{BoardActions, Failure, RunControl};
use crate::families::PlanRuns;
use crate::tickets::hooks::{RunState, SelfMove};

/// Which own move a run may ask for. A message the user typed (or steered the run with) allows done, backlog or
/// ready, moved once the reply ends. Without one, only a plain work run (no chat reply: a Ready run, a scheduled
/// run) may move its card to done, and only if it ends with status done. Tool tickets already go to done on their
/// own after merging and reporting to their main ticket (with checks this move would skip), and main tickets follow
/// their plan, so both keep needing the user's message. Ready and backlog without the user can restart work and loop.
pub fn self_move_kind(s: &RunState, status: &str, tool: bool, main: bool) -> SelfMove {
    if !s.active {
        return SelfMove::Refused;
    }
    if (s.chat_user && !s.chat_slash) || s.user_steered {
        return SelfMove::Asked;
    }
    if status == "done" && s.chat_mode.is_none() && !tool && !main {
        return SelfMove::OnDone;
    }
    SelfMove::Refused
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
        let chat = Chat { text, mode: "act".into(), raw: true, return_to, ..Default::default() };
        if let Some(e) = self.start(slug, id, Some(chat), None) {
            eprintln!("[board] plan wake of {slug}/{id}: {e}");
        }
    }
    fn dispatch(&self, slug: &str) {
        RunLoop::dispatch(self, slug);
    }
    fn auto_fresh(&self, slug: &str, id: &str) {
        if let Some(t) = self.tickets.get(slug, id) {
            RunLoop::auto_fresh(self, slug, t);
        }
    }
    fn auto_refine(&self, slug: &str, id: &str) {
        RunLoop::auto_refine(self, slug, id);
    }
    fn fresh_for_work(&self, slug: &str, id: &str, choice: Option<bool>) {
        RunLoop::fresh_for_work(self, slug, id, choice);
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
        }
    }

    /// `requestSelfMove`: the run's own move, stored for when the run ends (`apply_self_move`).
    pub fn request_self_move(&self, slug: &str, id: &str, status: &str) -> SelfMove {
        let Some(r) = self.runs.run_of(slug, id) else { return SelfMove::Refused };
        let s = self.run_state(slug, id);
        // main as the run started (`no_edit`): a plain ticket's run that made a task (and so made its ticket a main
        // ticket) may still close its own card, as a scheduled run does.
        let tool = self.runs.tickets.get(slug, id).is_some_and(|t| t.tool);
        let main = r.no_edit;
        let kind = self_move_kind(&s, status, tool, main);
        if kind != SelfMove::Refused {
            let mut st = r.st.lock();
            st.self_move = Some(status.to_string());
            st.self_move_on_done = kind == SelfMove::OnDone;
        }
        kind
    }

    /// `requestOneSession`: a main ticket's own run asks to do the job itself as one session. Saved on the ticket
    /// (`oneSessionAsked`) for when the run ends (`apply_one_session`), or for recovery when the daemon restarts first:
    /// the run's edit tools were fixed when it started. Refused for a ticket with tasks.
    pub fn request_one_session(&self, slug: &str, id: &str) -> Result<(), String> {
        let Some(r) = self.runs.run_of(slug, id) else { return Err("only this ticket's own run can ask to run as one session".into()) };
        // Planning starts no work: there the proposal card carries it and the user's start switches the ticket.
        if r.st.lock().chat.as_ref().is_some_and(|c| c.refine()) {
            return Err("in Planning, propose it with propose_ticket and oneSession: true; the user's start of the work switches it".into());
        }
        if let Some(why) = self.runs.families.one_session_refused(slug, id) {
            return Err(why);
        }
        drop(r);
        match self.runs.patch_quiet(slug, id, serde_json::Map::from_iter([("oneSessionAsked".to_string(), serde_json::Value::Bool(true))])) {
            Some(_) => Ok(()),
            None => Err("couldn't save the request on the ticket".into()),
        }
    }

    /// The user moved a running ticket: its run stops and ends in `target`; waits for its end.
    pub fn stop_run(&self, slug: &str, id: &str, target: Option<&str>) -> BoxFuture<'static, ()> {
        let r = self.runs.run_of(slug, id);
        let runs = self.runs.clone();
        let target = target.map(str::to_string);
        Box::pin(async move {
            let Some(r) = r else { return };
            r.st.lock().target_status = target;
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
            return Err((409, "Claude is working on this ticket; close the question once it has finished".into()));
        }
        if t.get("closedForms").and_then(|c| c.get(uuid)).is_some_and(|v| crate::runs::js::truthy(Some(v))) {
            return Ok(t.json.clone());
        }
        let open = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| self.runs.sessions.summary(s)).and_then(|s| s.get("openFormId").and_then(Value::as_str).map(str::to_string));
        if open.as_deref() != Some(uuid) {
            return Err((409, "This question isn't the one waiting now; reload the page to see the latest question".into()));
        }
        let run = t.get("runEndedAt").cloned().filter(|v| !v.is_null()).unwrap_or_else(|| json!(""));
        let u = uuid.to_string();
        let t = self
            .runs
            .tickets
            .update_with(slug, id, move |meta| {
                let mut c = meta.get("closedForms").and_then(Value::as_object).cloned().unwrap_or_default();
                c.insert(u, json!({ "at": now_iso(), "by": "user", "run": run }));
                Ok(obj(json!({ "closedForms": c })))
            })?;
        // A closed form may be all that kept a main ticket's plan stuck.
        if t.main {
            self.runs.families.advance_plans(slug);
        }
        Ok(self.runs.tickets.get(slug, id).map(|n| n.json.clone()).unwrap_or_else(|| t.json.clone()))
    }
}

/// What the Bun satellite asks of the board (`TelegramBoard` and the notifier's comments).
pub struct RunActions {
    pub runs: Arc<RunLoop>,
}

impl BoardActions for RunActions {
    fn chat_from_telegram(&self, slug: &str, id: &str, text: &str, from: Value) -> BoxFuture<'_, Result<bool, Failure>> {
        let runs = self.runs.clone();
        let (slug, id, text) = (slug.to_string(), id.to_string(), text.to_string());
        Box::pin(async move {
            tokio::task::spawn_blocking(move || runs.chat_from_telegram(&slug, &id, &text, &from)).await.map_err(|e| e.to_string())?
        })
    }
    fn patch_telegram(&self, slug: &str, id: &str, patch: Value) -> Result<(), Failure> {
        if self.runs.tickets.get(slug, id).is_none() {
            return Ok(());
        }
        let mut p = Map::new();
        for k in ["telegramIn", "telegramOut", "telegramReport"] {
            if let Some(v) = patch.get(k) {
                p.insert(k.into(), v.clone());
            }
        }
        self.runs.patch(slug, id, p).map(|_| ()).map_err(|e| e.message)
    }
    fn drop_telegram_queued(&self) -> Result<usize, Failure> {
        Ok(self.runs.drop_telegram_queued())
    }
    fn add_comment(&self, slug: &str, id: &str, author: &str, text: &str) -> Result<(), Failure> {
        self.runs.tickets.store_comment(slug, id, author, text, None).map(|_| ()).map_err(|(_, e)| e)
    }
}

impl RunLoop {
    /// `chatFromTelegram`: the user's reply from Telegram, as if typed in the ticket's chat; false when that update
    /// was already sent.
    pub fn chat_from_telegram(&self, slug: &str, id: &str, text: &str, from: &Value) -> Result<bool, Failure> {
        let t = self.get(slug, id).ok_or_else(|| format!("ticket {id} not found"))?;
        let update = from.get("updateId").cloned().unwrap_or(Value::Null);
        let seen_in = t.get("telegramIn").and_then(Value::as_array).is_some_and(|a| a.iter().any(|m| m.get("updateId") == Some(&update)));
        let seen_q = queued_of(&t).iter().any(|m| m.get("telegram").and_then(|g| g.get("updateId")) == Some(&update));
        if seen_in || seen_q {
            return Ok(false);
        }
        let started_by_user = !self.is_running(slug, id);
        let tg = from.get("tg").cloned().unwrap_or(Value::Null);
        let opts = ChatOptions { telegram: Some(json!({ "updateId": update, "tg": tg })), ..Default::default() };
        let after = self.chat(slug, id, text, opts).map_err(|e| e.message)?;
        let at = now_iso();
        let now = self.get(slug, id).unwrap_or(after.clone());
        let mut list = now.get("telegramIn").and_then(Value::as_array).cloned().unwrap_or_default();
        let chat_id = from.get("chatId").cloned().unwrap_or(Value::Null);
        list.push(json!({ "updateId": update, "tg": tg, "chatId": chat_id, "at": at, "text": crate::runs::js::head16(text, 2000), "key": from.get("key").cloned().unwrap_or(Value::Null) }));
        let keep = list.len().saturating_sub(TELEGRAM_KEEP);
        self.patch(slug, id, obj(json!({ "telegramIn": list[keep..].to_vec(), "telegramReport": { "tg": tg, "chatId": chat_id, "at": at } }))).map_err(|e| e.message)?;
        if started_by_user {
            self.tickets.mark_started_by(slug, id, None);
        }
        if !text.starts_with('/') {
            self.user_replied(slug, id);
        }
        if after.tool && !(after.kind.as_deref() == Some("with_you")) {
            self.families.note_user_message(slug, id, text);
        }
        Ok(true)
    }

    /// `dropTelegramQueued`: messages from Telegram that wait in a queue and no run has been handed yet are dropped.
    pub fn drop_telegram_queued(&self) -> usize {
        let mut dropped = 0;
        for slug in self.boards() {
            let list = self.tickets.list(&slug);
            for t in list.tickets.iter() {
                let run = self.run_of(&slug, &t.id);
                let held: Vec<String> = run.as_ref().map(|r| {
                    let st = r.st.lock();
                    let mut v: Vec<String> = st.in_flight.iter().map(|(m, _)| m.clone()).collect();
                    v.extend(st.prompt_msg_id.clone());
                    v
                }).unwrap_or_default();
                let drop: Vec<String> = queued_of(t)
                    .iter()
                    .filter(|m| crate::runs::js::truthy(m.get("telegram")) && !held.iter().any(|h| m.get("id").and_then(Value::as_str) == Some(h)))
                    .map(|m| m.get("id").and_then(Value::as_str).unwrap_or("").to_string())
                    .collect();
                if drop.is_empty() {
                    continue;
                }
                dropped += drop.len();
                self.drop_queued(&slug, &t.id, &drop);
            }
        }
        dropped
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

#[cfg(test)]
mod self_move_tests {
    use super::*;

    fn work_run() -> RunState {
        RunState { active: true, ..Default::default() }
    }

    #[test]
    fn an_unattended_work_run_may_move_its_own_card_to_done_when_it_ends_done() {
        assert_eq!(self_move_kind(&work_run(), "done", false, false), SelfMove::OnDone);
    }

    #[test]
    fn ready_or_backlog_still_need_the_users_message() {
        assert_eq!(self_move_kind(&work_run(), "ready", false, false), SelfMove::Refused);
        assert_eq!(self_move_kind(&work_run(), "backlog", false, false), SelfMove::Refused);
        let asked = RunState { chat_mode: Some("act".into()), chat_user: true, ..work_run() };
        assert_eq!(self_move_kind(&asked, "ready", false, false), SelfMove::Asked);
        let steered = RunState { user_steered: true, ..work_run() };
        assert_eq!(self_move_kind(&steered, "backlog", false, false), SelfMove::Asked);
    }

    #[test]
    fn chat_replies_without_the_users_message_keep_their_limits() {
        for mode in ["refine", "act"] {
            let chat = RunState { chat_mode: Some(mode.into()), ..work_run() };
            assert_eq!(self_move_kind(&chat, "done", false, false), SelfMove::Refused, "{mode}");
        }
        let slash = RunState { chat_mode: Some("act".into()), chat_user: true, chat_slash: true, ..work_run() };
        assert_eq!(self_move_kind(&slash, "done", false, false), SelfMove::Refused);
    }

    #[test]
    fn tool_and_main_tickets_keep_needing_the_users_message() {
        assert_eq!(self_move_kind(&work_run(), "done", true, false), SelfMove::Refused);
        assert_eq!(self_move_kind(&work_run(), "done", false, true), SelfMove::Refused);
    }

    #[test]
    fn a_stopping_run_moves_nothing() {
        assert_eq!(self_move_kind(&RunState::default(), "done", false, false), SelfMove::Refused);
    }
}
