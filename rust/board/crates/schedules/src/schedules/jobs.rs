//! One-time jobs (`src/schedules/jobs.ts`): at a set time the board creates and starts a ticket, or runs a command
//! with no Claude, or reminds the user in a chat (`reminders`). A job seen more than LATE_AFTER_MS past its time is late: a ticket job still starts (its run decides
//! whether the work still makes sense); a command job is skipped unless its action says `ifLate: "run"`. Each fire is
//! marked running before it starts, so a second tick or a restart never fires it again.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};

use super::files::Obj;
use super::reminders;
use super::text::describe_at;
use super::{Fail, Schedules, fail, now_iso, obj, st};
pub use crate::tickets::hooks::CancelJobs;
use crate::runloop::followup::{format_at, iso_ms, parse_at};
use crate::runs::js;

/// Due longer ago than this when the board sees it: late.
pub const LATE_AFTER_MS: f64 = 10.0 * 60_000.0;
pub const DEFAULT_TIMEOUT_SEC: u64 = 600;
const MAX_TIMEOUT_SEC: f64 = 24.0 * 3600.0;
/// Jobs that are over but still listed by default.
const RECENT_DONE: usize = 20;
/// A ticket job may not be scheduled from a ticket this deep in a job chain.
pub const MAX_CHAIN: usize = 10;
/// Output lines quoted in the comment a failed command leaves on its source ticket.
const FAIL_LINES: usize = 8;
const WHOLE_ACTION: &str = "send the whole action (kind and all its fields), not only the part you change";

fn is_open(j: &Obj) -> bool {
    st(j, "state") == "scheduled"
}

fn chain_end(who: &str, depth: usize) -> Fail {
    fail(
        409,
        format!(
            "{who} is the end of a chain of {depth} tickets, each created by a job the one before scheduled; refusing to add another so a runaway loop stops here. For work that repeats, use create_schedule instead."
        ),
    )
}

impl Schedules {
    fn save_job(&self, slug: &str, j: &Obj) -> Obj {
        let mut next = j.clone();
        next.insert("updatedAt".into(), now_iso().into());
        if let Err(e) = self.files.save_job(slug, &next) {
            eprintln!("[jobs] can't save {slug}/{}: {e}", st(j, "id"));
        }
        self.emit(json!({ "type": "job.updated", "profile": slug, "id": st(j, "id"), "job": next }));
        next
    }

    /// `save_job` for a job that fires or ends. None: its file is gone with its board, so nothing is written or told.
    pub(super) fn save_kept(&self, slug: &str, j: &Obj) -> Option<Obj> {
        let mut next = j.clone();
        next.insert("updatedAt".into(), now_iso().into());
        match self.files.save_kept_job(slug, &next) {
            Ok(true) => {}
            Ok(false) => return None,
            Err(e) => eprintln!("[jobs] can't save {slug}/{}: {e}", st(j, "id")),
        }
        self.emit(json!({ "type": "job.updated", "profile": slug, "id": st(j, "id"), "job": next }));
        Some(next)
    }

    /// The board's commands running now, as `RunLoop::active_list` lists work.
    pub fn running_jobs(&self, slug: &str) -> Vec<Value> {
        let mut ids: Vec<String> = self.inflight.lock().iter().filter(|(_, b)| *b == slug).map(|(id, _)| id.clone()).collect();
        ids.sort();
        ids.into_iter()
            .map(|id| {
                let title = self.files.get_job(slug, &id).map(|j| st(&j, "name").to_string());
                json!({ "kind": "job", "title": title, "board": slug, "id": id, "carriesOn": false })
            })
            .collect()
    }

    /// The board is being deleted: its commands stop, each with all it started (SIGTERM, 5 s later SIGKILL). Doesn't
    /// wait for their end.
    pub fn stop_board(&self, slug: &str) {
        let ids: Vec<String> = self.inflight.lock().iter().filter(|(_, b)| *b == slug).map(|(id, _)| id.clone()).collect();
        for id in ids {
            // One just starting has no stopper yet: the caller asks again.
            let Some(stop) = self.stops.lock().get(&id).cloned() else { continue };
            if self.board_stops.lock().insert(id) {
                stop.stop();
            }
        }
    }

    pub fn get_job(&self, slug: &str, id: &str) -> Result<Obj, Fail> {
        self.files.get_job(slug, id).ok_or_else(|| fail(404, format!("job {id} not found")))
    }

    /// `view`: the job with its due time in words. A job a ticket scheduled also says that ticket's title (its saved
    /// one once the ticket is gone) and `sourceGone: true` when the ticket was deleted since.
    pub fn job_view(&self, slug: &str, j: &Obj) -> Value {
        self.view_with(j, |id| self.title_of(slug, id))
    }

    /// The views of many jobs, looking their tickets up in one listing of the board (no file read per job).
    pub fn jobs_view(&self, slug: &str, jobs: &[Obj]) -> Value {
        let list = self.d.tickets.list(slug);
        Value::Array(jobs.iter().map(|j| self.view_with(j, |id| list.get(id).map(|t| t.title.clone()))).collect())
    }

    fn view_with(&self, j: &Obj, title: impl Fn(&str) -> Option<String>) -> Value {
        let mut v = j.clone();
        v.insert("when".into(), describe_at(st(j, "at"), self.now()).into());
        if let Some(w) = self.alert_when(j) {
            v.insert("alertWhen".into(), w.into());
        }
        if let Some(src) = j.get("sourceTicketId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            match title(src) {
                Some(t) => {
                    v.insert("sourceTicketTitle".into(), t.into());
                }
                None => {
                    v.insert("sourceGone".into(), true.into());
                }
            }
        }
        Value::Object(v)
    }

    /// The tickets a delete of `ids` removes: each, and a main ticket's tool tickets (`Tickets::delete`).
    pub fn doomed_ids(&self, slug: &str, ids: &[String]) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for id in ids {
            let tools = self.d.tickets.get(slug, id).filter(|t| t.main).map(|_| self.d.tickets.tool_tickets(slug, id)).unwrap_or_default();
            for x in std::iter::once(id.clone()).chain(tools.into_iter().map(|t| t.id.clone())) {
                if !out.contains(&x) {
                    out.push(x);
                }
            }
        }
        out
    }

    /// The jobs still waiting to run (not run yet) that these tickets scheduled, oldest due first. Reads only this
    /// board's open jobs.
    pub fn waiting_jobs_of(&self, slug: &str, ids: &[String]) -> Vec<Obj> {
        self.files.open_jobs(slug).into_iter().filter(|j| is_open(j) && j.get("sourceTicketId").and_then(Value::as_str).is_some_and(|s| ids.iter().any(|i| i == s))).collect()
    }

    /// Which waiting jobs a delete of `ids` cancels: none unless asked; `All` is every waiting job they scheduled. A
    /// list may come from a card over several tickets, deleted one request each: only its waiting jobs of these
    /// tickets are cancelled, and the others are left alone (another ticket's job, or one that already ran). Only an
    /// id that is no job on this board refuses the delete (Err, nothing deleted). A delete never cancels another
    /// ticket's job.
    pub fn jobs_to_cancel(&self, slug: &str, ids: &[String], pick: &CancelJobs) -> Result<Vec<String>, Fail> {
        let waiting = || self.waiting_jobs_of(slug, ids).into_iter().map(|j| st(&j, "id").to_string()).collect::<Vec<_>>();
        match pick {
            CancelJobs::None => Ok(Vec::new()),
            CancelJobs::All => Ok(waiting()),
            CancelJobs::These(want) => {
                if let Some(bad) = want.iter().find(|x| self.files.get_job(slug, x).is_none()) {
                    return Err(fail(400, format!("there is no job {bad} on board {slug}: cancelJobs lists job ids from GET .../jobs?scheduledBy=. Nothing was deleted.")));
                }
                let w = waiting();
                let mut out: Vec<String> = Vec::new();
                for x in want {
                    if w.contains(x) && !out.contains(x) {
                        out.push(x.clone());
                    }
                }
                Ok(out)
            }
        }
    }

    /// Cancels jobs the user (or a main ticket's run, `by`) chose to cancel when deleting the tickets that scheduled
    /// them; `titles` are those tickets' titles, taken before the delete. A job that ran meanwhile is left alone.
    pub fn cancel_for_delete(&self, slug: &str, job_ids: &[String], titles: &std::collections::HashMap<String, String>, by: Option<&str>) -> Vec<Obj> {
        let _g = self.job_lock.lock();
        let mut out = Vec::new();
        for id in job_ids {
            let Some(j) = self.files.get_job(slug, id).filter(is_open) else { continue };
            let src = st(&j, "sourceTicketId").to_string();
            let title = titles.get(&src).cloned().or_else(|| j.get("sourceTicketTitle").and_then(Value::as_str).map(str::to_string)).unwrap_or(src);
            let who = if by.is_some() { "its main ticket" } else { "you" };
            let mut c = self.credit(j, by, "cancelled");
            c.insert("state".into(), "cancelled".into());
            c.insert("result".into(), json!({ "message": format!("cancelled because {who} chose to when deleting \"{title}\"") }));
            out.push(self.save_job(slug, &c));
        }
        out
    }

    /// `list`: everything still to come, plus the most recent finished ones (or every one finished in
    /// `finished_days`); only the ticket's own with `ticket_id`.
    pub fn list_jobs(&self, slug: &str, ticket_id: Option<&str>, finished_days: Option<f64>) -> Vec<Obj> {
        let mine = |j: &Obj| ticket_id.is_none_or(|t| t.is_empty() || j.get("sourceTicketId").and_then(Value::as_str) == Some(t));
        let mut out: Vec<Obj> = self.files.open_jobs(slug).into_iter().filter(|j| mine(j)).collect();
        let key = |j: &Obj| j.get("firedAt").and_then(Value::as_str).unwrap_or(st(j, "updatedAt")).to_string();
        let mut over: Vec<Obj> = self.files.list_jobs(slug).into_iter().filter(|j| mine(j) && !is_open(j) && st(j, "state") != "running").collect();
        over.sort_by_key(|j| std::cmp::Reverse(key(j)));
        match finished_days {
            None => out.extend(over.into_iter().take(RECENT_DONE)),
            Some(days) => {
                let since = self.now() - days * 86_400_000.0;
                out.extend(over.into_iter().filter(|j| iso_ms(st(j, "updatedAt")) >= since));
            }
        }
        out
    }

    /// `action`: the action from the caller, checked.
    fn job_action(&self, v: Option<&Value>, base: Option<&Value>) -> Result<Value, Fail> {
        if v.is_none()
            && let Some(b) = base
        {
            return Ok(b.clone());
        }
        let Some(a) = v.and_then(Value::as_object) else {
            return Err(fail(400, "action is required: {kind: \"ticket\", title, body}, {kind: \"command\", command} or {kind: \"reminder\", text}"));
        };
        let text = |k: &str| a.get(k).and_then(Value::as_str);
        match text("kind") {
            Some("ticket") => {
                let title = text("title").map(js::trim).unwrap_or("").to_string();
                let body = text("body").unwrap_or("").to_string();
                if title.is_empty() {
                    return Err(fail(400, "a ticket job needs a title"));
                }
                if js::trim(&body).is_empty() {
                    return Err(fail(400, "a ticket job needs a body: the prompt the new ticket's run gets"));
                }
                let mode = if text("mode") == Some("interview") { "interview" } else { "auto" };
                Ok(json!({ "kind": "ticket", "title": title, "body": body, "mode": mode }))
            }
            Some("command") => {
                let command = text("command").map(js::trim).unwrap_or("").to_string();
                if command.is_empty() {
                    return Err(fail(400, "a command job needs a command"));
                }
                let if_late = a.get("ifLate");
                if if_late.is_some_and(|v| !v.is_null() && v.as_str() != Some("skip") && v.as_str() != Some("run")) {
                    return Err(fail(400, "ifLate must be \"skip\" (default) or \"run\""));
                }
                let mut out = obj(json!({ "kind": "command", "command": command }));
                match a.get("timeoutSec") {
                    None | Some(Value::Null) => {}
                    Some(t) => {
                        let t = js::number(Some(t));
                        if !t.is_finite() || !(1.0..=MAX_TIMEOUT_SEC).contains(&t) {
                            return Err(fail(400, format!("timeoutSec must be between 1 and {}", MAX_TIMEOUT_SEC as u64)));
                        }
                        out.insert("timeoutSec".into(), ckanban_core::jsnum::num((t + 0.5).floor()));
                    }
                }
                if if_late.and_then(Value::as_str) == Some("run") {
                    out.insert("ifLate".into(), "run".into());
                }
                Ok(Value::Object(out))
            }
            Some("reminder") => reminders::action(text("text")),
            _ => Err(fail(400, "action.kind must be \"ticket\", \"command\" or \"reminder\"")),
        }
    }

    fn future_at(&self, v: Option<&Value>) -> Result<String, Fail> {
        let d = parse_at(v.unwrap_or(&Value::Null)).map_err(|e| fail(400, e))?;
        let iso = ckanban_core::time::iso(d);
        if d <= self.now() {
            return Err(fail(400, format!("{} is in the past: pick a time from now on", describe_at(&iso, self.now()))));
        }
        Ok(iso)
    }

    /// `chain`: the jobs that led to this ticket, newest first: `(job, its source ticket, that ticket's title)`.
    pub fn job_chain(&self, slug: &str, ticket_id: Option<&str>) -> Vec<(Obj, Option<String>, Option<String>)> {
        let mut out = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut t = ticket_id.and_then(|id| self.d.tickets.get(slug, id));
        while let Some(job_id) = t.as_ref().and_then(|t| t.s("jobId")).filter(|j| !j.is_empty()).map(str::to_string) {
            if !seen.insert(job_id.clone()) {
                break;
            }
            let Some(job) = self.files.get_job(slug, &job_id) else { break };
            let src_id = job.get("sourceTicketId").and_then(Value::as_str).map(str::to_string);
            let src = src_id.as_deref().filter(|s| !s.is_empty()).and_then(|s| self.d.tickets.get(slug, s));
            out.push((job, src_id, src.as_ref().map(|s| s.title.clone())));
            t = src;
        }
        out
    }

    /// How many jobs led to this ticket: the walk back through `jobId` and `sourceTicketId`, stopping at the first job
    /// that saved its own `chainDepth` (so the count holds when a ticket further back was deleted).
    pub fn chain_depth(&self, slug: &str, ticket_id: &str) -> usize {
        let mut n = 0;
        let mut seen = std::collections::HashSet::new();
        let mut t = self.d.tickets.get(slug, ticket_id);
        while let Some(job_id) = t.as_ref().and_then(|t| t.s("jobId")).filter(|j| !j.is_empty()).map(str::to_string) {
            if !seen.insert(job_id.clone()) {
                break;
            }
            let Some(job) = self.files.get_job(slug, &job_id) else { break };
            if let Some(d) = job.get("chainDepth").and_then(Value::as_u64) {
                return n + d as usize;
            }
            n += 1;
            t = job.get("sourceTicketId").and_then(Value::as_str).filter(|s| !s.is_empty()).and_then(|s| self.d.tickets.get(slug, s));
        }
        n
    }

    /// `known`: the source's depth as a job saved it (its `chainDepth` - 1), for a source that may be gone.
    fn check_chain(&self, slug: &str, action: &Value, source: Option<&str>, known: usize) -> Result<(), Fail> {
        let Some(source) = source.filter(|s| !s.is_empty()) else { return Ok(()) };
        if action.get("kind").and_then(Value::as_str) != Some("ticket") {
            return Ok(());
        }
        let depth = self.chain_depth(slug, source).max(known);
        if depth >= MAX_CHAIN {
            return Err(chain_end(&format!("ticket {source}"), depth));
        }
        Ok(())
    }

    /// `live`: the caller, whose chat a reminder comes back to.
    pub fn create_job(&self, slug: &str, input: &Obj, source: Option<&str>, elsewhere: Option<usize>, live: Option<&crate::runloop::live_pass::Live>) -> Result<Obj, Fail> {
        if self.files.board(slug).is_none() {
            return Err(fail(404, format!("board {slug} not found")));
        }
        let mut name = input.get("name").and_then(Value::as_str).map(js::trim).unwrap_or("").to_string();
        let reminder = reminders::is_reminder(input.get("action"));
        // Asked first: elsewhere no other word about it helps.
        let chat = if reminder { Some(self.reminder_chat(slug, live)?) } else { None };
        if name.is_empty() && !reminder {
            return Err(fail(400, "name is required"));
        }
        let at = self.future_at(input.get("at"))?;
        let action = self.job_action(input.get("action"), None)?;
        if name.is_empty() {
            name = reminders::name(&action);
        }
        self.check_chain(slug, &action, source, 0)?;
        if let Some(depth) = elsewhere.filter(|d| *d >= MAX_CHAIN && action.get("kind").and_then(Value::as_str) == Some("ticket")) {
            return Err(chain_end("this ticket", depth));
        }
        let now = now_iso();
        let j = obj(json!({
            "id": ckanban_core::atomic::new_id(), "name": name, "at": at, "action": action, "state": "scheduled",
            "sourceTicketId": source, "createdAt": now, "updatedAt": now, "firedAt": null, "result": null,
        }));
        let mut j = j;
        if let Some(c) = chat {
            j.insert("chat".into(), c);
        }
        // Kept with the job, so it can still say who scheduled it once that ticket is deleted.
        if let Some(t) = source.filter(|s| !s.is_empty()).and_then(|s| self.title_of(slug, s)) {
            j.insert("sourceTicketTitle".into(), t.into());
        }
        // This job's place in a chain of jobs (1: its ticket wasn't made by a job), kept so the runaway guard still
        // counts it once a ticket in the chain is deleted.
        if let Some(s) = source.filter(|s| !s.is_empty()) {
            j.insert("chainDepth".into(), (self.chain_depth(slug, s) + 1).into());
        } else if let Some(depth) = elsewhere {
            j.insert("chainDepth".into(), (depth + 1).into());
        }
        Ok(self.save_job(slug, &j))
    }

    /// `open`: only a job that hasn't run yet can change.
    fn open_job(&self, slug: &str, id: &str) -> Result<Obj, Fail> {
        let j = self.get_job(slug, id)?;
        if !is_open(&j) {
            return Err(fail(409, format!("job {id} is {}: only a scheduled job can be changed", st(&j, "state"))));
        }
        Ok(j)
    }

    /// `credit`: a run's change is noted on the job; the user's own change removes a run's earlier note.
    fn credit(&self, mut j: Obj, by: Option<&str>, action: &str) -> Obj {
        match by {
            Some(t) => {
                j.insert("changedBy".into(), json!({ "ticketId": t, "action": action, "at": now_iso() }));
            }
            None => {
                j.shift_remove("changedBy");
            }
        }
        j
    }

    pub fn update_job(&self, slug: &str, id: &str, input: &Obj, by: Option<&str>) -> Result<Obj, Fail> {
        let _g = self.job_lock.lock();
        let j = self.open_job(slug, id)?;
        let mut next = self.credit(j.clone(), by, "changed");
        if let Some(n) = input.get("name") {
            let name = n.as_str().map(js::trim).unwrap_or("").to_string();
            if name.is_empty() {
                return Err(fail(400, "name can't be empty"));
            }
            next.insert("name".into(), name.into());
        }
        if input.contains_key("action") {
            let a = self.job_action(input.get("action"), j.get("action")).map_err(|(s, m)| if s == 400 { (400, format!("{m}: {WHOLE_ACTION}")) } else { (s, m) })?;
            // Only a reminder has a chat to come back to.
            if reminders::is_reminder(Some(&a)) != reminders::is_reminder(j.get("action")) {
                return Err(fail(400, "a reminder stays a reminder, and another job can't become one: cancel it and make a new one"));
            }
            // A name made from the old words follows the new ones.
            if reminders::is_reminder(Some(&a)) && !input.contains_key("name") && st(&j, "name") == reminders::name(&j["action"]) {
                next.insert("name".into(), reminders::name(&a).into());
            }
            let source = j.get("sourceTicketId").and_then(Value::as_str);
            let known = j.get("chainDepth").and_then(Value::as_u64).map_or(0, |d| d.saturating_sub(1) as usize);
            self.check_chain(slug, &a, source, known)?;
            if let Some(b) = by
                && Some(b) != source
            {
                self.check_chain(slug, &a, Some(b), 0)?;
            }
            next.insert("action".into(), a);
        }
        if input.contains_key("at") {
            next.insert("at".into(), self.future_at(input.get("at"))?.into());
        }
        Ok(self.save_job(slug, &next))
    }

    pub fn cancel_job(&self, slug: &str, id: &str, by: Option<&str>) -> Result<Obj, Fail> {
        let _g = self.job_lock.lock();
        let mut j = self.credit(self.open_job(slug, id)?, by, "cancelled");
        j.insert("state".into(), "cancelled".into());
        Ok(self.save_job(slug, &j))
    }

    /// `runNow`: fires a scheduled job ahead of its time; a command keeps running after the answer.
    pub fn run_job_now(self: &Arc<Self>, slug: &str, id: &str, by: Option<&str>) -> Result<Obj, Fail> {
        let _g = self.job_lock.lock();
        self.recover_once();
        if self.d.runs.closing(slug) {
            return Err(fail(409, "This board is being deleted, so nothing new starts on it"));
        }
        let j = self.credit(self.open_job(slug, id)?, by, "run now");
        if reminders::is_reminder(j.get("action")) && !self.can_remind() {
            return Err(fail(503, "The board is still starting. Try again in a moment."));
        }
        Ok(self.fire_job(slug, j, false))
    }

    /// `failed`: saved as failed. A ticket that wasn't made is told to the user; a command's failure leaves a quiet
    /// comment on the ticket that scheduled it.
    fn job_failed(&self, slug: &str, j: &Obj, result: Obj) -> Obj {
        let mut f = j.clone();
        f.insert("state".into(), "failed".into());
        f.insert("result".into(), Value::Object(result.clone()));
        // Its board was deleted meanwhile: nobody to tell.
        let Some(saved) = self.save_kept(slug, &f) else { return f };
        let source = j.get("sourceTicketId").and_then(Value::as_str).filter(|s| !s.is_empty());
        let command = j.get("action").and_then(|a| a.get("kind")).and_then(Value::as_str) == Some("command");
        if !command {
            let msg = result.get("message").and_then(Value::as_str).unwrap_or("unknown error");
            let msg = msg.trim_end_matches('.');
            self.alert(&format!("Scheduled job '{}' failed", st(j, "name")), &format!("{msg}. Its ticket was not made."), slug);
        }
        // Its ticket was deleted: no ticket to note it on, so the user gets a notification instead.
        if let Some(src) = source.filter(|s| command && self.d.tickets.get(slug, s).is_none()) {
            let by = j.get("sourceTicketTitle").and_then(Value::as_str).map(|t| format!("\"{t}\"")).unwrap_or_else(|| src.to_string());
            let msg = result.get("message").and_then(Value::as_str).unwrap_or("unknown error");
            self.alert(&format!("Scheduled job '{}' failed", st(j, "name")), &format!("{msg}. It was scheduled by {by}, which has been deleted."), slug);
        }
        if let Some(src) = source.filter(|s| command && self.d.tickets.get(slug, s).is_some()) {
            let output = result.get("output").and_then(Value::as_str).unwrap_or("");
            let lines: Vec<&str> = output.trim_end_matches(js::is_ws).split('\n').filter(|l| !js::trim(l).is_empty()).collect();
            let lines = &lines[lines.len().saturating_sub(FAIL_LINES)..];
            let tail = if lines.is_empty() { String::new() } else { format!("\n\nLast output:\n```\n{}\n```", lines.join("\n")) };
            let msg = result.get("message").and_then(Value::as_str).unwrap_or("unknown error");
            self.d.tickets.note(slug, src, &format!("Scheduled job '{}' failed: {msg}{tail}", st(j, "name")));
        }
        saved
    }

    /// `chainLine`: "Created by job 'B', scheduled by ticket t_2 ("…"), which was created by job 'A', ... (chain of 2)."
    fn chain_line(&self, slug: &str, j: &Obj) -> String {
        let source = j.get("sourceTicketId").and_then(Value::as_str).map(str::to_string);
        let src_title = source.as_deref().filter(|s| !s.is_empty()).and_then(|s| self.title_of(slug, s));
        let mut links = vec![(j.clone(), source.clone(), src_title.clone())];
        links.extend(self.job_chain(slug, source.as_deref()));
        if links.len() == 1 {
            let t = match src_title {
                Some(t) => format!(" (\"{t}\")"),
                // Deleted since: its saved title, said plainly so the run doesn't look for it.
                None => match j.get("sourceTicketTitle").and_then(Value::as_str) {
                    Some(t) => format!(" (\"{t}\", deleted since; there is no ticket to go back to)"),
                    None => " (deleted since; there is no ticket to go back to)".to_string(),
                },
            };
            return format!("Scheduled by ticket {}{t} as job '{}'.", source.unwrap_or_default(), st(j, "name"));
        }
        let parts: Vec<String> = links
            .iter()
            .enumerate()
            .map(|(i, (job, tid, title))| {
                let by = match tid.as_deref().filter(|t| !t.is_empty()) {
                    Some(t) => format!(", scheduled by ticket {t}{}", title.as_ref().map(|x| format!(" (\"{x}\")")).unwrap_or_default()),
                    None => String::new(),
                };
                format!("{} by job '{}'{by}", if i > 0 { "which was created" } else { "Created" }, st(job, "name"))
            })
            .collect();
        format!("{} (chain of {}).", parts.join(", "), links.len())
    }

    fn fire_job(self: &Arc<Self>, slug: &str, j: Obj, late: bool) -> Obj {
        if reminders::is_reminder(j.get("action")) {
            return self.fire_reminder(slug, j, late);
        }
        let action = j.get("action").cloned().unwrap_or(Value::Null);
        let a = |k: &str| action.get(k).and_then(Value::as_str).unwrap_or("");
        let command = a("kind") == "command";
        if late && command && a("ifLate") != "run" {
            let mut s = j.clone();
            s.insert("state".into(), "skipped".into());
            s.insert("result".into(), json!({ "message": format!("skipped: the computer was off at {}", format_at(st(&j, "at"))) }));
            return self.save_kept(slug, &s).unwrap_or(s);
        }
        let fired_at = now_iso();
        let mut r = j.clone();
        r.insert("state".into(), "running".into());
        r.insert("firedAt".into(), fired_at.clone().into());
        r.insert("result".into(), Value::Null);
        // Saved before anything starts: a second tick or a restart finds it running and leaves it alone.
        let Some(running) = self.save_kept(slug, &r) else { return r };
        let failed = |m: String| self.job_failed(slug, &running, obj(json!({ "message": m })));
        let folder: PathBuf = match self.board_folder(slug) {
            Ok(p) => p,
            Err((false, _)) => return failed(format!("board {slug} no longer exists")),
            Err((true, p)) => return failed(format!("the board folder {p} does not exist")),
        };
        if !command {
            let mut lines = Vec::new();
            if late {
                lines.push(format!(
                    "This was due {} but is running {} because the computer was off. Decide if it still makes sense: do it, adapt it, or stop and say why.",
                    format_at(st(&j, "at")),
                    format_at(&fired_at)
                ));
            }
            if j.get("sourceTicketId").and_then(Value::as_str).is_some_and(|s| !s.is_empty()) {
                lines.push(self.chain_line(slug, &j));
            }
            let intro = if lines.is_empty() { String::new() } else { format!("{}\n\n", lines.join("\n\n")) };
            let mut input = obj(json!({
                "title": a("title"), "body": format!("{intro}{}", a("body")), "status": "in_progress",
                "mode": action.get("mode").cloned().unwrap_or(Value::Null), "jobId": st(&j, "id"),
            }));
            // As a schedule's ticket: its first start waits for the online copy until 4 hours after the job was due
            // (one run now by hand: from now).
            let due = if late { st(&j, "at") } else { &fired_at };
            input.insert(crate::tickets::writer::EXTRA_FIELDS.into(), json!({ (crate::index::desk::SCHEDULE_DUE): due }));
            return match self.d.tickets.create(slug, input) {
                Ok(t) => {
                    let mut done = running.clone();
                    done.insert("state".into(), "done".into());
                    done.insert("result".into(), json!({ "ticketId": t.id }));
                    self.save_kept(slug, &done).unwrap_or(done)
                }
                Err((_, e)) => {
                    eprintln!("job {slug}/{} ({}) could not create its ticket: {e}", st(&j, "id"), st(&j, "name"));
                    failed(format!("could not create the ticket: {e}"))
                }
            };
        }
        let id = st(&j, "id").to_string();
        let env = vec![
            ("CKANBAN_BOARD".to_string(), slug.to_string()),
            ("CKANBAN_JOB".to_string(), id.clone()),
            ("CKANBAN_SOURCE_TICKET".to_string(), j.get("sourceTicketId").and_then(Value::as_str).unwrap_or("").to_string()),
        ];
        let timeout = action.get("timeoutSec").and_then(Value::as_f64).map(|t| t as u64).unwrap_or(DEFAULT_TIMEOUT_SEC);
        let cmd = a("command").to_string();
        self.inflight.lock().insert(id.clone(), slug.to_string());
        let (me, slug2, running2) = (self.clone(), slug.to_string(), running.clone());
        // Listed for the menu bar until the command ends; a click opens the ticket that set it up, if any.
        let source = j.get("sourceTicketId").and_then(Value::as_str).filter(|s| !s.is_empty());
        let work = crate::activity::start(crate::activity::Kind::Job, slug, source, Some(st(&j, "name")));
        std::thread::spawn(move || {
            let _work = work;
            let key = id.clone();
            let m2 = me.clone();
            let result = super::script::run_command(&cmd, &folder, &env, timeout, move |s| {
                m2.stops.lock().insert(key, s);
            });
            let ok = result.get("exitCode") == Some(&Value::from(0)) && result.get("timedOut") == Some(&Value::Bool(false)) && !result.contains_key("message");
            let stopped = me.board_stops.lock().remove(&id);
            if ok || stopped {
                let mut done = running2.clone();
                done.insert("state".into(), if ok { "done" } else { "cancelled" }.into());
                done.insert("result".into(), Value::Object(result));
                // Seen only when the board stays after all: the user stopped it, so it is no failure to tell about.
                if !ok {
                    done["result"]["message"] = "stopped because its board was being deleted".into();
                }
                me.save_kept(&slug2, &done);
            } else {
                me.job_failed(&slug2, &running2, result);
            }
            me.inflight.lock().remove(&id);
            me.stops.lock().remove(&id);
            me.d.runs.restart_work_changed();
        });
        running
    }

    /// `recover` once, before any job fires (under `job_lock`).
    fn recover_once(&self) {
        if !self.jobs_recovered.swap(true, std::sync::atomic::Ordering::SeqCst) {
            self.recover_jobs();
        }
    }

    /// `recover`: after a restart, a command left running was cut off (failed); a ticket job left running either made
    /// its ticket (done) or never got that far (scheduled again).
    pub fn recover_jobs(&self) {
        for (slug, _) in self.files.boards() {
            for j in self.files.open_jobs(&slug) {
                if st(&j, "state") != "running" {
                    continue;
                }
                if j.get("action").and_then(|a| a.get("kind")).and_then(Value::as_str) == Some("command") {
                    let mut r = j.get("result").and_then(Value::as_object).cloned().unwrap_or_default();
                    r.insert("message".into(), "interrupted by restart: the board stopped while the command was running".into());
                    self.job_failed(&slug, &j, r);
                    continue;
                }
                let list = self.d.tickets.list(&slug);
                // A reminder makes no ticket, so it is told again (`fire_reminder`).
                let made = list.tickets.iter().find(|t| t.s("jobId") == Some(st(&j, "id"))).map(|t| t.id.clone());
                let mut next = j.clone();
                match made {
                    Some(tid) => {
                        next.insert("state".into(), "done".into());
                        next.insert("result".into(), json!({ "ticketId": tid }));
                    }
                    None => {
                        next.insert("state".into(), "scheduled".into());
                        next.insert("firedAt".into(), Value::Null);
                    }
                }
                self.save_job(&slug, &next);
            }
        }
    }

    /// `tick`: fire every job that is due; one seen more than LATE_AFTER_MS after its time fires late.
    pub fn tick_jobs(self: &Arc<Self>) {
        let _g = self.job_lock.lock();
        self.recover_once();
        let now = self.now();
        for (slug, _) in self.files.boards() {
            if self.d.runs.closing(&slug) {
                continue;
            }
            for j in self.files.open_jobs(&slug) {
                if !is_open(&j) {
                    continue;
                }
                let due = iso_ms(st(&j, "at"));
                if due.is_nan() || due > now {
                    continue;
                }
                let action = j.get("action");
                let reminder = reminders::is_reminder(action);
                if reminder && !self.can_remind() {
                    continue;
                }
                let late = now - due > if reminder { reminders::SAY_DUE_AFTER_MS } else { LATE_AFTER_MS };
                let command = action.and_then(|a| a.get("kind")).and_then(Value::as_str) == Some("command");
                let runs_late = action.and_then(|a| a.get("ifLate")).and_then(Value::as_str) == Some("run");
                // A pending restart holds new work: a command waits for the next tick after it (a late one that would be
                // skipped anyway is skipped now).
                if command && self.d.runs.restart_pending() && !(late && !runs_late) {
                    continue;
                }
                self.fire_job(&slug, j, late);
            }
        }
    }
}

impl Schedules {
    /// Distinguish an interrupted creation from an unreadable job. Never replace the latter.
    pub fn repeat_job(&self, slug: &str, id: &str) -> Result<Option<Obj>, Fail> {
        let path = self.files.dir.job(slug, id).ok_or_else(|| fail(500,"Invalid reminder id"))?;
        match std::fs::read_to_string(path) {
            Ok(s) => super::files::parse_job(&s).map(Some).ok_or_else(|| fail(500,"Couldn't read this reminder")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(fail(500,e.to_string())),
        }
    }

    /// Only the user's Chat page action calls this, with the delivered words and chat.
    /// A retry after a stop sees either no job or this exact job through its saved pointer.
    pub fn repeat_reminder(&self, slug: &str, id: &str, chat: Value, text: &Value, until: &Value, remember: impl FnOnce() -> Result<(), Fail>) -> Result<(), Fail> {
        let _g = self.job_lock.lock();
        if self.files.board(slug).is_none() || self.d.runs.closing(slug) {
            return Err(fail(409, "This board is going away"));
        }
        if self.repeat_job(slug,id)?.is_some() {
            return Err(fail(409, "Please try this reminder again"));
        }
        let at = self.future_at(Some(until))?;
        let action = reminders::action(text.as_str())?;
        let now = now_iso();
        let j = obj(json!({"id":id,"name":reminders::name(&action),"at":at,"action":action,"state":"scheduled",
            "sourceTicketId":null,"createdAt":now,"updatedAt":now,"firedAt":null,"result":null,"chat":chat}));
        remember()?;
        self.save_repeat(slug, &j)
    }

    pub fn undo_repeat(&self, slug: &str, id: &str) -> Result<(), Fail> {
        let _g = self.job_lock.lock();
        let mut j = self.credit(self.open_job(slug,id)?,None,"cancelled");
        j.insert("state".into(),"cancelled".into());
        j.insert("updatedAt".into(),now_iso().into());
        self.save_repeat(slug, &j)
    }

    fn save_repeat(&self, slug: &str, j: &Obj) -> Result<(), Fail> {
        self.files.save_job(slug, j).map_err(|e| fail(500,e))?;
        self.emit(json!({"type":"job.updated","profile":slug,"id":st(j,"id"),"job":j}));
        Ok(())
    }
}
