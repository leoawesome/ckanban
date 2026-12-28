//! The board steps already in Rust, plugged into the ticket writes (`BoardHooks`): copies of the folder (R6) and
//! browsers and terminal shells (R9). Everything else keeps its stand-in until its step lands; a later step adds its
//! piece here.
//!
//! Deleting copies of the folder follows plan 5.3: a ticket moved to Done has its copy cleaned up by R6's
//! `cleanup_worktree`; a deleted ticket's copy is removed the same way. Both only report with `CKANBAN_RUST_DELETE=0`
//! (then the start-up sweep finds the copy later).

use crate::runloop::writer::By;
use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Map, Value, json};

use super::hooks::BoardHooks;
use super::writer::Tickets;
use crate::browsers::Browsers;
use crate::browsers::chromes::{browser_picks, chrome_setting, legacy_chrome, picks_from_legacy, picks_json};
use crate::dryrun;
use crate::git::landing::Git;

pub struct Wired {
    pub git: Option<Arc<Git>>,
    /// Families, plans and the feature status (R2b).
    pub families: Option<Arc<crate::families::Families>>,
    pub browsers: Option<Arc<Browsers>>,
    /// R11a: the huddles a ticket hosts.
    pub huddles: Option<Arc<crate::huddles::Huddles>>,
    pub root: PathBuf,
    /// The run loop's side (R7a).
    pub runs: Option<Arc<crate::runloop::wiring::RunHooks>>,
    /// R10: schedules (a schedule-delete card deletes one).
    pub schedules: Option<Arc<crate::schedules::Schedules>>,
    /// P1a: the helper (a helper-rule card's Add), set once board mode has made it.
    pub helper: Arc<std::sync::OnceLock<Arc<crate::helper::runner::HelperRunner>>>,
    /// R7b: the quick chats, to stop them with their board.
    pub chats: Option<Arc<crate::quickchat::QuickChats>>,
}

/// Whether work of `active_list` is the board's: kept there, or (a teammate's chat at home) done there.
fn works_on(work: &Value, slug: &str) -> bool {
    work["board"] == slug || work["worksOn"] == slug
}

impl BoardHooks for Wired {
    /// A helper-rule card's Add (`ticket-cards.ts`): the line goes into "What the helper knows about you" unless it is
    /// there already (Ok(true)); a full list is refused, the user chooses what goes.
    fn helper_rule(&self, text: &str) -> futures_util::future::BoxFuture<'_, Result<bool, (u16, String)>> {
        let text = text.to_string();
        Box::pin(async move {
            if let Some(bad) = crate::sessions::cards::suggested_line_error(&text) {
                return Err((400, format!("This suggestion can't be added: {bad}.")));
            }
            let Some(h) = self.helper.get() else { return Err((503, "nothing watches the alerts right now".to_string())) };
            let key = |x: &str| crate::runs::js::trim(&crate::runs::js::squash_ws(x)).to_lowercase();
            let lines = h.settings.get().feedback;
            let already = lines.iter().any(|f| key(f.get("text").and_then(Value::as_str).unwrap_or("")) == key(&text));
            let max = crate::helper::settings::FEEDBACK_LINES_MAX;
            if !already && lines.len() >= max {
                return Err((409, format!("What your teammate knows about you is full ({max} lines). Remove a line in Notifications, then tap Add again.")));
            }
            if !already {
                h.settings.add_feedback(Some(&Value::String(text)), "suggested").map_err(|e| (400, e))?;
                h.feedback_added();
            }
            Ok(already)
        })
    }
    fn remove_schedule(&self, slug: &str, id: &str) -> Result<Option<String>, String> {
        let Some(s) = &self.schedules else { return Err(format!("deleting a schedule is {}", super::hooks::NOT_YET)) };
        if s.files.get_schedule(slug, id).is_none() {
            return Ok(None);
        }
        s.remove_schedule(slug, id, &serde_json::Value::from("user")).map(Some).map_err(|(_, e)| e)
    }
    fn jobs_to_cancel(&self, slug: &str, ids: &[String], pick: &super::hooks::CancelJobs) -> Result<Vec<String>, (u16, String)> {
        match &self.schedules {
            Some(s) => s.jobs_to_cancel(slug, ids, pick),
            None if *pick == super::hooks::CancelJobs::None => Ok(Vec::new()),
            None => Err((400, format!("cancelling jobs is {}", super::hooks::NOT_YET))),
        }
    }
    fn cancel_jobs(&self, slug: &str, job_ids: &[String], titles: &std::collections::HashMap<String, String>, by: Option<&str>) -> Vec<Value> {
        let Some(s) = &self.schedules else { return Vec::new() };
        s.cancel_for_delete(slug, job_ids, titles, by).iter().map(|j| s.job_view(slug, j)).collect()
    }
    fn working(&self, slug: &str) -> Vec<Value> {
        self.runs.as_ref().map(|r| r.runs.active_list().into_iter().filter(|w| works_on(w, slug)).collect()).unwrap_or_default()
    }

    fn board_work(&self, slug: &str) -> Vec<Value> {
        let mut out = self.working(slug);
        out.extend(self.schedules.iter().flat_map(|s| s.running_jobs(slug)));
        out
    }
    fn hold_board(&self, slug: &str) -> bool {
        self.runs.as_ref().is_none_or(|r| r.runs.hold_board(slug))
    }
    fn release_board(&self, slug: &str) {
        if let Some(r) = &self.runs {
            r.runs.release_board(slug);
        }
    }
    fn stop_board(&self, slug: &str) {
        // The meetings first: a teammate's end hands nothing to a ticket any more.
        if let Some(h) = &self.huddles {
            h.op(|h| h.stop_board(slug));
        }
        if let Some(r) = &self.runs {
            r.runs.stop_board(slug);
        }
        if let Some(c) = &self.chats {
            for x in c.working().iter().filter(|x| works_on(x, slug)) {
                c.stop(x["board"].as_str().unwrap_or(slug), x["id"].as_str().unwrap_or(""));
            }
        }
        if let Some(s) = &self.schedules {
            s.stop_board(slug);
        }
    }
    fn board_left(&self, slug: &str) -> Vec<Value> {
        let mut out = self.board_work(slug);
        let more = self.huddles.iter().flat_map(|h| h.left_on_board(slug)).filter(|x| !out.contains(x)).collect::<Vec<_>>();
        out.extend(more);
        if self.runs.as_ref().is_some_and(|r| r.runs.ending_on(slug)) {
            out.push(json!({ "kind": "run", "title": null, "board": slug }));
        }
        out
    }

    fn run_state(&self, slug: &str, id: &str) -> super::hooks::RunState {
        self.runs.as_ref().map(|r| r.run_state(slug, id)).unwrap_or_default()
    }

    fn request_self_move(&self, slug: &str, id: &str, status: &str) -> super::hooks::SelfMove {
        self.runs.as_ref().map_or(super::hooks::SelfMove::Refused, |r| r.request_self_move(slug, id, status))
    }

    fn request_one_session(&self, slug: &str, id: &str) -> Result<(), String> {
        match &self.runs {
            Some(r) => r.request_one_session(slug, id),
            None => Err(format!("running as one session is {}", super::hooks::NOT_YET)),
        }
    }

    fn one_session(&self, slug: &str, id: &str) -> Result<(), String> {
        match &self.families {
            Some(f) => f.make_one_session(slug, id).map(|_| ()),
            None => Err(format!("running as one session is {}", super::hooks::NOT_YET)),
        }
    }

    fn stop_run(&self, slug: &str, id: &str, target: Option<&str>) -> BoxFuture<'_, ()> {
        match &self.runs {
            Some(r) => r.stop_run(slug, id, target),
            None => Box::pin(async {}),
        }
    }

    fn chat_next_run(&self, slug: &str, id: &str, text: &str) -> BoxFuture<'_, Result<(), String>> {
        let r = match &self.runs {
            Some(r) => r.chat_next_run(slug, id, text),
            None => Err(super::hooks::NOT_YET.to_string()),
        };
        Box::pin(async move { r })
    }

    fn link_session(&self, slug: &str, id: &str, session: &str) -> BoxFuture<'_, Result<(), String>> {
        let runs = self.runs.clone();
        let (slug, id, session) = (slug.to_string(), id.to_string(), session.to_string());
        Box::pin(async move {
            match runs {
                Some(r) => r.runs.link_session(&slug, &id, Some(&session)).await.map(|_| ()).map_err(|e| e.message),
                None => Err(format!("linking a session is {}", super::hooks::NOT_YET)),
            }
        })
    }

    fn closes_form(&self, slug: &str, id: &str, uuid: &str) -> Result<Map<String, Value>, (u16, String)> {
        match &self.runs {
            Some(r) => r.closes_form(slug, id, uuid),
            None => Err((409, format!("closing a question is {}", super::hooks::NOT_YET))),
        }
    }

    fn reopens_form(&self, slug: &str, id: &str, uuid: &str) -> Result<Map<String, Value>, (u16, String)> {
        match &self.runs {
            Some(r) => r.reopens_form(slug, id, uuid),
            None => Err((409, format!("bringing a question back is {}", super::hooks::NOT_YET))),
        }
    }

    fn hand_off(&self, slug: &str, id: &str, to: &str) -> Result<(), (u16, String)> {
        let Some(r) = &self.runs else { return Err((409, format!("handing a ticket to another AI is {}", super::hooks::NOT_YET))) };
        r.runs.hand_off(slug, id, to, false).map(|_| ()).map_err(|e| (e.status, e.message))
    }

    fn seat_fields(&self, slug: &str, name: &str) -> Result<Map<String, Value>, (u16, String)> {
        let Some(r) = &self.runs else { return Err((409, format!("teammates on tickets are {}", super::hooks::NOT_YET))) };
        r.runs.seat(slug, name).map(|s| s.fields()).map_err(|e| (e.status, e.message))
    }

    fn can_work(&self, ai: &str) -> bool {
        self.runs.as_ref().is_none_or(|r| r.runs.can_take(ai))
    }

    fn suggest_parent(&self, slug: &str, id: &str) {
        crate::extras::suggest_parent(slug, id);
    }
    fn fresh_for_work(&self, slug: &str, id: &str, choice: Option<bool>) {
        if let Some(f) = &self.families {
            f.runs_handle().fresh_for_work(slug, id, choice);
        }
    }
    fn fix_design(&self, slug: &str, id: &str) -> bool {
        self.families.as_ref().is_some_and(|f| f.runs_handle().fix_design(slug, id))
    }
    fn after_update(&self, slug: &str, id: &str, new_status: Option<&str>, by_user: bool, was_running: bool) -> BoxFuture<'_, ()> {
        let (slug, id, done) = (slug.to_string(), id.to_string(), new_status == Some("done"));
        let status = new_status.map(str::to_string);
        Box::pin(async move {
            // Done: nothing will be rewound any more, so its saved copies of the folder go (R7b, in the background).
            if let (true, Some(r)) = (done, &self.runs)
                && let Some(t) = r.runs.tickets.get(&slug, &id)
            {
                r.runs.drop_rewind_copies(&slug, &t.json);
            }
            if let (true, Some(git)) = (done, &self.git)
                && let Err(e) = git.cleanup_worktree(&slug, &id).await
            {
                eprintln!("[board] cleaning up the copy of {slug}/{id}: {e}");
            }
            // Then Bun's order: a Planning interview, a stopped main ticket's plan resumed, Ready work, the plans.
            let Some(f) = self.families.clone() else { return };
            let _ = tokio::task::spawn_blocking(move || {
                let runs = f.runs_handle();
                if status.as_deref() == Some("planning") {
                    runs.auto_refine(&slug, &id);
                }
                let working = matches!(status.as_deref(), Some("ready" | "in_progress"));
                if by_user && working && f.tickets.get(&slug, &id).is_some_and(|t| t.main) {
                    f.resume_stopped_plan(&slug, &id, &format!("you moved it to {}", status.as_deref().unwrap_or("").replacen('_', " ", 1)));
                }
                let reordered_ready = f.tickets.get(&slug, &id).is_some_and(|t| t.status == "ready");
                if was_running || status.as_deref() == Some("ready") || reordered_ready {
                    runs.dispatch(&slug);
                }
                f.advance_plans(&slug);
                // A task moved (say to Done by hand) may have been the last thing a main ticket woken from Done
                // waited on.
                if status.is_some() {
                    f.settle_main_of(&slug, &id);
                }
            })
            .await;
        })
    }

    fn after_create(&self, slug: &str, id: &str, status: &str, has_parent: bool) {
        let Some(f) = &self.families else { return };
        let runs = f.runs_handle();
        if status == "ready" {
            runs.dispatch(slug);
        }
        if status == "planning" {
            runs.auto_refine(slug, id);
        }
        if has_parent {
            f.advance_plans(slug);
        }
    }

    fn after_delete(&self, slug: &str, _id: &str) {
        // A deleted task may have been what kept its main ticket's plan stuck.
        if let Some(f) = &self.families {
            f.advance_plans(slug);
        }
    }

    fn board_changed(&self, slug: &str) {
        if let Some(f) = &self.families {
            f.runs_handle().dispatch(slug);
        }
    }

    fn place_in_feature(&self, slug: &str, input: &mut Map<String, Value>) -> Result<(), String> {
        match &self.families {
            Some(f) => f.place_in_feature(slug, input),
            None => super::hooks::NoHooks.place_in_feature(slug, input),
        }
    }

    fn set_part_of(&self, slug: &str, id: &str, parent: Option<&str>) -> BoxFuture<'_, Result<(), String>> {
        // Worked out now (on the caller's blocking thread): the link writes the ticket, which runs these hooks again.
        let r = match &self.families {
            Some(f) => f.set_part_of(slug, id, parent, None, true).map(|_| ()),
            None => Err(format!("linking a ticket into a feature is {}", super::hooks::NOT_YET)),
        };
        Box::pin(async move { r })
    }

    fn new_step(&self, slug: &str, planner: &str, main: bool) -> bool {
        let Some(f) = &self.families else { return false };
        if main {
            f.unpark_main(slug, planner, "it made a new step, so its steps run again", false);
        }
        f.ensure_plan(slug, planner);
        f.advance_plans(slug);
        false
    }

    fn gather(&self, slug: &str, id: &str, items: &[(String, Option<String>)], new_group: Option<&str>) -> BoxFuture<'_, Result<Value, String>> {
        let r = match &self.families {
            Some(f) => f.gather(slug, id, items, new_group, None, false).map(|g| {
                json!({
                    "gathered": g.gathered.iter().map(|t| f.view(slug, t)).collect::<Vec<_>>(),
                    "movedUp": g.moved_up, "skipped": g.skipped,
                    "group": g.group.as_ref().map(|t| f.view(slug, t)).unwrap_or(Value::Null),
                })
            }),
            None => Err(format!("gather is {}", super::hooks::NOT_YET)),
        };
        Box::pin(async move { r })
    }

    fn remove_copies(&self, slug: &str, ticket: &Map<String, Value>) -> BoxFuture<'_, ()> {
        let wt = ticket.get("worktree").and_then(Value::as_str).filter(|s| !s.is_empty()).map(PathBuf::from);
        let id = ticket.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let slug = slug.to_string();
        if let Some(r) = &self.runs {
            r.runs.drop_rewind_copies(&slug, ticket);
        }
        let main = ticket.get("main").is_some_and(|v| ckanban_core::jsnum::truthy(Some(v)));
        Box::pin(async move {
            // A deleted feature: its tasks' instant copies of its copy go too (each kept if it has unsaved changes).
            if let (true, Some(git)) = (main, &self.git) {
                git.cleanup_feature_clones(&slug, &id, dryrun::deletes_on()).await;
            }
            let (Some(wt), Some(git)) = (wt, &self.git) else { return };
            if !dryrun::deletes_on() {
                let mut m = Map::new();
                m.insert("board".into(), json!(slug));
                m.insert("ticket".into(), json!(id));
                m.insert("path".into(), json!(wt.to_string_lossy()));
                m.insert("action".into(), json!("remove"));
                dryrun::report(&self.root, "delete-ticket", m);
                return;
            }
            let Some(profile) = ckanban_core::DataDir::new(self.root.clone()).profile(&slug) else { return };
            git.remove_ticket_worktree(&Value::Object(profile.record.0), &wt).await;
        })
    }

    fn browsers(&self, slug: &str, for_board: bool, browsers: Option<&Value>, chrome: Option<&Value>) -> Result<(Value, Value), (u16, String)> {
        let Some(b) = &self.browsers else { return Err((400, "choosing browsers is not in the Rust board yet".into())) };
        let known_chrome = |id: &str| b.chromes.get(id).is_some();
        let known_board = |id: &str| b.board_browsers.get(id).is_some();
        let own_chrome = b.board_browsers.own_chrome();
        // A ticket's or schedule's pick stays inside its board's list (the board's own list is the user's to set).
        let within = |picks: &Option<Vec<_>>| match (for_board, picks) {
            (false, Some(p)) => b.check_picks(slug, p).map_err(|m| (400, m)),
            _ => Ok(()),
        };
        if let Some(list) = browsers {
            let picks = browser_picks(list, known_chrome, known_board, own_chrome).map_err(|e| (e.status, e.message))?;
            within(&picks)?;
            let chrome = legacy_chrome(picks.as_deref());
            return Ok((chrome.map(Value::String).unwrap_or(Value::Null), picks_json(&picks)));
        }
        let chrome = chrome_setting(chrome.unwrap_or(&Value::Null), known_chrome, own_chrome).map_err(|e| (e.status, e.message))?;
        let picks = picks_from_legacy(chrome.as_deref());
        within(&picks)?;
        Ok((chrome.map(Value::String).unwrap_or(Value::Null), picks_json(&picks)))
    }

    fn close_huddles(&self, slug: &str, id: &str) {
        if let Some(h) = &self.huddles {
            h.op(|h| h.close_for_ticket(slug, id, crate::huddles::model::DELETED));
        }
    }

    fn live_huddles(&self, slug: &str, id: &str) -> Vec<crate::huddles::start::LiveHuddle> {
        self.huddles.as_ref().map(|h| h.live_for_start(slug, id)).unwrap_or_default()
    }

    fn close_huddle(&self, slug: &str, hid: &str, why: Option<&str>) -> Result<(), String> {
        let Some(h) = &self.huddles else { return Err("huddles are not running".into()) };
        h.op(|h| {
            h.close(slug, hid, why, true)?;
            // The ticket's work starts now, so its Claude isn't woken for the line.
            h.close_note(slug, hid, &format!("The huddle closed: {}.", why.unwrap_or("you closed it to start the work")), false);
            Ok::<_, crate::team::Fail>(())
        })
        .map_err(|e| e.message)
    }

    fn huddle_open(&self, slug: &str, id: &str) -> bool {
        use crate::huddles::model::s;
        self.huddles.as_ref().is_some_and(|h| h.files.open(slug).iter().any(|x| s(x, "hostTicket") == id && s(x, "status") != "closed"))
    }

    fn other_sessions(&self, slug: &str) -> Vec<(String, Option<String>)> {
        use crate::huddles::model::s;
        let mut out = Vec::new();
        for h in self.huddles.iter().flat_map(|h| h.files.index(slug).iter().cloned().collect::<Vec<_>>()) {
            let people = h.get("participants").and_then(Value::as_array).into_iter().flatten();
            out.extend(people.flat_map(crate::extras::plan::agent_sessions).map(|x| (x, Some(s(&h, "hostTicket").to_string()))));
        }
        for c in self.chats.iter().flat_map(|c| c.list(slug).iter().cloned().collect::<Vec<_>>()) {
            out.extend(crate::extras::plan_use::saved_sessions(&c).map(|x| (x.to_string(), None)));
        }
        out
    }

    fn board_deleted(&self, slug: &str) {
        if let Some(c) = &self.chats {
            c.board_deleted(slug);
        }
    }
    fn kill_shells(&self, slug: &str) {
        if let Some(b) = &self.browsers {
            b.shells.kill(slug);
        }
    }
}

/// R6's view of the board (`git::ops::BoardOps`) over the ticket writes.
pub struct TicketOps {
    pub tickets: Arc<Tickets>,
    /// R2b's families (a milestone is recorded in the feature's status), set once made.
    pub families: std::sync::OnceLock<Arc<crate::families::Families>>,
    /// The run loop (R7a): chat messages (send CI failures, resolve conflicts).
    pub runs: std::sync::OnceLock<Arc<crate::runloop::RunLoop>>,
}

impl crate::git::ops::BoardOps for TicketOps {
    fn profile(&self, slug: &str) -> Option<Value> {
        ckanban_core::DataDir::new(self.tickets.root().to_path_buf()).profile(slug).map(|p| Value::Object(p.record.0))
    }
    fn profiles(&self) -> Vec<Value> {
        ckanban_core::DataDir::new(self.tickets.root().to_path_buf()).list_profiles().unwrap_or_default().into_iter().map(|p| Value::Object(p.record.0)).collect()
    }
    fn save_profile(&self, profile: Value) {
        let Value::Object(map) = profile else { return };
        let slug = map.get("slug").and_then(Value::as_str).unwrap_or("").to_string();
        match crate::team::ai_rows::save_profile_keeping_team(self.tickets.root(), &slug, map) {
            Ok(profile) => self.tickets.bus.emit_json(json!({ "type": "profile.updated", "slug": slug, "profile": profile })),
            Err(e) => eprintln!("[board] profile {slug}: {e}"),
        }
    }
    fn ticket(&self, slug: &str, id: &str) -> Option<Value> {
        self.tickets.get(slug, id).map(|t| Value::Object(t.json.clone()))
    }
    fn tickets(&self, slug: &str) -> Vec<Value> {
        self.tickets.list(slug).tickets.iter().map(|t| Value::Object(t.json.clone())).collect()
    }
    fn trim_candidates(&self, slug: &str) -> Vec<crate::git::trim::Candidate> {
        // The index's shared listing; only Done tickets are looked at further, nothing is cloned for the rest.
        self.tickets.list(slug).tickets.iter().filter(|t| t.status == "done").filter_map(|t| crate::git::trim::candidate(&t.json)).collect()
    }
    fn session_owners(&self, sessions: &std::collections::HashSet<String>) -> Vec<crate::git::work_files::SessionOwner> {
        use crate::git::work_files::{SessionOwner, done_since};
        let mut out = Vec::new();
        for p in self.profiles() {
            let Some(slug) = p.get("slug").and_then(Value::as_str) else { continue };
            // The indexes' shared listings; nothing is cloned for the sessions nobody asked about.
            let list = self.tickets.list(slug);
            for t in &list.tickets {
                if t.corrupt {
                    // Which sessions it has can't be read: any id in its file counts, as an unfinished ticket's.
                    let text = std::fs::read_to_string(ckanban_core::DataDir::new(self.tickets.root().to_path_buf()).ticket_dir(slug, &t.id).join("ticket.md")).unwrap_or_default();
                    let own = sessions.iter().filter(|x| text.contains(x.as_str()));
                    out.extend(own.map(|x| SessionOwner { session: x.clone(), slug: slug.into(), ticket: Some(t.id.clone()), done_at: None }));
                    continue;
                }
                let own = crate::extras::plan_use::saved_sessions(&t.json).filter(|x| sessions.contains(*x));
                out.extend(own.map(|x| SessionOwner { session: x.into(), slug: slug.into(), ticket: Some(t.id.clone()), done_at: done_since(&t.json) }));
            }
            for (session, host) in self.tickets.hooks().other_sessions(slug).into_iter().filter(|x| sessions.contains(&x.0)) {
                let host = host.and_then(|id| list.get(&id));
                out.push(SessionOwner { session, slug: slug.into(), ticket: host.map(|t| t.id.clone()), done_at: host.and_then(|t| done_since(&t.json)) });
            }
        }
        out
    }
    fn working(&self) -> Vec<(String, Value)> {
        let mut out = Vec::new();
        for p in self.profiles() {
            let Some(slug) = p.get("slug").and_then(Value::as_str) else { continue };
            // Nothing is cloned for the tickets that rest; `busy` covers a run too.
            out.extend(self.tickets.list(slug).tickets.iter().filter(|t| self.busy(slug, &t.id)).map(|t| (slug.to_string(), Value::Object(t.json.clone()))));
        }
        out
    }
    fn open_tickets(&self, slug: &str) -> Vec<Value> {
        self.tickets.list(slug).tickets.iter().filter(|t| t.status != "done").map(|t| Value::Object(t.json.clone())).collect()
    }
    fn patch(&self, slug: &str, id: &str, patch: Map<String, Value>) -> Result<Value, String> {
        self.tickets.patch(slug, id, patch).map(|t| Value::Object(t.json.clone())).map_err(|(_, e)| e)
    }
    fn change(&self, slug: &str, id: &str, make: &mut (dyn FnMut(&Value) -> Map<String, Value> + Send)) -> Result<(), String> {
        self.tickets.update_with_file(slug, id, |f| Ok(make(&Value::Object(f.meta.clone())))).map(|_| ()).map_err(|(_, e)| e)
    }
    fn move_to(&self, slug: &str, id: &str, status: &str) -> BoxFuture<'_, Result<(), String>> {
        let (slug, id) = (slug.to_string(), id.to_string());
        let mut p = Map::new();
        p.insert("status".into(), status.into());
        let t = self.tickets.clone();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || t.update(&slug, &id, &p, false).map(|_| ()).map_err(|(_, e)| e)).await.map_err(|e| e.to_string())?
        })
    }
    fn comments(&self, slug: &str, id: &str) -> Vec<Value> {
        self.tickets.comments(slug, id)
    }
    fn add_comment(&self, slug: &str, id: &str, author: &str, text: &str) {
        if let Err((_, e)) = self.tickets.store_comment(slug, id, author, text, None) {
            eprintln!("[board] comment on {slug}/{id}: {e}");
        }
    }
    fn push_event(&self, slug: &str, id: &str, line: &str) {
        if let Some(f) = self.families.get() {
            f.push_event(slug, id, line);
        }
    }
    fn emit_ticket(&self, slug: &str, id: &str) {
        if let Some(t) = self.tickets.get(slug, id) {
            self.tickets.emit(slug, &t);
        }
    }
    fn main_of(&self, slug: &str, id: &str) -> Option<Value> {
        let t = self.tickets.get(slug, id)?;
        self.tickets.main_of(slug, &t).map(|m| Value::Object(m.json.clone()))
    }
    fn busy(&self, slug: &str, id: &str) -> bool {
        // A run, or an open huddle whose helpers may work in the ticket's copy (the sweep and the trim leave it).
        self.tickets.runs.is_running(slug, id) || self.tickets.hooks().huddle_open(slug, id)
    }
    fn is_running(&self, slug: &str, id: &str) -> bool {
        self.tickets.runs.is_running(slug, id)
    }
    fn family_working(&self, slug: &str, id: &str) -> bool {
        // The board index's shared listing; only this ticket's own family is walked.
        let list = self.tickets.list(slug);
        crate::index::card::family_working(&list, id, &|x| self.tickets.runs.is_running(slug, x)) > 0
    }
    fn holds_review(&self, slug: &str, id: &str) -> bool {
        self.families.get().is_none_or(|f| f.holds_review(slug, id))
    }
    fn chat(&self, slug: &str, id: &str, text: &str, peer: bool) -> BoxFuture<'_, Result<Value, String>> {
        let runs = self.runs.get().cloned();
        let (slug, id, text) = (slug.to_string(), id.to_string(), text.to_string());
        Box::pin(async move {
            let Some(r) = runs else { return Err(super::hooks::NOT_YET.to_string()) };
            let writer = if peer { By::Board } else { By::Button }.into();
            let opts = crate::runloop::types::ChatOptions { peer, writer, ..Default::default() };
            tokio::task::spawn_blocking(move || r.chat(&slug, &id, &text, opts).map(|t| Value::Object(t.json.clone())).map_err(|e| e.message))
                .await
                .map_err(|e| e.to_string())?
        })
    }
    fn hand_in(&self, slug: &str, main_id: &str, tool: &Value, copy: &std::path::Path) -> Option<Box<dyn crate::git::ops::HandIn>> {
        self.runs.get()?.hand_in(slug, main_id, tool, copy)
    }
    fn session_exists(&self, session_id: &str) -> bool {
        crate::provider::transcript(crate::provider::CLAUDE, session_id).is_some()
    }
    fn record_milestone(&self, slug: &str, id: &str, text: &str, landed: &str) -> Result<(), String> {
        match self.families.get() {
            Some(f) => f.record_milestone(slug, id, text, landed),
            None => Err(super::hooks::NOT_YET.to_string()),
        }
    }
}

/// R11b's squad cards on tickets (`team::store::TicketCards`): a squad saved from a ticket chat's card marks it.
pub struct SquadCards {
    pub tickets: Arc<Tickets>,
}

impl crate::team::store::TicketCards for SquadCards {
    fn exists(&self, slug: &str, id: &str) -> bool {
        self.tickets.get(slug, id).is_some()
    }
    fn mark_saved(&self, slug: &str, id: &str, uuid: &str, state: Value) -> Result<(), String> {
        self.tickets.set_entry(slug, id, "squadCards", uuid, state).map(|_| ()).map_err(|(_, e)| e)
    }
}

#[cfg(test)]
mod merged_pr_tests {
    use super::*;
    use crate::core::{Core, Services};
    use crate::families::Families;
    use crate::git::ops::BoardOps;
    use serde_json::json;

    struct B {
        _d: tempfile::TempDir,
        core: Arc<Core>,
        fam: Arc<Families>,
        ops: TicketOps,
    }

    fn board() -> B {
        board_with(Services::stand_ins())
    }

    fn board_with(services: Services) -> B {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
        let profile = json!({ "name": "B", "slug": "b", "path": d.path().join("project"), "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" });
        std::fs::write(d.path().join("profiles/b/profile.json"), profile.to_string()).unwrap();
        let core = Core::new(d.path(), services);
        let fam = Families::new(core.tickets.clone(), core.reads.clone());
        let ops = TicketOps { tickets: core.tickets.clone(), families: std::sync::OnceLock::new(), runs: std::sync::OnceLock::new() };
        let _ = ops.families.set(fam.clone());
        B { _d: d, core, fam, ops }
    }

    fn ticket(b: &B, fields: Value) -> String {
        let mut m = Map::new();
        m.insert("title".into(), "Customer enquiry".into());
        m.insert("body".into(), "".into());
        let id = b.core.tickets.create("b", m).unwrap().id.clone();
        b.core.tickets.patch("b", &id, fields.as_object().unwrap().clone()).unwrap();
        id
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn session_owners_are_every_ticket_that_recorded_the_session() {
        let b = board();
        let done = "2026-11-20T10:00:00.000Z";
        let old = ticket(&b, json!({ "status": "done", "sessionId": "s1", "earlierSessions": [{ "sessionId": "s0", "endedAt": done }], "guests": { "codex": { "sessionId": "g1" } } }));
        b.core.tickets.patch("b", &old, json!({ "doneAt": done }).as_object().unwrap().clone()).unwrap();
        let open = ticket(&b, json!({ "status": "review", "sessionId": "s2", "earlierSessions": [{ "sessionId": "s1", "copied": true }] }));
        let ask = |ids: &[&str]| b.ops.session_owners(&ids.iter().map(|x| x.to_string()).collect());
        let since = ckanban_core::time::parse_date(done);
        for s in ["s0", "g1"] {
            let got = ask(&[s]);
            assert_eq!((got.len(), got[0].ticket.as_deref(), got[0].done_at), (1, Some(old.as_str()), since), "{s}");
        }
        let mut both: Vec<_> = ask(&["s1"]).into_iter().map(|o| (o.ticket.unwrap(), o.done_at)).collect();
        both.sort_by(|a, b| a.0.cmp(&b.0));
        let mut want = vec![(old.clone(), since), (open.clone(), None)];
        want.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(both.iter().map(|x| &x.0).collect::<Vec<_>>(), want.iter().map(|x| &x.0).collect::<Vec<_>>());
        assert!(want.iter().all(|w| both.contains(w)));
        assert!(ask(&["unknown"]).is_empty());
        // A ticket file that can't be read: what it names is kept.
        let dir = b.core.tickets.root().join("profiles/b/tickets/t_20261120_brkn");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("ticket.md"), "---\nid: t_20261120_brkn\ntitle: [\nsessionId: s0\n---\n").unwrap();
        b.core.index.refresh("b");
        assert_eq!(ask(&["s0"]).iter().map(|o| o.done_at).collect::<Vec<_>>().iter().filter(|x| x.is_none()).count(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
        b.core.index.refresh("b");
        // A Done ticket that still waits for its follow-up isn't finished.
        b.core.tickets.patch("b", &old, json!({ "followUp": { "dueAt": "2027-01-01T00:00:00.000Z", "note": "check" } }).as_object().unwrap().clone()).unwrap();
        assert_eq!(ask(&["s0"])[0].done_at, None);
    }

    /// The board with its meetings and quick chats wired in.
    fn with_meetings_and_chats(b: &B) {
        let root = b.core.tickets.root().to_path_buf();
        let team = Arc::new(crate::team::Team::new(&root));
        let opts = crate::quickchat::QuickChatOptions::from_env();
        b.core.tickets.set_hooks(Arc::new(Wired {
            git: None,
            families: None,
            browsers: None,
            huddles: Some(crate::huddles::Huddles::new(&root, team)),
            chats: Some(crate::quickchat::QuickChats::new(&root, b.core.bus.clone(), opts)),
            root,
            runs: None,
            schedules: None,
            helper: Default::default(),
        }));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn meetings_and_chats_own_their_sessions_too() {
        let b = board();
        let id = ticket(&b, json!({ "status": "done", "sessionId": "s1" }));
        let dir = b.core.tickets.root().join("profiles/b");
        std::fs::create_dir_all(dir.join("huddles")).unwrap();
        std::fs::create_dir_all(dir.join("chats")).unwrap();
        for (hid, host, sid) in [("h_aaaaaaaa", id.as_str(), "helper"), ("h_bbbbbbbb", "t_20260101_gone", "lost")] {
            let h = json!({ "id": hid, "status": "closed", "hostTicket": host, "createdAt": "2026-11-20T10:00:00.000Z", "participants": [{ "kind": "agent", "handle": "r", "sessionId": sid, "pastSessionIds": [format!("{sid}-0")] }] });
            std::fs::write(dir.join(format!("huddles/{hid}.json")), h.to_string()).unwrap();
        }
        let c = json!({ "id": "abcd1234", "sessionId": "s1", "createdAt": "2026-11-20T10:00:00.000Z", "updatedAt": "2026-11-20T10:00:00.000Z" });
        std::fs::write(dir.join("chats/abcd1234.json"), c.to_string()).unwrap();
        with_meetings_and_chats(&b);
        let ask = |s: &str| b.ops.session_owners(&[s.to_string()].into()).into_iter().map(|o| (o.ticket, o.done_at.is_some())).collect::<Vec<_>>();
        assert_eq!(ask("helper"), [(Some(id.clone()), true)]);
        assert_eq!(ask("helper-0"), [(Some(id.clone()), true)]);
        assert_eq!(ask("lost"), [(None, false)]);
        // The chat has the ticket's session too: not the ticket's alone.
        assert_eq!(ask("s1"), [(Some(id), true), (None, false)]);
    }

    /// What the clean-up of finished tickets' working files would remove, without removing anything. The data folder
    /// must be a copy (tickets, huddles, chats); each decision is a line in its `rust-board-dryrun.log`:
    /// `CKANBAN_WORK_FILES_DATA=<copy> CKANBAN_CLAUDE_TEMP_ROOT=/private/tmp/claude-<uid> cargo test -p ckanban-board list_work_files -- --ignored --nocapture`
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "reads the folders named in its settings"]
    async fn list_work_files() {
        let root = PathBuf::from(std::env::var("CKANBAN_WORK_FILES_DATA").unwrap());
        let core = Core::new(&root, Services::stand_ins());
        let ops = TicketOps { tickets: core.tickets.clone(), families: Default::default(), runs: Default::default() };
        let b = B { _d: tempfile::tempdir().unwrap(), fam: Families::new(core.tickets.clone(), core.reads.clone()), core, ops };
        with_meetings_and_chats(&b);
        let ops = TicketOps { tickets: b.core.tickets.clone(), families: Default::default(), runs: Default::default() };
        let git = Git::new(&root, Arc::new(ops));
        for (name, wait) in [("hourly", crate::git::work_files::BULKY_AFTER_MS), ("Free up space", 0.0)] {
            let at = std::time::Instant::now();
            let r = git.clear_work_files(wait, None, false).await;
            let bytes: f64 = r.decisions.iter().filter_map(|d| d["bytes"].as_f64()).sum();
            println!("{name}: {} tickets, {:.2} GB, {:?}", r.tickets.len(), bytes / 1e9, at.elapsed());
        }
    }

    fn status(b: &B, id: &str) -> String {
        b.core.tickets.get("b", id).unwrap().status.clone()
    }

    fn merged_said(b: &B, id: &str) -> usize {
        b.ops.comments("b", id).iter().filter(|c| c["author"] == "ai" && c["text"] == "PR merged.").count()
    }

    async fn poll(b: &B, id: &str) {
        crate::git::pr::check_pr(&b.ops, "b", id, |_| Box::pin(async { Some("MERGED".to_string()) })).await;
    }

    const ENDED: &str = "2026-11-27T10:00:00.000Z";

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_merged_pr_keeps_a_ticket_that_asks_in_review_until_the_ask_closes() {
        let b = board();
        let id = ticket(&b, json!({ "status": "review", "outcome": "needs_input", "prUrl": "u1", "closeOnMerge": true, "runEndedAt": ENDED }));
        assert!(b.fam.holds_review("b", &id));
        poll(&b, &id).await;
        poll(&b, &id).await;
        assert_eq!(status(&b, &id), "review");
        assert_eq!(merged_said(&b, &id), 1);
        // The user closed the question: the next poll moves it to Done, without a second "PR merged.".
        b.core.tickets.patch("b", &id, json!({ "closedForms": { "f1": { "run": ENDED } } }).as_object().unwrap().clone()).unwrap();
        assert!(!b.fam.holds_review("b", &id));
        poll(&b, &id).await;
        assert_eq!(status(&b, &id), "done");
        assert_eq!(merged_said(&b, &id), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_merged_pr_waits_for_a_blocked_or_failed_run_and_frees_once_answered() {
        let b = board();
        for outcome in ["blocked", "failed"] {
            let id = ticket(&b, json!({ "status": "review", "outcome": outcome, "prUrl": "u1", "closeOnMerge": true }));
            poll(&b, &id).await;
            assert_eq!(status(&b, &id), "review", "outcome {outcome}");
        }
        // Answered in chat: the next run ended done.
        let id = ticket(&b, json!({ "status": "review", "outcome": "needs_input", "prUrl": "u1", "closeOnMerge": true }));
        poll(&b, &id).await;
        assert_eq!(status(&b, &id), "review");
        b.core.tickets.patch("b", &id, json!({ "outcome": "done" }).as_object().unwrap().clone()).unwrap();
        poll(&b, &id).await;
        assert_eq!(status(&b, &id), "done");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_merged_pr_moves_a_ticket_with_nothing_pending_to_done() {
        let b = board();
        let id = ticket(&b, json!({ "status": "review", "outcome": "done", "prUrl": "u1", "closeOnMerge": true }));
        assert!(!b.fam.holds_review("b", &id));
        poll(&b, &id).await;
        assert_eq!(status(&b, &id), "done");
        assert_eq!(merged_said(&b, &id), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_merged_pr_never_closes_a_tracked_ticket_or_one_with_a_follow_up() {
        let b = board();
        let tracking = json!({ "on": true, "since": ENDED });
        let follow_up = json!({ "dueAt": "2026-12-27T01:00:00.000Z", "note": "Ask the customer", "cancelOnReply": true, "setAt": ENDED });
        let mut missed = follow_up.clone();
        missed["missedAt"] = json!(ENDED);
        for (what, fields) in [
            ("tracked, with an open question", json!({ "outcome": "needs_input", "tracking": tracking })),
            ("tracked", json!({ "outcome": "done", "tracking": tracking })),
            ("a follow-up to come", json!({ "outcome": "done", "followUp": follow_up })),
            ("a missed follow-up", json!({ "outcome": "done", "followUp": missed })),
            ("all of it", json!({ "outcome": "needs_input", "tracking": tracking, "followUp": follow_up })),
        ] {
            let id = ticket(&b, json!({ "status": "review", "prUrl": "u1", "runEndedAt": ENDED, "closeOnMerge": true }));
            b.core.tickets.patch("b", &id, fields.as_object().unwrap().clone()).unwrap();
            for _ in 0..3 {
                poll(&b, &id).await;
            }
            assert_eq!(status(&b, &id), "review", "{what}");
            assert_eq!(merged_said(&b, &id), 1, "{what}");
        }
    }

    /// Every ticket has a run going while the switch is on.
    struct Going(std::sync::atomic::AtomicBool);
    impl crate::api::RunControl for Going {
        fn is_running(&self, _: &str, _: &str) -> bool {
            self.0.load(std::sync::atomic::Ordering::SeqCst)
        }
        fn running_key(&self, _: &str, _: &str) -> Option<String> {
            None
        }
        fn holds_slot(&self, _: &str, _: &str) -> bool {
            false
        }
        fn start(&self, _: &str, _: &str) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn stop(&self, _: &str, _: &str) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn chat(&self, _: &str, _: &str, _: &str) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn active_work(&self) -> Vec<String> {
            Vec::new()
        }
        fn busy_boards(&self) -> Vec<String> {
            Vec::new()
        }
        fn running_tickets(&self) -> Vec<(String, String)> {
            Vec::new()
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_merged_pr_leaves_a_ticket_while_its_ai_works_and_the_replys_end_decides() {
        for (outcome, ends_in) in [("done", "done"), ("needs_input", "review")] {
            let going = Arc::new(Going(true.into()));
            let b = board_with(Services { runs: going.clone(), ..Services::stand_ins() });
            // The run before this reply ended done: nothing else holds the card.
            let id = ticket(&b, json!({ "status": "review", "outcome": "done", "prUrl": "u1", "closeOnMerge": true }));
            for _ in 0..3 {
                poll(&b, &id).await;
            }
            assert_eq!(status(&b, &id), "review");
            assert_eq!(merged_said(&b, &id), 1);
            b.core.tickets.patch("b", &id, json!({ "outcome": outcome, "runEndedAt": ENDED }).as_object().unwrap().clone()).unwrap();
            going.0.store(false, std::sync::atomic::Ordering::SeqCst);
            poll(&b, &id).await;
            assert_eq!(status(&b, &id), ends_in, "the reply ended {outcome}");
            assert_eq!(merged_said(&b, &id), 1);
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_merged_pr_leaves_a_ticket_whose_reply_is_about_to_start() {
        let b = board();
        let msg = |state: &str| json!([{ "id": "m1", "text": "Add the column", "at": ENDED, "state": state }]);
        for (what, about_to_start) in [
            ("waits for the folder", json!({ "queued": msg("queued"), "slotWait": { "at": ENDED, "from": { "status": "review", "outcome": "done" } } })),
            ("waits for the board's restart", json!({ "queued": msg("queued") })),
            ("waits for a resting teammate", json!({ "queued": msg("held") })),
            ("a reply the restart cut off", json!({ "interrupted": { "at": ENDED, "mode": "refine" } })),
            ("waits for the usage limit to reset", json!({ "outcome": "limit", "limit": { "resetAt": "2026-11-27T12:00:00.000Z", "auto": true, "at": ENDED, "message": "limit" } })),
        ] {
            let id = ticket(&b, json!({ "status": "review", "outcome": "done", "prUrl": "u1", "closeOnMerge": true }));
            b.core.tickets.patch("b", &id, about_to_start.as_object().unwrap().clone()).unwrap();
            poll(&b, &id).await;
            poll(&b, &id).await;
            let t = b.core.tickets.get("b", &id).unwrap();
            assert_eq!(t.status, "review", "{what}");
            assert_eq!(t.get("queued"), about_to_start.get("queued"), "{what}");
            assert_eq!(t.get("limit").filter(|l| !l.is_null()), about_to_start.get("limit"), "{what}");
            assert_eq!(merged_said(&b, &id), 1, "{what}");
            // Read and answered: the next poll moves it.
            b.core.tickets.patch("b", &id, json!({ "queued": [], "slotWait": null, "interrupted": null, "limit": null, "outcome": "done" }).as_object().unwrap().clone()).unwrap();
            poll(&b, &id).await;
            assert_eq!(status(&b, &id), "done", "{what}");
        }
        // A message that waits for the user to send it again doesn't hold the card.
        let id = ticket(&b, json!({ "status": "review", "outcome": "done", "prUrl": "u1", "closeOnMerge": true, "queued": msg("unsent") }));
        poll(&b, &id).await;
        assert_eq!(status(&b, &id), "done");
        // At the usage limit, with the automatic continue off or used up the user continues it; after a continued reply
        // that asks something, the question holds the card.
        for (auto, capped) in [(false, false), (false, true), (true, false)] {
            let limit = json!({ "resetAt": ENDED, "auto": auto, "capped": capped, "at": ENDED, "message": "limit" });
            let id = ticket(&b, json!({ "status": "review", "outcome": "limit", "prUrl": "u1", "closeOnMerge": true, "limit": limit }));
            poll(&b, &id).await;
            poll(&b, &id).await;
            let t = b.core.tickets.get("b", &id).unwrap();
            assert_eq!((t.status.as_str(), t.get("limit")), ("review", Some(&limit)), "auto {auto}, capped {capped}");
            b.core.tickets.patch("b", &id, json!({ "outcome": "needs_input", "limit": null, "runEndedAt": ENDED }).as_object().unwrap().clone()).unwrap();
            poll(&b, &id).await;
            assert_eq!((status(&b, &id).as_str(), merged_said(&b, &id)), ("review", 1), "auto {auto}, capped {capped}");
        }
    }

    fn moved(b: &B, id: &str, to: &str, by_user: bool) {
        // `update` runs the board's hooks with `block`, as a route on the blocking pool does.
        tokio::task::block_in_place(|| b.core.tickets.update("b", id, json!({ "status": to }).as_object().unwrap(), by_user).unwrap());
    }

    fn held(b: &B, id: &str) -> bool {
        b.core.tickets.get("b", id).unwrap().is(crate::git::pr::USER_HELD_REVIEW)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_merged_pr_leaves_a_card_the_user_moved_to_review_until_it_leaves_review() {
        let b = board();
        let id = ticket(&b, json!({ "status": "done", "outcome": "done", "prUrl": "u1", "closeOnMerge": true }));
        moved(&b, &id, "review", true);
        assert!(held(&b, &id));
        assert!(b.fam.holds_review("b", &id));
        for _ in 0..3 {
            poll(&b, &id).await;
        }
        assert_eq!(status(&b, &id), "review");
        // The user moves it on: the hold goes, and a run that later brings it back to Review doesn't set it again.
        moved(&b, &id, "done", true);
        assert!(!held(&b, &id));
        moved(&b, &id, "review", false);
        assert!(!held(&b, &id));
        poll(&b, &id).await;
        assert_eq!(status(&b, &id), "done");
        // A chat follow-up runs (In progress) and ends back in Review: still held, so the merged PR leaves it there.
        moved(&b, &id, "review", true);
        b.core.tickets.patch("b", &id, json!({ "status": "in_progress" }).as_object().unwrap().clone()).unwrap();
        b.core.tickets.patch("b", &id, json!({ "status": "review" }).as_object().unwrap().clone()).unwrap();
        assert!(held(&b, &id));
        poll(&b, &id).await;
        assert_eq!(status(&b, &id), "review");
        // Moved to Done by a plain write (not the user's route) ends the hold too.
        b.core.tickets.patch("b", &id, json!({ "status": "done" }).as_object().unwrap().clone()).unwrap();
        assert!(!held(&b, &id));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_new_pr_ends_the_users_hold_so_its_merge_closes_the_card() {
        let b = board();
        let id = ticket(&b, json!({ "status": "done", "outcome": "done", "prUrl": "u1", "closeOnMerge": true }));
        moved(&b, &id, "review", true);
        poll(&b, &id).await;
        assert_eq!(status(&b, &id), "review");
        let now = Value::Object(b.core.tickets.get("b", &id).unwrap().json.clone());
        b.core.tickets.patch("b", &id, crate::git::pr::add_prs(&now, &["u2".into()])).unwrap();
        assert!(!held(&b, &id));
        // The yes was about the PR before it.
        poll(&b, &id).await;
        assert_eq!(status(&b, &id), "review");
        b.core.tickets.patch("b", &id, json!({ "closeOnMerge": true }).as_object().unwrap().clone()).unwrap();
        poll(&b, &id).await;
        assert_eq!(status(&b, &id), "done");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_task_that_failed_or_asks_is_held_too_and_alerts_stay_quiet() {
        let b = board();
        for fields in [json!({ "outcome": "failed" }), json!({ "outcome": "needs_input" })] {
            let id = ticket(&b, json!({ "status": "review", "prUrl": "u1", "closeOnMerge": true, "tool": true }));
            b.core.tickets.patch("b", &id, fields.as_object().unwrap().clone()).unwrap();
            poll(&b, &id).await;
            assert_eq!(status(&b, &id), "review", "{fields}");
        }
        // Tracking only still keeps an open question out of "Need me".
        let id = ticket(&b, json!({ "status": "review", "outcome": "needs_input", "tracking": { "on": true, "since": ENDED } }));
        let list = b.core.tickets.list("b");
        assert!(!b.fam.waits_on_user("b", &list, list.get(&id).unwrap()));
        assert!(b.fam.holds_review("b", &id));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_done_ticket_that_asks_goes_back_to_review() {
        let b = board();
        let id = ticket(&b, json!({ "status": "done", "outcome": "needs_input", "runEndedAt": ENDED }));
        assert!(b.fam.unpark_asking("b", &id));
        assert_eq!(status(&b, &id), "review");
        assert!(b.ops.comments("b", &id).iter().any(|c| c["text"] == "Moved back from Done: it asks you a question."));
        // Once back, nothing more happens.
        assert!(!b.fam.unpark_asking("b", &id));
        // Done tickets that don't ask stay: a closed ask, a plain done, a blocked run.
        let closed = ticket(&b, json!({ "status": "done", "outcome": "needs_input", "runEndedAt": ENDED, "closedForms": { "f": { "run": ENDED } } }));
        let plain = ticket(&b, json!({ "status": "done", "outcome": "done" }));
        let blocked = ticket(&b, json!({ "status": "done", "outcome": "blocked" }));
        for x in [&closed, &plain, &blocked] {
            assert!(!b.fam.unpark_asking("b", x));
            assert_eq!(status(&b, x), "done");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pr_auto_fix_count_is_kept_in_the_ticket_file_and_family_work_is_seen() {
        let b = board();
        let id = ticket(&b, json!({ "status": "review", "prUrl": "u1", "closeOnMerge": true, "main": true }));
        let pr = json!({ "url": "u1", "state": "OPEN", "failing": 1, "head": "c1" });
        assert!(crate::git::pr::auto_fix_due(&b.ops.ticket("b", &id).unwrap(), &pr));
        crate::git::pr::note_sent(&b.ops, "b", &id, "u1", &pr, true, 0.0).unwrap();
        crate::git::pr::note_sent(&b.ops, "b", &id, "u1", &json!({ "url": "u1", "head": "c2" }), true, 0.0).unwrap();
        // A new board over the same folder (a daemon restart) reads the count back from the file.
        let again = Core::new(b._d.path(), Services::stand_ins());
        let t = Value::Object(again.tickets.get("b", &id).unwrap().json.clone());
        assert_eq!(t["prAutoFix"]["tries"], 2);
        assert!(!crate::git::pr::auto_fix_due(&t, &json!({ "url": "u1", "state": "OPEN", "failing": 1, "head": "c3" })));
        // The main ticket's task waiting to start or running counts as its family working.
        assert!(!b.ops.family_working("b", &id));
        let task = ticket(&b, json!({ "status": "ready", "parentId": id, "tool": true }));
        assert!(b.ops.family_working("b", &id));
        b.core.tickets.patch("b", &task, json!({ "status": "done" }).as_object().unwrap().clone()).unwrap();
        assert!(!b.ops.family_working("b", &id));
    }
}
