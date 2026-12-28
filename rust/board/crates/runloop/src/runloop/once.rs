//! `executeOnce` (`src/board/board.ts`): one attempt of a run. Where it works, the prompt, the claude process and
//! its events, then what the card shows when it ends (the result line, a failure, a stop, a usage limit, a
//! passing API error retried once, a lost session started over once, a stall restarted in the same session).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::{Map, Value, json};

use super::board::{ActiveRun, RunError, RunLoop, RunSpend, now_iso, obj, ts};
use super::prompt::{RunBrowsers, comment, follow_up_place, prompt_ticket};
use super::rules;
use super::done_check;
use crate::families::plan::ASKED_IN_WORDS;
use crate::git::landing::Session;
use crate::git::repo::RepoKind;
use crate::index::desk;
use crate::index::ticket::Tk;
use crate::prompts::types::{self as pt, RunRole};
use crate::quickchat::text::{Draft, DraftTracker, localize_attachments};
use crate::runs::activity::summarize_event;
use crate::runs::js;
use crate::runs::result::{RunResult, parse_result};
use crate::provider::{BackgroundTask, OnEvent, OnStall, OnTasks, OnWaiting, Provider, RunHandle, RunOutput, RunWatch, Spend};

/// What `executeOnce` worked out before the process starts (blocking work).
struct Prep {
    prompt: String,
    system_prompt: Option<String>,
    fresh: bool,
    fresh_chat: bool,
    refine: bool,
    quiet: bool,
    run_no: f64,
    /// The first run after the switch to one session, a work run or a chat reply: its `oneSessionStart` mark goes when
    /// the run starts (and comes back if the session never started).
    one_session_start: bool,
    output_dir: PathBuf,
    profile: Map<String, Value>,
    ticket: Arc<Tk>,
    /// The board's artifacts setting is on or the run works on an artifact: Claude Code's artifact tools are switched on.
    artifacts: bool,
    /// The AI this run uses (`RunLoop::run_provider`).
    provider: Arc<dyn Provider>,
    /// The prompt carries a hand-off summary (`handoff.rs`): `handoffPending` goes once the new chat starts.
    handoff: bool,
    /// The prompt carries a lost session's old chat as text: once the new session starts, its `earlierSessions` entry
    /// is marked `carried` (the chat's divider says so).
    carried: bool,
    /// The prompt says that the restart its follow-up waited for happened: that follow-up (`setAt`) is over once the
    /// run starts.
    restart_told: Option<String>,
    /// The prompt holds the whole description: its digest, saved (`descriptionSent`) once the AI has the prompt.
    described: Option<String>,
}

/// Whether a ticket whose session file is missing had a session that started (so it was lost, and the next run
/// carries its chat into a new one): `sessionStarted`, or for a ticket from before that field, a run that ran. Not
/// a fresh chat or session (its file isn't made yet), nor a ticket on a linked folder.
fn lost_candidate(t: &Tk) -> bool {
    let started = match t.get("sessionStarted") {
        None | Some(Value::Null) => t.get("runCount").and_then(Value::as_f64).is_some_and(|n| n > 0.0),
        Some(_) => t.is("sessionStarted"),
    };
    started && !t.is("freshSession") && !t.is("workdir")
}

/// Whether a chat message that starts a fresh session gets the fresh-chat context after it. A raw message (a
/// follow-up, a huddle's or a restart's) is sent as written, except where the context is needed: a ticket seeded from
/// its status, one the board started fresh itself (`freshAuto`), or one continuing a lost session (`carry`: its old chat goes with the first message, whatever it is).
fn fresh_context_for(raw: bool, seeds_from_status: bool, carry: bool) -> bool {
    !raw || seeds_from_status || carry
}

/// The run's state while its process runs (Bun's closure variables).
struct Live {
    live_pass: Option<super::live_pass::LivePass>,
    last_write: f64,
    pending_activity: Option<String>,
    /// A write of `pending_activity` is set for the end of the throttle window (non-Claude runs).
    activity_timer: bool,
    draft: DraftTracker,
    draft_gen: u64,
    draft_timer: bool,
    shows_interrupted: bool,
    /// propose_ticket calls waiting for their result, by tool call id (also the card's id in the chat).
    proposals: std::collections::HashMap<String, Value>,
    /// The AI this run uses.
    provider: Arc<dyn Provider>,
    /// The model its last `system/init` event names, "" before that.
    model: String,
    /// A new conversation's id as the board saved it, until the first event that names the conversation: a provider
    /// that picks its own ids (Codex) gets the real one saved as the ticket's `sessionId` then.
    new_conversation: Option<String>,
    /// The conversation and the digest of the description its prompt holds, until the AI starts on it (`Prep::described`).
    described: Option<(String, String)>,
    /// Where the run's time goes: its tool calls' time by kind (`tool_time.rs`), saved as the ticket's `runTools`.
    tools: super::tool_time::ToolClock,
}

/// A planning turn, or a quiet one on a Backlog or Planning card, that ended normally: the AI works again, so a limit
/// pause left from an earlier turn is over (the drawer's "Paused" banner goes). A quiet turn on a card whose work run
/// was paused keeps it: that work still waits for its continue.
pub(super) fn clears_stale_limit(outcome: Option<&str>, status: &str, refine: bool) -> bool {
    outcome == Some("limit") && (refine || matches!(status, "backlog" | "planning"))
}

/// A quiet turn that ended normally on a card whose work run waits at its usage limit with auto-continue on: the AI
/// works again, so the wait's reset moves to now and the limit watcher's next pass sends "continue" (the usual path, with
/// its daily count). None: no such wait, auto-continue off, or the reset already passed.
pub(super) fn continue_now(t: &Map<String, Value>, now_ms: f64) -> Option<Value> {
    if t.get("outcome").and_then(Value::as_str) != Some("limit") {
        return None;
    }
    // A planning card has no work to carry on, unless a message waits there for the AI that just worked.
    let status = t.get("status").and_then(Value::as_str);
    if status == Some("done") || (matches!(status, Some("backlog" | "planning")) && crate::index::desk::held(t) == 0) {
        return None;
    }
    let mut l = t.get("limit")?.as_object()?.clone();
    if !js::truthy(l.get("auto")) {
        return None;
    }
    let due = now_ms - super::limit::CONTINUE_DELAY_MS;
    let reset = l.get("resetAt").and_then(Value::as_str).map(super::followup::iso_ms);
    if reset.is_some_and(|r| r <= due) {
        return None;
    }
    l.insert("resetAt".into(), Value::String(ckanban_core::time::iso(due)));
    Some(Value::Object(l))
}

/// The outcome a chat reply that leaves the card where it was puts back: not a limit pause, as the reply itself worked.
fn outcome_after_reply(before: &Value) -> Value {
    if before.as_str() == Some("limit") { Value::Null } else { before.clone() }
}

/// The longest `why` of `close_question` (UTF-16 units): one line on the folded form, also on a phone.
const MAX_WHY: usize = 200;

/// The AI took its own question back in the run that began at `started` (`take_back_question`): a "needs your answer"
/// this run would put back or leave is settled with it.
fn took_back(t: &Tk, started: &str) -> bool {
    t.get("closedForms").and_then(Value::as_object).is_some_and(|m| {
        m.values().any(|c| c.get("by").and_then(Value::as_str) == Some("ai") && c.get("at").and_then(Value::as_str).is_some_and(|at| at >= started))
    })
}

fn s(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(Value::as_str).map(str::to_string)
}

/// `spentWith`: a run's messages plus its workflows' helper agents.
// Claude-only: Claude Code's Workflow tool writes its helpers' transcripts next to the session; they are priced here.
pub fn spent_with(spend: &Mutex<RunSpend>) -> f64 {
    let mut sp = spend.lock();
    let mut total: f64 = sp.main_order.iter().filter_map(|k| sp.main.get(k)).sum();
    let dirs = sp.workflow_dirs.clone();
    for d in dirs {
        total += crate::provider::claude::history::workflows::workflow_dir_cost(Path::new(&d), &mut sp.files);
    }
    total
}


/// How long a run waits at most for the board browsers' one-time setup after a start (it takes a moment; a board
/// that never runs it goes on after this).
pub const BROWSERS_READY_WAIT: std::time::Duration = std::time::Duration::from_secs(60);

impl RunLoop {
    /// `executeOnce`. healed: the one retry in a new session after Claude couldn't find the old one. resume: the
    /// board continues this run's own work in its session with this text as the whole prompt.
    pub(super) fn execute_once(self: Arc<Self>, run: Arc<ActiveRun>, healed: bool, resume_text: Option<String>) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            let (slug, id) = (run.slug.clone(), run.id.clone());
            let started_at = now_iso();
            let session = match self.git.ensure_session(&slug, &id).await {
                Ok(s) => s,
                Err(msg) => {
                    let me = self.clone();
                    let r = run.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        let fetch = msg.starts_with(crate::git::repo::UNREACHABLE);
                        // A schedule's first start tries again by itself for a while.
                        if fetch && me.wait_for_online(&r, &msg) {
                            return;
                        }
                        let mut p = obj(json!({ "outcome": if fetch { "blocked" } else { "failed" }, "error": msg, "lastActivity": null }));
                        if r.chat().is_some_and(|c| c.refine()) {
                            p.insert("refineStarted".into(), Value::Bool(false));
                            // No conversation began: the AI saved when Planning started isn't fixed yet (after a
                            // hand-off it is: the earlier chats would otherwise read as Claude's).
                            if me.get(&r.slug, &r.id).is_some_and(|t| !t.is("sessionStarted") && !t.get("earlierSessions").and_then(Value::as_array).is_some_and(|a| !a.is_empty())) {
                                p.insert("conversationProvider".into(), Value::Null);
                            }
                        }
                        me.end_early(&r, &format!("Could not start: {msg}"), p);
                    })
                    .await;
                    return;
                }
            };
            if self.shutting_down() {
                return;
            }
            // A schedule's ticket has its copy of the project now: nothing waits for the online copy any more.
            if self.get(&slug, &id).is_some_and(|t| !desk::leave_online(&t.json).is_empty()) {
                let (me, r) = (self.clone(), run.clone());
                let _ = tokio::task::spawn_blocking(move || me.reached_online(&r)).await;
            }
            // The AI of this run: the ticket's (fixed once it has a conversation). One the board doesn't have yet
            // ends the run with plain words.
            let me = self.clone();
            let (s2, i2) = (slug.clone(), id.clone());
            let provider = match tokio::task::spawn_blocking(move || me.run_provider(&s2, &i2)).await {
                Ok(Ok(p)) => p,
                Ok(Err(msg)) => {
                    self.blocking_end(&run, msg.clone(), obj(json!({ "outcome": "failed", "error": msg, "lastActivity": null }))).await;
                    return;
                }
                Err(_) => return,
            };
            // A run log compressed while the ticket sat in Done comes back first.
            let log = self.tickets.ticket_dir(&slug, &id).join("activity.jsonl");
            if let Err(e) = crate::runs::run_log::restore_log(&log).await {
                let full = e.raw_os_error() == Some(libc::ENOSPC);
                let msg = if full {
                    "Could not start: the Mac's disk is too full to bring back this ticket's old run log. Free some space, then send the message again.".to_string()
                } else {
                    format!("Could not start: this ticket's old run log could not be brought back ({e}). It is kept as it was; try again.")
                };
                self.blocking_end(&run, msg.clone(), obj(json!({ "outcome": "failed", "error": msg, "lastActivity": null }))).await;
                return;
            }
            // The AI's file for a session that already started is gone (Claude Code deletes old ones): continue in a
            // new session that carries the old chat as text, before trying a resume that can only fail.
            let mut session = session;
            if !session.existed {
                let me = self.clone();
                let (s2, i2, pid) = (slug.clone(), id.clone(), provider.id().to_string());
                let lost = tokio::task::spawn_blocking(move || {
                    let t = me.get(&s2, &i2)?;
                    if !lost_candidate(&t) {
                        return None;
                    }
                    me.continue_lost(&s2, &t, crate::provider::provider_name(&pid)).ok().and_then(|t| ts(&t, "sessionId").map(str::to_string))
                })
                .await
                .ok()
                .flatten();
                if let Some(sid) = lost {
                    session.session_id = sid;
                }
            }
            let (stop, chat) = {
                let st = run.st.lock();
                (st.stop_requested, st.chat.clone())
            };
            // Unattended runs refuse to share a session with an open terminal; chat messages are the user's call.
            if session.existed && !stop && chat.is_none() {
                let t0 = self.get(&slug, &id);
                let workdir = t0.as_ref().and_then(|t| ts(t, "workdir"));
                if provider.open_elsewhere(&session.session_id, workdir).await {
                    let msg = rules::SESSION_OPEN_MSG.to_string();
                    self.blocking_end(&run, msg.clone(), obj(json!({ "outcome": "blocked", "error": msg, "lastActivity": null }))).await;
                    return;
                }
            }
            if stop {
                self.blocking_end(&run, "Run stopped by user.".into(), obj(json!({ "outcome": "stopped", "lastActivity": null }))).await;
                return;
            }
            // The board browsers' one-time setup (default, own-Chrome opt-in) is done before the run's picks are read.
            if let Some(b) = &self.browsers {
                b.board_browsers.wait_ready(BROWSERS_READY_WAIT).await;
            }
            let me = self.clone();
            let r = run.clone();
            let sess = session.clone();
            let rt = resume_text.clone();
            let pv = provider.clone();
            let prep = match tokio::task::spawn_blocking(move || me.prepare(&r, &sess, rt.as_deref(), pv)).await {
                Ok(Some(p)) => p,
                _ => return,
            };
            let lease = RunLoop::key(&slug, &id);
            let browsers: Option<RunBrowsers> = if self.browsers.is_some() { Some(self.provider_browsers(&slug, &id, &lease, &prep.output_dir, prep.provider.id()).await) } else { None };
            if run.st.lock().stop_requested || self.shutting_down() {
                if !self.shutting_down() {
                    self.blocking_end(&run, "Run stopped by user.".into(), obj(json!({ "outcome": "stopped", "lastActivity": null }))).await;
                }
                return;
            }
            // A run editing a folder without version history in place: a snapshot first, so it can be undone.
            let undo = if self.shutting_down() { None } else { self.undo_begin(&slug, &id, prep.run_no, session.in_place, session.repo, prep.refine).await };
            // Where this turn began, for a chat guest that asks what the ticket's AI changed in it (`guest.rs`): the time,
            // and in a folder with version history its HEAD (one cheap look; nothing more in a plain folder).
            let head = if matches!(session.repo, RepoKind::Plain) {
                None
            } else {
                let r = crate::git::cmd::run(&["git", "rev-parse", "HEAD"], &session.dir, &[], Some(std::time::Duration::from_secs(15))).await;
                r.ok().then(|| r.out().to_string()).filter(|h| !h.is_empty())
            };
            {
                let mut st = run.st.lock();
                st.turn_started_ms = self.now();
                st.head_at_start = head;
            }
            // A board with a done check: how the folder looks now, to tell afterwards whether this run changed it.
            let check_mark = if done_check::command(&prep.profile).is_some() { Some(done_check::mark(&session.dir).await) } else { None };
            // A main ticket with tasks: its tasks merge into its copy while it runs, so only its own edits count (a
            // main ticket that only coordinates is never checked).
            let own_edits_only = run.no_edit && !self.tickets.tool_tickets(&slug, &id).is_empty();
            // A run that may change files: the ticket's size to review is measured at its end.
            let measure = self.get(&slug, &id).is_some_and(|t| crate::prompts::rules::run_changes_files(false, t.tool, prep.refine));
            let me = self.clone();
            let r = run.clone();
            let sess = session.clone();
            let resumed = resume_text.is_some();
            let launched = tokio::task::spawn_blocking(move || me.launch(&r, &sess, prep, browsers, resumed)).await;
            let Ok(Some((handle, live, spend, prep))) = launched else {
                if let Some(u) = undo {
                    self.undo_drop(u).await;
                }
                return;
            };
            let out = handle.wait().await;
            // Its pass ends with its process: callbacks of the run may still hold `live` for a moment.
            live.lock().live_pass = None;
            // Recorded even when the daemon is stopping: what the run changed so far can still be undone.
            if let Some(u) = undo {
                self.undo_end(u, &out.events).await;
            }
            let changed = match &check_mark {
                // Version history tells exactly what changed; a plain folder also trusts Claude's edit tools.
                Some(_) if own_edits_only => done_check::edited_in(&out.events),
                Some(m @ done_check::Mark::Git(_)) => done_check::changed(&session.dir, m).await,
                Some(m) => done_check::edited_in(&out.events) || done_check::changed(&session.dir, m).await,
                None => false,
            };
            run.st.lock().check_changed = changed;
            if measure && !self.shutting_down() {
                self.measure_review_size(&slug, &id, session.in_place, session.repo).await;
            }
            let me = self.clone();
            let r = run.clone();
            let out2 = out.clone();
            let handle2 = handle.clone();
            let next = tokio::task::spawn_blocking(move || {
                me.finish(&r, &session, prep, &out2, &handle2, live, spend, &started_at, healed, resume_text.as_deref())
            })
            .await;
            match next {
                Ok(Next::Done) | Err(_) => {}
                Ok(Next::Again(text)) => self.execute_once(run, healed, Some(text)).await,
                Ok(Next::Healed) => self.execute_once(run, true, None).await,
                Ok(Next::Check(end)) => {
                    if let Some(text) = self.done_check(&run, *end).await {
                        self.execute_once(run, healed, Some(text)).await
                    }
                }
                Ok(Next::Retry(delay)) => {
                    tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                    if self.shutting_down() {
                        return;
                    }
                    if run.st.lock().stop_requested {
                        let me = self.clone();
                        let r = run.clone();
                        let _ = tokio::task::spawn_blocking(move || {
                            let mut p = obj(json!({ "stalled": null, "outcome": "stopped", "error": null, "lastActivity": null }));
                            p.extend(me.drop_auto_wait(&r.slug, &r.id));
                            me.end_early(&r, "Run stopped by user.", p);
                        })
                        .await;
                        return;
                    }
                    self.execute_once(run, healed, Some(crate::runs::retry::RETRY_TEXT.into())).await
                }
            }
        })
    }

    /// Runs the board's done check after a run said done, then ends the card as the run said (pass), resumes Claude
    /// with the failure (Some(prompt)), or hands the ticket back to the user after `TRIES` failures.
    async fn done_check(self: &Arc<Self>, run: &Arc<ActiveRun>, end: CheckEnd) -> Option<String> {
        let (slug, id) = (run.slug.clone(), run.id.clone());
        let abort = Arc::new(tokio::sync::Notify::new());
        let stop_first = {
            let mut st = run.st.lock();
            st.check_abort = Some(abort.clone());
            st.stop_requested
        };
        let started = now_iso();
        let try_no = {
            let me = self.clone();
            let (s, i, cmd, at) = (slug.clone(), id.clone(), end.command.clone(), started.clone());
            tokio::task::spawn_blocking(move || {
                let list = me.get(&s, &i).map(|t| done_check::entries(&t.json)).unwrap_or_default();
                let n = done_check::failed_in_round(&list) + 1;
                let e = json!({ "at": at, "startedAt": at, "state": "running", "command": cmd, "try": n });
                me.patch_quiet(&s, &i, obj(json!({ "doneChecks": done_check::with_entry(list, e), "lastActivity": format!("Checking the work: {cmd}") })));
                n
            })
            .await
            .unwrap_or(1)
        };
        let res = if stop_first {
            None
        } else {
            let ticket = format!("{slug}/{id}");
            Some(crate::git::setup::run_shell(&end.dir, &end.command, crate::git::setup::Limit::Total(done_check::limit()), None, &[("CKANBAN_TICKET", &ticket), ("CKANBAN_DONE_CHECK", "1")], Some(abort)).await)
        };
        run.st.lock().check_abort = None;
        if self.shutting_down() {
            return None;
        }
        let me = self.clone();
        let r = run.clone();
        tokio::task::spawn_blocking(move || me.after_check(&r, end, res, try_no, &started)).await.ok().flatten()
    }

    /// The user's answer when the check came back to them (blocking): Try again resumes the session for one more
    /// round (up to `TRIES` more checks); Mark done anyway ends the ticket as a pass would and logs the skip.
    pub fn done_check_action(&self, slug: &str, id: &str, retry: bool) -> Result<Arc<Tk>, super::board::RunError> {
        let t = self.get(slug, id).ok_or_else(|| super::board::RunError { status: 404, message: format!("ticket {id} not found") })?;
        let list = done_check::entries(&t.json);
        let last = list.iter().rev().find(|e| e.get("state").and_then(Value::as_str) != Some("running")).cloned();
        if last.as_ref().and_then(|e| e.get("state")).and_then(Value::as_str) != Some("gaveUp") {
            return Err(super::board::RunError::conflict("the done check isn't waiting on you"));
        }
        let cmd = last.as_ref().and_then(|e| e.get("command")).and_then(Value::as_str).unwrap_or("").to_string();
        if retry {
            let text = done_check::retry_prompt(&cmd, last.as_ref());
            self.patch(slug, id, obj(json!({ "doneChecks": done_check::with_entry(list, json!({ "at": now_iso(), "state": "retry", "command": cmd })) })))?;
            return self.chat(slug, id, &text, super::types::ChatOptions { writer: super::writer::By::Button.into(), ..Default::default() });
        }
        self.note(slug, id, &format!("Marked done anyway: the done check ({cmd}) was skipped this time."));
        let mut p = obj(json!({
            "outcome": "done", "error": null,
            "doneChecks": done_check::with_entry(list, json!({ "at": now_iso(), "state": "overridden", "command": cmd })),
        }));
        if t.tool {
            p.insert("status".into(), "done".into());
        }
        let t = self.patch(slug, id, p)?;
        self.families.report_to_main(slug, id, "Marked done anyway by the user (the done check was skipped).");
        Ok(t)
    }

    /// What the card does once the done check ended (blocking).
    fn after_check(&self, run: &Arc<ActiveRun>, end: CheckEnd, res: Option<crate::git::setup::ShellResult>, try_no: usize, started: &str) -> Option<String> {
        let (slug, id) = (run.slug.as_str(), run.id.as_str());
        self.wait_for_room(run);
        if self.shutting_down() {
            return None;
        }
        let list = self.get(slug, id).map(|t| done_check::entries(&t.json)).unwrap_or_default();
        let cmd = end.command.clone();
        let stopped = run.st.lock().stop_requested;
        let entry = |state: &str, r: Option<&crate::git::setup::ShellResult>| {
            let mut e = obj(json!({ "at": now_iso(), "startedAt": started, "state": state, "command": cmd, "try": try_no }));
            if let Some(r) = r {
                e.insert("exitCode".into(), r.exit_code.map(Value::from).unwrap_or(Value::Null));
                e.insert("timedOut".into(), Value::Bool(r.timed_out));
                e.insert("output".into(), Value::String(done_check::tail(&r.output)));
                e.insert("durationMs".into(), Value::from(r.duration_ms));
            }
            Value::Object(e)
        };
        let Some(res) = res.filter(|_| !stopped) else {
            self.note(slug, id, "Run stopped by user (during the done check).");
            let mut p = end.base.clone();
            p.extend(obj(json!({ "outcome": "stopped", "error": null, "lastActivity": null, "doneChecks": done_check::with_entry(list, entry("stopped", None)) })));
            p.extend(self.drop_auto_wait(slug, id));
            self.end_patch(slug, id, p);
            return None;
        };
        if res.ok {
            self.note(slug, id, &if try_no > 1 { format!("The done check passed on try {try_no}: {cmd}") } else { format!("The done check passed: {cmd}") });
            self.patch_quiet(slug, id, obj(json!({ "doneChecks": done_check::with_entry(list, entry("passed", Some(&res))), "lastActivity": null })));
            self.end_tail(slug, id, end.base, end.result, false, false, end.chat, end.target, end.urls, &end.summary);
            return None;
        }
        let how = done_check::how(res.exit_code, res.timed_out);
        if try_no < done_check::TRIES {
            self.note(slug, id, &format!("The done check failed (try {try_no} of {}, {how}): {cmd}. Your teammate is fixing it.", done_check::TRIES));
            self.patch_quiet(slug, id, obj(json!({ "doneChecks": done_check::with_entry(list, entry("failed", Some(&res))), "lastActivity": "The check failed, your teammate is fixing it…" })));
            return Some(done_check::failure_prompt(&cmd, try_no, res.exit_code, res.timed_out, &res.output));
        }
        // Back to the user: Review, blocked (the Inbox and alerts take it from there).
        let text = format!("The done check failed {try_no} times ({how}), so the ticket came back to you: {cmd}");
        self.note(slug, id, &text);
        let mut p = end.base.clone();
        if p.get("status").and_then(Value::as_str) == Some("done") {
            p.insert("status".into(), "review".into());
        }
        let mut gave_up = entry("gaveUp", Some(&res));
        // Claude's last word on it (for example: the failures were there before this ticket).
        let note = js::trim(&end.summary);
        if !note.is_empty() && note != "(no output)" {
            gave_up["note"] = Value::String(if js::len16(note) > 600 { format!("{}…", js::head16(note, 599)) } else { note.to_string() });
        }
        p.extend(obj(json!({
            // No `error`: the chat's check card says it all, with Try again and Mark done anyway.
            "outcome": "blocked", "error": null, "lastActivity": null,
            "doneChecks": done_check::with_entry(list, gave_up),
        })));
        if let Some(cur) = self.get(slug, id) {
            p.extend(crate::git::pr::add_prs(&Value::Object(cur.json.clone()), &end.urls));
        }
        says_close(&mut p, end.result.as_ref());
        if self.end_patch(slug, id, p) {
            self.families.report_to_main(slug, id, &text);
        }
        None
    }

    /// A run that ends before its process: a comment and the card's end.
    async fn blocking_end(self: &Arc<Self>, run: &Arc<ActiveRun>, comment: String, extra: Map<String, Value>) {
        let me = self.clone();
        let r = run.clone();
        let _ = tokio::task::spawn_blocking(move || me.end_early(&r, &comment, extra)).await;
    }

    /// `dropAutoWait`: a stopped ticket no longer waits for an auto-huddle slot.
    pub(super) fn drop_auto_wait(&self, slug: &str, id: &str) -> Map<String, Value> {
        let waiting = self.get(slug, id).and_then(|t| t.get("autoHuddle").and_then(|a| a.get("state")).and_then(Value::as_str).map(|s| s == "waiting")).unwrap_or(false);
        if waiting { obj(json!({ "autoHuddle": null })) } else { Map::new() }
    }

    /// The prompt and what the run needs (blocking): Bun's `executeOnce` from the ticket read to the notes.
    fn prepare(&self, run: &Arc<ActiveRun>, session: &Session, resume_text: Option<&str>, provider: Arc<dyn Provider>) -> Option<Prep> {
        let (slug, id) = (run.slug.as_str(), run.id.as_str());
        let t = self.run_ticket(run)?;
        let chat = run.chat();
        let resume = if session.existed { resume_text.map(str::to_string) } else { None };
        let refine = chat.as_ref().is_some_and(|c| c.refine());
        let quiet = chat.as_ref().is_some_and(|c| c.quiet);
        let profile = self.profile(slug)?;
        let run_count = t.get("runCount").and_then(Value::as_f64).unwrap_or(0.0);
        let run_no = run_count + 1.0;
        let last_run = ts(&t, "lastRunAt").map(str::to_string);
        let new_comments: Vec<Value> = self
            .comments(slug, id)
            .into_iter()
            .filter(|c| (s(c, "author").as_deref() == Some("user") || js::truthy(c.get("from"))) && last_run.as_ref().is_none_or(|l| s(c, "at").is_some_and(|a| a > *l)))
            .collect();
        let output_dir = self.outputs_dir(slug, id);
        let out_s = output_dir.to_string_lossy().into_owned();
        // The new AI's first prompt after a hand-off: its summary (capped) and the usual rules, without the fresh-chat
        // note or the fresh prompt's extras (the hand-off keeps `freshSession` so a linked folder's chat starts anew).
        let handoff_summary = if resume.is_none() && !session.existed { self.pending_handoff(slug, &t) } else { None };
        let handoff = handoff_summary.is_some();
        let fresh = t.is("freshSession") && chat.is_none() && !handoff;
        let fresh_chat = t.is("freshSession") && chat.is_some() && !session.existed && !handoff && fresh_context_for(chat.as_ref().is_some_and(|c| c.raw), self.seeds_from_status(slug, &t) || t.is("freshAuto"), t.is("carryChat"));
        // The work's first run after a fresh start from Planning: a first run still gets the first-run prompt (its
        // rules, a main ticket's role), in the new session, with a line on where the planning chat is.
        let planning_fresh = t.is("freshFromPlanning") && t.is("freshSession") && !session.existed && !refine && !handoff;
        // The first work run after a main ticket switched to one session: the plain first-run prompt (where to work,
        // landing, checks), even in the session the main ticket already used.
        let one_session_mark = t.is("oneSessionStart") && !t.main && !refine && !quiet;
        let one_session_start = one_session_mark && chat.is_none();
        // A chat reply comes first instead (the user typed while it waited): it hears the same line, with the plain
        // rules for where it works and how it lands (the main ticket's session never got them).
        let one_session_chat = one_session_mark && chat.as_ref().is_some_and(|c| c.act() && c.slash.is_none());
        let fresh_prompt = fresh && !one_session_start && !(planning_fresh && run_count == 0.0);
        let mut texts: Vec<Option<&str>> = vec![Some(&t.body), chat.as_ref().map(|c| c.text.as_str())];
        let comment_texts: Vec<String> = new_comments.iter().filter_map(|c| s(c, "text")).collect();
        texts.extend(comment_texts.iter().map(|c| Some(c.as_str())));
        let artifacts = crate::provider::artifacts_on(Some(&profile)) || crate::prompts::rules::mentions_artifact(&texts);
        let repo = session.repo.as_str();
        let role: Option<RunRole> = self.role_of(slug, &t, repo, session.in_place);
        // "What we did before" goes into a chat's first Planning turn, a fresh session's prompt and a first run.
        let wants_recall = resume.is_none()
            && match &chat {
                Some(c) => !c.raw && refine && !session.existed,
                None => fresh || run_count == 0.0 || !session.existed,
            };
        // A tool ticket that runs unattended reports to its main ticket, not to the user: no chat, no "with you" step.
        let with_user = chat.is_some() || !matches!(&role, Some(RunRole::Tool(r)) if !r.with_you());
        let desk = self.at_desk(slug, &t);
        // A ticket an older version saved with its teammate's instructions on it (`teammatePrompt`) keeps those: the
        // teammate's own page would say them twice, or something else by now.
        let own_words = t.s("teammatePrompt").is_some_and(|p| !p.trim().is_empty())
            && t.s("teammate").is_some_and(|n| !crate::team::memory::personal_id(n))
            && desk.as_ref().and_then(|d| d.row.as_ref()).is_some_and(|r| r.contains_key("botId") && r.get("origin").is_none_or(Value::is_null));
        let seat = desk.map(|s| s.name).or_else(|| t.s("teammate").map(str::to_string));
        let personal = seat.as_deref().filter(|n| !own_words && crate::team::memory::personal_id(n));
        let recall = match (wants_recall, self.recall.get()) {
            (true, Some(f)) => f(slug, &t.json, with_user, provider.id()),
            _ => String::new(),
        };
        // A chat message that starts a new conversation anywhere else (a fresh chat in Review, a hand-off, a tool
        // ticket's chat, whose prompt has no recall): what the teammate remembers goes with it, once. A raw message is
        // sent as written unless it carries the fresh-chat context anyway.
        let chat_memory = match &chat {
            Some(c) if resume.is_none() && !session.existed && (!c.raw || fresh_chat) && (!wants_recall || matches!(&role, Some(RunRole::Tool(_)))) => {
                crate::prompts::chat::memory_block(&crate::team::memory::for_run(&ckanban_core::DataDir::new(self.root.clone()), slug, provider.id(), None, with_user))
            }
            _ => String::new(),
        };
        if !t.is("worktree") && !t.is("branch") && !t.is("workdir") && matches!(session.repo, RepoKind::Plain | RepoKind::Empty) {
            let digests = self.digests.clone();
            let file = self.tickets.ticket_dir(slug, id).join("activity.jsonl");
            self.rt.spawn(async move {
                let _ = digests.get(&file).await;
            });
        }
        let mut pticket = prompt_ticket(&t);
        super::prompt::set_prompt_ai(&mut pticket, &self.root, provider.as_ref());
        pticket.after_review = crate::families::plan::follows_review(&t, &self.tickets.list(slug));
        let comments: Vec<pt::Comment> = new_comments.iter().map(comment).collect();
        let attachments = self.root.join("attachments");
        let home = pt::Home {
            folder: profile.get("path").and_then(Value::as_str).unwrap_or("").into(),
            base_branch: profile.get("baseBranch").and_then(Value::as_str).unwrap_or("").into(),
        };
        // The description as this prompt has it, before its attachments' addresses change. Whether this conversation got
        // another one before: only known when `descriptionSent` is about it (not for older tickets).
        let digest = crate::prompts::chat::description_digest(&t.body);
        let had = session.existed && ts(&t, "descriptionSent").is_some_and(|m| m.starts_with(&crate::prompts::chat::description_mark(&session.session_id, "")));
        pticket.description_changed = had && ts(&t, "descriptionSent") != Some(crate::prompts::chat::description_mark(&session.session_id, &digest).as_str());
        // Whether the prompt holds the whole description and leaves it in the conversation: a Planning message and a fresh
        // chat's context do (a slash command's go into that turn's instructions instead, a task's message has none), and
        // every work prompt but an unchanged "sent back" (below).
        let mut described = resume.is_none()
            && chat.as_ref().is_none_or(|c| c.slash.is_none() && (fresh_chat || (!c.raw && refine && !matches!(&role, Some(RunRole::Tool(_))))));
        let resume_none = resume.is_none();
        let mut prompt = match resume {
            Some(r) => r,
            None => {
                let body = if let Some(c) = chat.as_ref().filter(|c| c.raw) {
                    let mut x = c.text.clone();
                    if fresh_chat && t.is("freshAuto") && !t.is("carryChat") && !self.seeds_from_status(slug, &t) {
                        // The check after a late restart: the ticket and all the rules, so it can also fix and land.
                        let fresh = self.fresh_prompt(slug, &t, &pticket, repo, session.in_place, &out_s, &recall);
                        x.push_str(&format!("\n\n{fresh}\n\n{}", super::rules::LATE_CHECK_LOOKUP));
                    } else if fresh_chat {
                        x.push_str("\n\n");
                        x.push_str(&self.fresh_chat_context(slug, &t));
                    }
                    x
                } else if let Some(c) = &chat {
                    let list = self.tickets.list(slug);
                    let place = if refine && role.is_none() { follow_up_place(&list, &t.id) } else { None };
                    let full = crate::prompts::chat::chat_prompt(&pticket, &c.text, &c.mode, &out_s, artifacts, repo, session.in_place, &recall, role.as_ref(), place.as_ref());
                    // The conversation already has these exact rules from an earlier message: send a short note
                    // instead of them again (`chatRules`; cleared when Claude summarizes the conversation).
                    let brief_ok = session.existed && c.slash.is_none() && !fresh_chat && !one_session_chat && !planning_fresh && !handoff && !matches!(&role, Some(RunRole::Tool(_)));
                    let key = brief_ok.then(|| crate::prompts::chat::chat_rules_key(&session.session_id, &full, &c.text));
                    let mut x = match &key {
                        Some(k) if ts(&t, "chatRules") == Some(k.as_str()) => crate::prompts::chat::chat_brief_prompt(&pticket, &c.text, &c.mode, &out_s),
                        Some(k) => {
                            self.patch_quiet(slug, id, obj(json!({ "chatRules": k })));
                            full
                        }
                        None => full,
                    };
                    // Typed instead of answering the open form: tell Claude the form closed unanswered.
                    if c.user && c.slash.is_none() && !c.text.trim_start().starts_with(super::rules::ANSWER_PREFIX) {
                        x.push_str(&crate::prompts::chat::form_skipped_note(self.open_form(&t).len()));
                    } else if !c.user {
                        x.push_str(&self.form_open_note(slug, &t, &c.text));
                    }
                    // Tracking only: a question it ends with shows no alert. A follow-up's wake breaks through by itself.
                    // After the rules' key is made, so turning tracking on or off never sends the full rules again.
                    if c.slash.is_none() && !c.follow_up {
                        x.push_str(&crate::prompts::chat::tracking_note(crate::index::attention::tracking_quiet(&t)));
                    }
                    // It waited while this AI rested: the work the limit cut off goes on too.
                    if c.after_limit && c.slash.is_none() && session.existed {
                        x.push_str("\n\n");
                        x.push_str(&crate::prompts::chat::after_limit_note());
                    }
                    // The user pressed Skip on the last run's form: say so once (the next run moves runEndedAt on).
                    x.push_str(&crate::prompts::chat::form_closed_note(self.skipped_form(&t)));
                    if !refine && !quiet {
                        let notes: Vec<pt::Comment> = comments.iter().filter(|c| c.is_note()).cloned().collect();
                        x.push_str(&crate::prompts::chat::chat_notes(&notes));
                    }
                    if fresh_chat {
                        x.push_str("\n\n");
                        x.push_str(&self.fresh_chat_context(slug, &t));
                    }
                    x
                } else if fresh_prompt {
                    self.fresh_prompt(slug, &t, &pticket, repo, session.in_place, &out_s, &recall)
                } else if let (Some(RunRole::Tool(r)), true) = (&role, run_count == 0.0 || !session.existed) {
                    crate::prompts::main_role::tool_first_prompt(
                        &pticket,
                        r,
                        &crate::prompts::main_role::ToolContext { comments: Some(comments.clone()), auto_huddles: Some(false), artifacts: Some(artifacts), recall: Some(recall.clone()), scheduled: t.is("scheduleId") },
                    )
                } else if run_count == 0.0 || !session.existed || one_session_start {
                    let linked = t.is("workdir");
                    let cs: Vec<pt::Comment> = if linked || run_count > 0.0 { comments.clone() } else { comments.iter().filter(|c| c.is_note()).cloned().collect() };
                    let main = match &role {
                        Some(RunRole::Main(m)) => Some(m.clone()),
                        _ => None,
                    };
                    let ctx = pt::PromptContext {
                        repo: repo.into(),
                        in_place: Some(session.in_place),
                        home: Some(home.clone()),
                        linked: Some(linked),
                        comments: Some(cs),
                        output_dir: out_s.clone(),
                        schedule: if t.is("scheduleId") { self.schedule_context(slug, &t) } else { None },
                        auto_huddles: Some(false),
                        artifacts: Some(artifacts),
                        recall: Some(recall.clone()),
                        main,
                    };
                    crate::prompts::chat::first_run_prompt(&pticket, &ctx)
                } else {
                    // Nothing known yet (an older ticket, after a rewind or a hand-off): noted from here on, so the next change is told.
                    described = pticket.description_changed || !had;
                    crate::prompts::chat::resume_prompt(&pticket, &comments, &out_s, false, artifacts, repo, session.in_place, Some(&home), role.as_ref())
                };
                let body = if one_session_start {
                    format!("{body}\n\n{}", super::rules::ONE_SESSION_LINE)
                } else if one_session_chat {
                    let in_place = session.in_place || !crate::prompts::rules::can_commit(repo);
                    let where_ = crate::prompts::rules::where_rule(&pticket, repo, t.is("workdir"), in_place);
                    let land = crate::prompts::rules::land_rule(repo, in_place, false, Some(&home));
                    format!("{body}\n\n{}", super::rules::one_session_chat_line(&where_, &land))
                } else {
                    body
                };
                let body = if planning_fresh {
                    // A chat's fresh-chat context already has the status; a work run's prompt doesn't.
                    let body = format!("{body}\n\n{}", self.planning_fresh_context(slug, &t, !fresh_chat));
                    // Research saved in Planning (`notes.md`): a fresh session reads it instead of looking it all up again.
                    match self.families.notes_of(slug, &t.id) {
                        Some(path) => format!("{body}\n\n{}", super::rules::planning_notes_line(&path)),
                        None => body,
                    }
                } else {
                    body
                };
                let body = localize_attachments(&body, &attachments);
                let body = self.with_shared_folder_note(&t, &profile, session.in_place, refine, role.as_ref(), body);
                // A board with a done check: Claude runs it itself before it lands or pushes.
                let edits = !refine || t.tool;
                let body = match done_check::command(&profile).filter(|_| edits && !t.is("skipDoneCheck")) {
                    Some(cmd) => format!("{body}\n\n{}", done_check::prompt_note(&cmd)),
                    None => body,
                };
                let body = self.with_setup_note(slug, &t, &profile, &session.dir, refine, body);
                let body = if chat_memory.is_empty() { body } else { format!("{body}\n\n{chat_memory}") };
                // The first prompt of the new AI's chat after a hand-off: the summary of where the work stands.
                match handoff_summary.as_deref() {
                    Some(h) => format!("{body}\n\n{h}"),
                    None => body,
                }
            }
        };
        let mut system_prompt: Option<String> = None;
        let slash = chat.as_ref().and_then(|c| c.slash.clone());
        if slash.is_some()
            && resume_text.is_none()
            && let Some(cut) = prompt.find("\n\n<ckanban-context")
        {
            {
                system_prompt = Some(format!("The user's message in this turn is a slash command sent from the kanban board's ticket chat. The board's instructions for this run:\n\n{}", &prompt[cut + 2..]));
                prompt.truncate(cut);
            }
        }
        let add = |sp: &mut Option<String>, note: String| {
            *sp = Some(match sp.take() {
                Some(x) => format!("{x}\n\n{note}"),
                None => note,
            });
        };
        if let Some(id) = personal {
            let store = crate::team::bots::Store::new(&self.root);
            if let Ok(notes) = store.snapshot(id, slug) {
                let block = crate::prompts::chat::memory_block(&notes.context_for(with_user));
                if block.is_empty() {
                    // Nothing was ever written: nothing to send, nor an earlier copy to replace.
                } else if prompt.trim_start().starts_with('/') {
                    add(&mut system_prompt, block);
                } else {
                    prompt.push_str(&format!("\n\n{block}"));
                }
            }
        }
        // This run asked for the restart it comes back from: told once that it is done. One whose follow-up waited for that
        // restart hears it here too, so it isn't woken for the same restart again.
        let asked = super::restart_asked::told(&self.root, &format!("{slug}/{id}"), "run");
        // So does a main ticket woken for its plan. Only what the user writes, and side turns, stay without it.
        let carries_on = asked.is_some()
            || chat.as_ref().is_none_or(|c| c.raw && (c.text == crate::prompts::chat::interrupted_prompt() || (c.act() && !c.user && !c.nudge && !c.host_wake)));
        let (waited, restart_told) = if carries_on && !quiet { self.restart_reached_run(&t).unzip() } else { (None, None) };
        let note = [asked, waited].into_iter().flatten().collect::<Vec<_>>().join("\n\n");
        if !note.is_empty() {
            let block = crate::prompts::chat::restart_done_note(&note);
            if prompt.trim_start().starts_with('/') {
                add(&mut system_prompt, block);
            } else {
                prompt.push_str(&format!("\n\n{block}"));
            }
        }
        if !refine && let Some(b) = &self.browsers {
            // A board browser's device (named as its id) only when the board's list has it: a run never hears of others.
            // Nor of a name for a shared board browser, or it would wait for a turn it doesn't need (still given if asked for).
            let allowed = b.allowed(slug);
            let devices: Vec<pt::Device> = b.devices.devices().iter().filter(|d| (b.board_browsers.get(&d.name).is_none() || allowed.has_board(&d.name)) && !b.board_browsers.needs_no_turn(&d.name)).map(|d| pt::Device { name: d.name.clone(), description: Some(d.description.clone()).filter(|x| !x.is_empty()), capacity: d.capacity as f64 }).collect();
            let needs: Vec<String> = t.get("needs").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
            let singles = self.single_browsers(slug, id, provider.id() == crate::provider::CLAUDE);
            if let Some(n) = crate::prompts::rules::devices_note(&devices, &needs, &singles) {
                add(&mut system_prompt, n);
            }
        }
        let _ = run_no;
        let one_session_start = one_session_start || one_session_chat;
        // The prompt carries the lost session's old chat (`fresh_chat_context` / `fresh_prompt` add it when the log has
        // messages of it).
        let carried = t.is("carryChat") && resume_none && (fresh_chat || (chat.is_none() && fresh_prompt)) && self.carried_chat(slug, &t).is_some();
        Some(Prep { prompt, system_prompt, fresh, fresh_chat, refine, quiet, run_no, one_session_start, output_dir, profile, ticket: t, artifacts, provider, handoff, carried, restart_told, described: described.then_some(digest) })
    }

    /// The notes on top of the prompt and the claude process (blocking): from the browsers to `startRun`.
    #[allow(clippy::type_complexity)]
    fn launch(self: &Arc<Self>, run: &Arc<ActiveRun>, session: &Session, mut prep: Prep, browsers: Option<RunBrowsers>, resumed: bool) -> Option<(Arc<RunHandle>, Arc<Mutex<Live>>, Arc<Mutex<RunSpend>>, Prep)> {
        let (slug, id) = (run.slug.clone(), run.id.clone());
        let chat = run.chat();
        let slash = chat.as_ref().and_then(|c| c.slash.clone());
        let add = |sp: &mut Option<String>, note: String| {
            *sp = Some(match sp.take() {
                Some(x) => format!("{x}\n\n{note}"),
                None => note,
            });
        };
        // A new process: notes sent to the one before and never read go out again.
        {
            let mut st = run.st.lock();
            st.guest_notes.clear();
            // A run's own prompt, and what a later step of it is told, are the board's words.
            st.sent.start(chat.as_ref().filter(|_| !resumed).map_or(super::writer::By::Board.into(), |c| c.writer.clone()));
        }
        let chrome_note = browsers.as_ref().and_then(|b| b.note.clone());
        if browsers.as_ref().is_some_and(|b| b.no_chrome) {
            prep.prompt = crate::prompts::rules::without_chrome_rule(&prep.prompt);
            if let Some(sp) = &prep.system_prompt {
                prep.system_prompt = Some(crate::prompts::rules::without_chrome_rule(sp));
            }
        }
        if let Some(n) = &chrome_note {
            add(&mut prep.system_prompt, n.clone());
            if session.existed && slash.is_none() {
                prep.prompt.push_str("\n\n");
                prep.prompt.push_str(&crate::prompts::rules::chrome_turn_note(n));
            }
        }
        // A resumed session may hold old copies of board tools it loaded before they changed.
        if let Some(now) = self.opts.tools_version.clone()
            && ts(&prep.ticket, "toolsVersion") != Some(now.as_str())
        {
            if session.existed && slash.is_none() {
                prep.prompt.push_str("\n\n");
                prep.prompt.push_str(&crate::prompts::rules::tools_changed_note());
            }
            self.patch_quiet(&slug, &id, obj(json!({ "toolsVersion": now })));
        }
        let role = self.role_of(&slug, &prep.ticket, session.repo.as_str(), session.in_place);
        if let Some(RunRole::Main(m)) = &role
            && !prep.quiet
        {
            add(&mut prep.system_prompt, crate::prompts::main_role::main_ticket_rules(m));
        }
        // The teammate at its desk: its prompt is the run's instructions (saved on the ticket when its schedule fired
        // or its first conversation started).
        if let Some(n) = self.desk_instructions(&slug, &prep.ticket) {
            add(&mut prep.system_prompt, n);
        }
        if let Some(n) = self.share_hint.get().and_then(|f| f(&slug, &id)) {
            add(&mut prep.system_prompt, n);
        }
        if !chat.as_ref().is_some_and(|c| c.nudge) && !prep.quiet {
            if let Some(n) = self.feature_note(&slug, &prep.ticket) {
                add(&mut prep.system_prompt, n);
            }
            if !resumed && let Some(notes) = self.take_status_notes(&slug, &id) {
                prep.prompt.push_str("\n\n");
                prep.prompt.push_str(&notes);
            }
            // What chat guests (@codex, @reviewer) answered and changed since this AI last heard from the user: with
            // the user's message or the start of work, never with a message the board or another ticket sent (a
            // huddle's wake, a follow-up), as `steer` does.
            if !resumed && slash.is_none() && chat.as_ref().is_none_or(|c| c.user) && let Some((notes, ids)) = self.guest_notes(&slug, &id, &HashSet::new()) {
                prep.prompt.push_str("\n\n");
                prep.prompt.push_str(&notes);
                run.st.lock().guest_notes.push((None, ids));
            }
        }
        let t = self.run_ticket(run)?;
        let spend = Arc::new(Mutex::new(RunSpend::default()));
        run.st.lock().spend = Some(spend.clone());
        if !resumed {
            let kind = if prep.refine {
                "planning"
            } else if prep.quiet {
                "reply"
            } else if chat.as_ref().is_some_and(|c| c.follow_up) {
                "follow-up"
            } else if chat.is_some() {
                "chat"
            } else {
                "work"
            };
            self.append_activity(&slug, &id, prep.run_no, &json!({ "type": "ckanban_run", "kind": kind }));
        }
        let new_conversation = (!session.existed).then(|| session.session_id.clone());
        let live = Arc::new(Mutex::new(Live {
            live_pass: None,
            last_write: 0.0,
            pending_activity: None,
            activity_timer: false,
            draft: DraftTracker::default(),
            draft_gen: 0,
            draft_timer: false,
            shows_interrupted: t.is("interrupted"),
            proposals: Default::default(),
            provider: prep.provider.clone(),
            model: String::new(),
            new_conversation,
            described: prep.described.clone().map(|d| (session.session_id.clone(), d)),
            tools: Default::default(),
        }));
        // The AI of the ticket's conversation, saved when its first conversation starts (a Planning chat counts): it
        // can't change afterwards, and the chat history is read with it.
        let t = if t.s("conversationProvider").is_none_or(str::is_empty) {
            let mut mark = obj(json!({ "conversationProvider": prep.provider.id() }));
            // From the file as it is now: settings saved since this turn started stay.
            mark.extend(self.get(&slug, &id).map(|now| self.desk_mark(&slug, &now, prep.provider.id())).unwrap_or_default());
            self.patch_quiet(&slug, &id, mark)?;
            self.run_ticket(run)?
        } else {
            t
        };
        add(&mut prep.system_prompt, crate::prompts::rules::CREATE_TEAMMATE.into());
        add(&mut prep.system_prompt, crate::prompts::rules::CHANGE_MEMORY.into());
        let mut setup = self.run_setup(&slug, &t, &prep.profile, prep.refine, &session.session_id, session.existed, prep.system_prompt.clone(), browsers.as_ref(), &prep.output_dir.to_string_lossy());
        // Its proof of who it is, for as long as it works (`live_pass`).
        live.lock().live_pass = super::live_pass::LivePass::issue(&mut setup.identity, None);
        // The first claude.ai connector call is saved too (`usedConnections`): a hand-off warns that another AI can't.
        let mut saw_connection = t.is("usedConnections");
        let me = self.clone();
        let r = run.clone();
        let lv = live.clone();
        let sp = spend.clone();
        let run_no = prep.run_no;
        let refine = prep.refine;
        let mut chrome_watch = self.browsers.as_ref().map(|b| crate::browsers::chromes::ChromeWatch::new(b.chromes.clone()));
        let init_cwd = session.dir.to_string_lossy().into_owned();
        let init_projects = vec![prep.profile.get("path").and_then(Value::as_str).unwrap_or("").to_string()];
        // Listed for the menu bar while this process runs; the closure owns the guard, so the run's end unlists it.
        let kind = if refine || chat.is_some() { crate::activity::Kind::Chat } else { crate::activity::Kind::Run };
        let who = self.sits_at(&slug, &t, &prep.profile);
        let work = crate::activity::start_by(kind, &slug, Some(&id), None, Some(&who), None);
        let pulse = work.work.clone();
        let on_event: OnEvent = Box::new(move |ev: &Value| {
            work.work.event(ev);
            me.on_event(&r, &lv, &sp, run_no, refine, ev);
            crate::chat::commands::remember_init(&init_cwd, ev, &init_projects);
            if ev.get("type").and_then(Value::as_str) != Some("stream_event") {
                if let Some(w) = chrome_watch.as_mut() {
                    w.feed(ev);
                }
                if !saw_connection && super::handoff::calls_connection(ev) {
                    saw_connection = true;
                    me.patch_quiet(&r.slug, &r.id, obj(json!({ "usedConnections": true })));
                }
            }
        });
        // The ckanban connections on for this run's AI and board: one tool server each, under a claim that ends with
        // the run (`release_connections`). Claude leaves out a claude.ai connector one of them replaces.
        let conns = self.opts.connections.for_run(&slug, prep.provider.id(), &RunLoop::key(&slug, &id));
        if let Some(tools) = setup.tools.as_mut() {
            crate::runs::connections::add_servers(&mut tools.servers, &conns.servers);
        }
        setup.hide_tools.extend(conns.hide_tools);
        setup.cwd = session.dir.clone();
        setup.prompt = Some(prep.prompt.clone());
        setup.prompt_is_command = slash.as_deref() == Some("local") && !resumed;
        setup.features.artifacts = prep.artifacts;
        // The ticket's own "don't continue automatically" counts for another account too.
        setup.stay_on_account = t.get("autoContinue") == Some(&Value::Bool(false));
        let (me, r) = (self.clone(), run.clone());
        let profile = prep.profile.clone();
        let on_stall: OnStall = Box::new(move |stalled: bool| me.on_stall(&r, &profile, stalled));
        let (me, r, lv) = (self.clone(), run.clone(), live.clone());
        let on_waiting: OnWaiting = Box::new(move |tasks: Option<&[BackgroundTask]>| {
            pulse.waiting_on_tasks(tasks.is_some());
            me.on_waiting(&r, &lv, tasks)
        });
        let (me, r) = (self.clone(), run.clone());
        let on_tasks: OnTasks = Box::new(move |tasks: &[BackgroundTask]| me.on_tasks(&r, tasks));
        let watch = RunWatch { on_event, on_waiting: Some(on_waiting), on_tasks: Some(on_tasks), stall_ms: self.stall_ms(&prep.profile), on_stall: Some(on_stall) };
        // A profile can change during preparation. Keep the checked revision
        // through dispatch so a stale prompt cannot go to the previous agent.
        let guard = if t.s("teammate").is_some_and(crate::team::memory::personal_id) {
            let guard = self.who(&slug).and_then(|w| {
                self.check_agent(&t, &w, Some(prep.provider.id())).ok()?;
                crate::team::bots::Store::new(&self.root).guard_revision(w.core_revision).ok()
            });
            if guard.is_none() {
                let msg = "The teammate changed. Check the ticket desk before trying again.";
                self.end_early(run, msg, obj(json!({ "outcome": "failed", "error": msg, "lastActivity": null })));
                return None;
            }
            guard
        } else { None };
        run.st.lock().side_seed = Some(super::aside::SideSeed::of(&setup));
        let handle = Arc::new(prep.provider.start(setup, watch));
        drop(guard);
        if let Some(set_at) = &prep.restart_told {
            self.restart_told(&slug, &id, set_at);
        }
        // A Stop that came while the run got ready (after the last stop check, before there was a handle) only set
        // `stop_requested`: act on it now. Set and read under one lock, so `stop_run` either sees the handle or this
        // sees its request (a second stop does nothing).
        let stop_now = {
            let mut st = run.st.lock();
            st.handle = Some(handle.clone());
            st.stop_requested
        };
        if stop_now {
            handle.stop();
        }
        // The one-session line is in this run's prompt: a restart during the run resumes with the normal resume prompt.
        if prep.one_session_start && !resumed {
            self.patch_quiet(&slug, &id, obj(json!({ "oneSessionStart": null })));
        }
        // A local command is never echoed back: it was read once it was written.
        if slash.as_deref() == Some("local") && !resumed {
            let pid = run.st.lock().prompt_msg_id.take();
            if let Some(pid) = pid {
                self.drop_queued(&slug, &id, &[pid]);
            }
        }
        // Messages sent while the run was starting up, or left from a run the daemon restarted.
        let pid = run.st.lock().prompt_msg_id.clone();
        for msg in self.waiting(&slug, &id) {
            if !js::truthy(msg.get("nextRun")) || pid.as_deref() == msg.get("id").and_then(Value::as_str) {
                self.steer(run, &msg);
            }
        }
        Some((handle, live, spend, prep))
    }

    /// `store.appendActivity`: one line of the run log, saved keys hidden.
    pub(crate) fn append_activity(&self, slug: &str, id: &str, run_no: f64, ev: &Value) {
        self.append_activity_by(slug, id, run_no, ev, None);
    }

    /// `by`: who wrote the message this event is, when it is one.
    fn append_activity_by(&self, slug: &str, id: &str, run_no: f64, ev: &Value, by: Option<super::writer::Writer>) {
        let line = super::writer::line(ckanban_core::jsnum::num(run_no), &now_iso(), ev, by);
        let text = (self.opts.mask_json)(&js::stringify(&line));
        let file = self.tickets.ticket_dir(slug, id).join("activity.jsonl");
        if let Err(e) = crate::runs::run_log::append_line(&file, &text) {
            eprintln!("[board] run log of {slug}/{id}: {e}");
        }
    }

    /// One event of the run (`onEvent`): drafts, workflows, the run log, the card's live line. On the run's task.
    fn on_event(self: &Arc<Self>, run: &Arc<ActiveRun>, live: &Arc<Mutex<Live>>, spend: &Arc<Mutex<RunSpend>>, run_no: f64, refine: bool, ev: &Value) {
        let (slug, id) = (&run.slug, &run.id);
        let changed = {
            let mut l = live.lock();
            let d = l.draft.feed(ev);
            run.st.lock().draft = l.draft.text.clone();
            match d {
                Draft::Same => None,
                Draft::Cleared => {
                    l.draft_gen += 1;
                    l.draft_timer = false;
                    Some((String::new(), Some(l.draft.finished.clone()).filter(|f| !f.is_empty())))
                }
                Draft::Changed => {
                    if !l.draft_timer {
                        l.draft_timer = true;
                        let gen_now = l.draft_gen;
                        let (me, lv, s2, i2) = (self.clone(), live.clone(), slug.clone(), id.clone());
                        self.rt.spawn(async move {
                            tokio::time::sleep(std::time::Duration::from_millis(rules::DRAFT_THROTTLE_MS)).await;
                            let text = {
                                let mut l = lv.lock();
                                if l.draft_gen != gen_now || !l.draft_timer {
                                    return;
                                }
                                l.draft_timer = false;
                                l.draft.text.clone()
                            };
                            me.bus.emit_json(json!({ "type": "draft", "profile": s2, "id": i2, "text": (me.opts.mask)(&text) }));
                        });
                    }
                    None
                }
            }
        };
        if let Some((_, finished)) = changed {
            let mut e = json!({ "type": "draft", "profile": slug, "id": id, "text": "" });
            if let Some(f) = finished {
                e["final"] = Value::String((self.opts.mask)(&f));
            }
            self.bus.emit_json(e);
        }
        let ty = ev.get("type").and_then(Value::as_str);
        if ty == Some("stream_event") {
            return;
        }
        let (provider, new_conversation) = {
            let l = live.lock();
            (l.provider.clone(), l.new_conversation.clone())
        };
        // A new conversation: the id the provider gives it, saved before any resume (Claude takes the board's id,
        // so nothing is written for it).
        let mut started = None;
        if let Some(asked) = new_conversation
            && let Some(real) = provider.conversation_id(std::slice::from_ref(ev))
        {
            live.lock().new_conversation = None;
            if real != asked && self.get(slug, id).is_some_and(|t| t.s("sessionId") == Some(asked.as_str())) {
                self.patch_quiet(slug, id, obj(json!({ "sessionId": real })));
            }
            started = Some(real);
        }
        // The AI started on a prompt with the whole description: noted now and not before, so a run that never started
        // doesn't count as having told it.
        if ty == Some("system") && ev.get("subtype").and_then(Value::as_str) == Some("init") {
            let told = live.lock().described.take();
            if let Some((asked, digest)) = told {
                let sid = started.unwrap_or(asked);
                self.patch_quiet(slug, id, obj(json!({ "descriptionSent": crate::prompts::chat::description_mark(&sid, &digest) })));
            }
        }
        self.account_note(slug, id, ev);
        self.watch_workflows(slug, id, ev, spend, provider.as_ref());
        // Claude summarized the conversation: the chat rules it had may be gone, so the next message sends them again.
        if ty == Some("system") && ev.get("subtype").and_then(Value::as_str) == Some("compact_boundary") {
            self.patch_quiet(slug, id, obj(json!({ "chatRules": null })));
        }
        // How full its chats get before that, for the Context panel. The summary doesn't name its model: the run's start does.
        if provider.id() == crate::provider::CLAUDE && ty == Some("system") {
            if ev.get("subtype").and_then(Value::as_str) == Some("init") && !js::truthy(ev.get("parent_tool_use_id")) {
                live.lock().model = ev.get("model").and_then(Value::as_str).unwrap_or("").to_string();
            }
            let model = live.lock().model.clone();
            self.compact_sizes.learn(&model, ev);
        }
        if self.versions.learn(ev) {
            // Learned a newer model version: nothing else to do here (the file is saved).
        }
        // rememberInit (the slash command list from the init event) runs in the run's event callback.
        if refine && ty == Some("assistant") {
            self.save_mockups(slug, id, ev);
        }
        self.watch_proposals(slug, id, live, ev);
        self.watch_tool_time(slug, id, live, ev);
        let shows = live.lock().shows_interrupted;
        if shows && !self.shutting_down() && rules::has_text(ev) {
            live.lock().shows_interrupted = false;
            self.patch_quiet(slug, id, obj(json!({ "interrupted": null })));
        }
        if let Some(read) = rules::replay_text(ev) {
            self.delivered(run, &read);
        }
        let by = run.st.lock().sent.read(ev);
        self.append_activity_by(slug, id, run_no, ev, by);
        self.bus.emit_json(json!({ "type": "activity", "profile": slug, "id": id, "run": ckanban_core::jsnum::num(run_no), "event": ev }));
        let Some(sum) = summarize_event(ev, false) else { return };
        if run.st.lock().stop_requested {
            return;
        }
        let now = self.now();
        let (write, later) = {
            let mut l = live.lock();
            l.pending_activity = Some(sum.clone());
            if now - l.last_write >= rules::ACTIVITY_THROTTLE_MS as f64 {
                l.last_write = now;
                l.pending_activity = None;
                (true, None)
            } else if l.provider.id() != crate::provider::CLAUDE && !l.activity_timer {
                // Codex sends a step and then nothing until it ends (a long command): the step that came inside the
                // throttle window is written when the window closes, so the card doesn't keep the step before it.
                // Claude runs keep their old behaviour (the next event or the run's end writes it).
                l.activity_timer = true;
                (false, Some((rules::ACTIVITY_THROTTLE_MS as f64 - (now - l.last_write)).max(0.0) as u64))
            } else {
                (false, None)
            }
        };
        if write {
            self.patch_quiet(slug, id, obj(json!({ "lastActivity": sum })));
        }
        if let Some(ms) = later {
            let (me, lv, r) = (self.clone(), live.clone(), run.clone());
            self.rt.spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                let _ = tokio::task::spawn_blocking(move || {
                    let sum = {
                        let mut l = lv.lock();
                        l.activity_timer = false;
                        let sum = l.pending_activity.take();
                        if sum.is_some() {
                            l.last_write = me.now();
                        }
                        sum
                    };
                    if let Some(sum) = sum
                        && !r.st.lock().stop_requested
                        && me.is_running(&r.slug, &r.id)
                    {
                        me.patch_quiet(&r.slug, &r.id, obj(json!({ "lastActivity": sum })));
                    }
                })
                .await;
            });
        }
    }

    /// Adds up the run's tool time by kind and saves it on the ticket as `runTools`, when a call starts or ends (at
    /// most about once a second while none ends). Every AI's events come here in Claude's shape with Claude's tool
    /// names (Codex and ACP translate theirs), so this works for all of them.
    fn watch_tool_time(&self, slug: &str, id: &str, live: &Arc<Mutex<Live>>, ev: &Value) {
        let fresh = live.lock().tools.run.is_none();
        if fresh {
            let Some(t) = self.get(slug, id) else { return };
            let run = t.get("runStartedAt").cloned().unwrap_or(Value::Null);
            live.lock().tools.load(run, t.get("runTools"));
        }
        let now = self.now();
        let save = {
            let mut l = live.lock();
            l.tools.feed(ev, now).then(|| l.tools.to_json())
        };
        if let Some(v) = save {
            self.patch_quiet(slug, id, obj(json!({ "runTools": v })));
        }
    }

    /// A proposal card writes the ticket by itself (`tickets::proposal_write`): a propose_ticket call is noted, and
    /// written once its result came back without an error (a refused call shows no card, so it writes nothing).
    fn watch_proposals(&self, slug: &str, id: &str, live: &Arc<Mutex<Live>>, ev: &Value) {
        let ty = ev.get("type").and_then(Value::as_str);
        if ev.get("parent_tool_use_id").is_some_and(|p| !p.is_null()) {
            return;
        }
        let Some(Value::Array(content)) = ev.get("message").and_then(|m| m.get("content")) else { return };
        if ty == Some("assistant") {
            for b in content {
                let call = b.get("type").and_then(Value::as_str) == Some("tool_use")
                    && b.get("name").and_then(Value::as_str).is_some_and(|n| crate::sessions::markers::tool_is(n, "propose_ticket"));
                let (true, Some(tid), Some(p)) = (call, b.get("id").and_then(Value::as_str), b.get("input").and_then(crate::sessions::markers::parse_proposal)) else { continue };
                live.lock().proposals.insert(tid.to_string(), p);
            }
            return;
        }
        if ty != Some("user") {
            return;
        }
        for b in content {
            if b.get("type").and_then(Value::as_str) != Some("tool_result") {
                continue;
            }
            let Some(tid) = b.get("tool_use_id").and_then(Value::as_str) else { continue };
            let Some(p) = live.lock().proposals.remove(tid) else { continue };
            if ckanban_core::jsnum::truthy(b.get("is_error")) {
                continue;
            }
            let at = now_iso();
            let wrote = self.tickets.update_with_file(slug, id, |t| match crate::tickets::proposal_write::auto_write(t, &p, tid, &at) {
                Ok(patch) | Err((_, patch)) => Ok(patch),
            });
            if let Err((_, e)) = wrote {
                eprintln!("[board] {slug}/{id}: proposal card write: {e}");
            }
        }
    }

    /// `saveMockups`: Planning replies carry mockups as blocks (they can't write files); saved for the Outputs tab.
    fn save_mockups(&self, slug: &str, id: &str, ev: &Value) {
        let Some(Value::Array(content)) = ev.get("message").and_then(|m| m.get("content")) else { return };
        let text: Vec<&str> = content.iter().map(|b| if b.get("type").and_then(Value::as_str) == Some("text") { b.get("text").and_then(Value::as_str).unwrap_or("") } else { "" }).collect();
        let saved = crate::extras::mockups::save_mockups(&self.outputs_dir(slug, id), &text.join("\n"));
        if saved.as_ref().is_ok_and(|n| n.is_empty()) {
            return;
        }
        match saved {
            Ok(names) => {
                self.patch_quiet(slug, id, obj(json!({ "lastActivity": format!("Saved mockup{} {}", if names.len() > 1 { "s" } else { "" }, names.join(", ")) })));
            }
            Err(e) => self.note(slug, id, &format!("Couldn't save mockups: {e}")),
        }
    }

    fn on_stall(&self, run: &Arc<ActiveRun>, profile: &Map<String, Value>, stalled: bool) {
        let (slug, id) = (&run.slug, &run.id);
        if self.shutting_down() {
            return;
        }
        let Some(t) = self.get(slug, id) else { return };
        if !stalled {
            if t.is("stalled") {
                self.patch_quiet(slug, id, obj(json!({ "stalled": null })));
            }
            return;
        }
        if run.st.lock().stop_requested {
            return;
        }
        let minutes = ((self.stall_ms(profile) as f64 / 60_000.0).round()).max(1.0);
        self.patch_quiet(slug, id, obj(json!({ "stalled": { "at": now_iso(), "minutes": ckanban_core::jsnum::num(minutes) } })));
    }

    fn on_waiting(&self, run: &Arc<ActiveRun>, live: &Arc<Mutex<Live>>, tasks: Option<&[BackgroundTask]>) {
        if run.st.lock().stop_requested || self.shutting_down() {
            return;
        }
        let what = match tasks {
            None => None,
            Some([one]) => Some(format!("Waiting for background task: {}", one.description)),
            Some(list) => Some(format!("Waiting for {} background tasks", list.len())),
        };
        if what.is_some() {
            live.lock().pending_activity = None;
        }
        // The list itself (`waitingOn`) comes from `on_tasks`: it stays while Claude answers a new message. Claude
        // working again (a message came) ends the "Waiting for…" line: the chat's live row then says it thinks.
        match what {
            Some(w) => {
                self.patch_quiet(&run.slug, &run.id, obj(json!({ "lastActivity": w })));
            }
            None if self.get(&run.slug, &run.id).and_then(|t| t.s("lastActivity").map(|a| a.starts_with("Waiting for "))).unwrap_or(false) => {
                self.patch_quiet(&run.slug, &run.id, obj(json!({ "lastActivity": super::rules::THINKING_LINE })));
            }
            None => {}
        }
    }

    /// The background tasks still running: the chat's background bar shows them until the last one ends or the run
    /// does, also while the AI works on a message sent meanwhile.
    fn on_tasks(&self, run: &Arc<ActiveRun>, tasks: &[BackgroundTask]) {
        if run.st.lock().stop_requested || self.shutting_down() {
            return;
        }
        let list = if tasks.is_empty() { Value::Null } else { Value::Array(tasks.iter().map(BackgroundTask::to_json).collect()) };
        self.patch_quiet(&run.slug, &run.id, obj(json!({ "waitingOn": list })));
    }

    /// After the process ended (blocking): what the card shows; Next says whether the board goes on.
    #[allow(clippy::too_many_arguments)]
    fn finish(&self, run: &Arc<ActiveRun>, session: &Session, prep: Prep, out: &RunOutput, handle: &RunHandle, live: Arc<Mutex<Live>>, spend: Arc<Mutex<RunSpend>>, started_at: &str, healed: bool, resumed: Option<&str>) -> Next {
        let (slug, id) = (run.slug.as_str(), run.id.as_str());
        run.st.lock().spend = None;
        let draft = {
            let mut l = live.lock();
            l.draft_gen += 1;
            l.draft_timer = false;
            l.draft.text.clone()
        };
        if !draft.is_empty() {
            self.bus.emit_json(json!({ "type": "draft", "profile": slug, "id": id, "text": "", "final": (self.opts.mask)(&draft) }));
        }
        run.st.lock().draft.clear();
        // Taken, so a step's write set for the end of its throttle window (non-Claude runs) finds nothing left. Read
        // before the wait, which shows a line of its own.
        let pending = live.lock().pending_activity.take();
        let last = pending.map(Value::String).unwrap_or_else(|| self.get(slug, id).and_then(|t| t.get("lastActivity").cloned()).unwrap_or(Value::Null));
        // Before anything is read or written: a Stop or a move during the wait counts below.
        self.wait_for_room(run);
        if self.shutting_down() {
            return Next::Done;
        }
        // The run's transcript is complete: its summary (open questions, proposals) is read now, before the card says
        // how the run ended.
        self.sessions.refresh(slug, id, &session.session_id);
        let provider = prep.provider.clone();
        let final_text = provider.final_text(&out.events);
        let (stop_requested, restart_requested, chat, target) = {
            let st = run.st.lock();
            (st.stop_requested, st.restart_requested, st.chat.clone(), st.target_status.clone())
        };
        let mut result: Option<RunResult> = parse_result(&final_text).or_else(|| provider.turn_texts(&out.events).iter().filter_map(|t| parse_result(t)).next_back());
        let started = session.existed || crate::provider::transcript(provider.id(), &session.session_id).is_some() || provider.conversation_started(&out.events);
        let refine = prep.refine;
        let quiet = prep.quiet;
        let mut base = self.end_status(run);
        base.insert("stalled".into(), Value::Null);
        base.insert("sessionStarted".into(), Value::Bool(started));
        base.insert("runEndedAt".into(), Value::String(now_iso()));
        // "A ran out. Carrying on with B." shows while the run that carried on goes; its end clears it.
        // Which model the run really used (an alias like "sonnet" names a full version only here), and whether Claude
        // said the model it asked for doesn't exist (a retired version): the card warns until the model is changed.
        let (used, gone) = rules::run_model(&out.events);
        let saw_init = used.is_some();
        if let Some(m) = used {
            base.insert("lastModel".into(), Value::String(m));
        }
        // One picked while it worked is for the next reply: what this run found out about the old one isn't about it.
        let same_model = self.get(slug, id).is_none_or(|t| t.s("model") == prep.ticket.s("model"));
        if same_model && (saw_init || gone.is_some()) {
            base.insert("modelGone".into(), gone.map(Value::String).unwrap_or(Value::Null));
        }
        if prep.handoff && started {
            base.insert("handoffPending".into(), Value::Null);
        }
        if (prep.fresh || prep.fresh_chat || prep.handoff) && started {
            base.insert("freshSession".into(), Value::Bool(false));
            base.insert("freshAuto".into(), Value::Null);
            base.insert("freshFromPlanning".into(), Value::Null);
            base.insert("carryChat".into(), Value::Null);
            if prep.carried
                && let Some(list) = self.get(slug, id).and_then(|t| crate::sessions::carry::mark_carried(t.get("earlierSessions")))
            {
                base.insert("earlierSessions".into(), list);
            }
        }
        // The session never started: the next run still needs the one-session prompt.
        if prep.one_session_start && !started {
            base.insert("oneSessionStart".into(), Value::Bool(true));
        }
        // Held before it reached Claude (its account was known to be full): nothing it was given was read, so it isn't
        // counted as a run, and what comes after the limit gives all of it again.
        // Not a later step of a run (a retry, a done check's words): what came before it was read.
        let held = crate::provider::claude::accounts::never_started(&out.events);
        let unread = held && !(resumed.is_some() && session.existed);
        if !refine && !quiet && !unread {
            base.insert("lastRunAt".into(), Value::String(started_at.to_string()));
            base.insert("runCount".into(), ckanban_core::jsnum::num(prep.run_no));
        }
        if chat.is_none() && (unread || prep.ticket.is(super::resting::WHOLE)) {
            base.insert(super::resting::WHOLE.into(), if unread { Value::Bool(true) } else { Value::Null });
        }
        base.insert("lastActivity".into(), last);
        let with = |extra: Value| -> Map<String, Value> {
            let mut p = base.clone();
            p.extend(obj(extra));
            p
        };
        // Restart on a stalled run: the stuck process is gone, now the same session picks the work up again.
        if handle.stopped() && restart_requested && !stop_requested {
            run.st.lock().restart_requested = false;
            self.note(slug, id, "Restarted the stalled run: it continues in the same session.");
            self.patch_quiet(slug, id, obj(json!({ "sessionStarted": started, "stalled": null, "lastActivity": "Restarting…" })));
            return Next::Again(rules::STALL_RESTART_TEXT.to_string());
        }
        if handle.stopped() {
            self.note(slug, id, "Run stopped by user.");
            let mut p = with(json!({ "outcome": "stopped", "error": null, "lastActivity": null }));
            p.extend(self.drop_auto_wait(slug, id));
            self.end_patch(slug, id, p);
            return Next::Done;
        }
        // The account hit its usage limit: not a failure of the work. Quiet turns too (a reply to another ticket, a
        // main ticket's status nudge): ending one "failed" marked a main ticket's plan stuck on a limit.
        // One the board itself stopped for the limit is at it whatever an earlier answer in the same run said.
        let own = crate::provider::claude::accounts::own_limit(&out.events).is_some();
        let limited = if result.is_some() && !own { None } else { provider.limit(&out.events, if out.code != 0 { &out.stderr } else { "" }) };
        if let Some(m) = limited {
            run.st.lock().limit_hit = true;
            if let Some(c) = chat.as_ref().filter(|_| unread) {
                self.keep_unread(run, c);
            }
            // What the later step was told, such as the failed check: "continue" alone wouldn't say it.
            if let Some(text) = resumed.filter(|t| held && !unread && *t != crate::runs::retry::RETRY_TEXT && *t != rules::STALL_RESTART_TEXT) {
                self.queue_unread(slug, id, text, &super::types::ChatOptions { from_planner: true, board_resume: true, ..Default::default() });
            }
            self.limit_hit(slug, id, base, &m.message, m.resets_at_ms, provider.id());
            return Next::Done;
        }
        if out.code != 0 {
            let stderr = js::trim(&out.stderr);
            let error = if !stderr.is_empty() {
                stderr.to_string()
            } else if !js::trim(&final_text).is_empty() {
                js::trim(&final_text).to_string()
            } else {
                provider.exit_words(out.code)
            };
            let workdir = self.get(slug, id).is_some_and(|t| t.is("workdir"));
            if !healed && !workdir && provider.conversation_missing(&error, &out.events) {
                eprintln!("[board] ticket {slug}/{id}: session {} not found, continuing in a new one with the old chat as text", session.session_id);
                let Some(t) = self.get(slug, id) else { return Next::Done };
                if self.continue_lost(slug, &t, crate::provider::provider_name(provider.id())).is_err() {
                    self.patch_quiet(slug, id, obj(json!({ "sessionId": super::board::uuid(), "sessionStarted": false, "error": null })));
                }
                return Next::Healed;
            }
            let retried = run.st.lock().retried;
            let transient = if retried || stop_requested { None } else { provider.transient_error(&out.events, &out.stderr) };
            if let Some(tr) = transient {
                run.st.lock().retried = true;
                let delay = self.opts.retry_delay_ms;
                let line = tr.split('\n').rev().find(|l| !js::trim(l).is_empty()).map(|l| js::head16(js::trim(l), 200).to_string()).unwrap_or(tr.clone());
                let secs = ((delay as f64 / 1000.0).round()).max(1.0);
                self.note(slug, id, &format!("Run hit a temporary API error ({line}). Retrying once in {}s in the same session.", secs as i64));
                self.patch_quiet(slug, id, obj(json!({ "sessionStarted": started, "error": null, "lastActivity": "Temporary API error, retrying shortly…" })));
                return Next::Retry(delay);
            }
            let shown = if provider.conversation_missing(&error, &out.events) && !provider.conversation_missing(&error, &[]) {
                provider.missing_words(&session.session_id)
            } else {
                provider.setup_hint(&error).map(str::to_string).unwrap_or(error)
            };
            if provider.held_elsewhere(&shown) {
                run.st.lock().keep_queued = true;
            }
            let lines: Vec<&str> = shown.split('\n').collect();
            let tail = lines[lines.len().saturating_sub(3)..].join("\n");
            self.note(slug, id, &format!("Run failed (exit {}): {tail}", out.code));
            self.end_patch(slug, id, with(json!({ "outcome": "failed", "error": shown })));
            return Next::Done;
        }
        let body = js::trim(&super::text::result_body(&final_text)).to_string();
        let Some(current) = self.get(slug, id) else { return Next::Done };
        // A working main ticket's reply that only answered or reported progress isn't waiting on the user.
        if let Some(r) = &result {
            let asked = !self.open_form(&current).is_empty() || body.contains('?') || self.keys_open(&current);
            let running_plan = current.plan_state() == Some("running");
            if r.status == "questions" && current.main && !current.tool && running_plan && !asked {
                result = Some(RunResult { status: "done".into(), ..r.clone() });
            }
        }
        // So isn't a run that only waits for someone else (`waiting.rs`). Its work isn't finished: skip the done check.
        let mut only_waits = false;
        if let Some(r) = result.as_ref().filter(|r| r.status == "questions")
            && self.only_waits(run, &current, r, &body, &[provider.turn_texts(&out.events), vec![final_text.clone()]].concat(), &out.events)
        {
            only_waits = true;
            result = Some(RunResult { status: "done".into(), ..r.clone() });
        }
        // A question it asked in its reply before a task's result woke it (`families::plan::ASKED_IN_WORDS`) is still open
        // when the run ends well without asking again: only the user, or `close_question`, ends it. A new question
        // takes its place, and so does moving its own card or a start by the user.
        if let Some(r) = result.as_ref().filter(|r| current.is(ASKED_IN_WORDS) && r.status != "blocked") {
            if r.status == "done" && chat.is_some() && target.is_none() {
                // In Planning the kept question itself shows (`own_attention`).
                if current.status != "planning" {
                    result = Some(RunResult { status: "questions".into(), ..r.clone() });
                }
            } else {
                self.patch_quiet(slug, id, obj(json!({ ASKED_IN_WORDS: null })));
            }
        }
        // The way of working the user described, and when the ticket's offer to save it may show. Before the early
        // ends below: a reply that keeps the card in its column can carry one too.
        if let Some(p) = super::snippet_offer::patch(&current.json, result.as_ref(), &now_iso()) {
            self.patch_quiet(slug, id, p);
        }
        let nudge = chat.as_ref().is_some_and(|c| c.nudge);
        let prs = |cur: &Tk, urls: &[String]| crate::git::pr::add_prs(&Value::Object(cur.json.clone()), urls);
        if quiet && result.as_ref().is_none_or(|r| r.status != "questions") {
            self.tickets.only_replied(slug, id);
        }
        if quiet && !refine && !nudge && let Some(r) = &result {
            let text = if r.status == "questions" { body.clone() } else { r.summary.clone() };
            self.note(slug, id, if !text.is_empty() { &text } else if !body.is_empty() { &body } else { "(no output)" });
            let mut p = with(json!({ "lastActivity": null, "error": null }));
            // Its work run waits at the limit, and this reply worked: the work carries on now, not at the reset time.
            let carry_on = if r.status == "questions" { None } else { continue_now(&current.json, self.now()) };
            if let Some(l) = carry_on {
                p.insert("limit".into(), l);
            } else if !current.is("autoHuddle") {
                run.st.lock().asked = r.status == "questions";
                p.insert("outcome".into(), Value::String(if r.status == "questions" { "needs_input".into() } else { r.status.clone() }));
                if r.status == "questions" {
                    p.insert("interviewed".into(), Value::Bool(true));
                }
            }
            if !current.is("plan") {
                p.extend(prs(&current, &r.pr_urls));
            }
            says_close(&mut p, Some(r));
            if current.kind.as_deref() == Some("test") && !current.is("autoHuddle") && r.status == "done" {
                p.insert("verdict".into(), r.verdict.clone().map(Value::String).unwrap_or(Value::Null));
            }
            self.end_patch(slug, id, p);
            return Next::Done;
        }
        if refine || quiet {
            let mut p = with(json!({ "lastActivity": null, "error": null }));
            if clears_stale_limit(current.s("outcome"), &current.status, refine) && crate::index::desk::held(&current.json) == 0 {
                p.extend(obj(json!({ "outcome": null, "limit": null })));
            } else if let Some(l) = continue_now(&current.json, self.now()) {
                p.insert("limit".into(), l);
            } else if current.outcome_is("needs_input") && took_back(&current, started_at) {
                p.insert("outcome".into(), Value::Null);
            }
            self.end_patch(slug, id, p);
            return Next::Done;
        }
        let blocked = result.as_ref().is_some_and(|r| r.status == "blocked");
        if let Some(c) = &chat
            && c.act()
            && target.is_none()
            && !blocked
            && super::text::moves_to_planning(&final_text)
        {
            let summary = result.as_ref().map(|r| r.summary.clone()).filter(|s| !s.is_empty()).unwrap_or_else(|| if body.is_empty() { "(no output)".into() } else { body.clone() });
            self.note(slug, id, &summary);
            let mut p = with(json!({ "status": "planning", "outcome": null, "error": null, "refineStarted": true, "lastActivity": null }));
            if let Some((st, oc)) = &c.from
                && rules::reopenable(st)
            {
                p.insert("reopenedFrom".into(), json!({ "status": st, "outcome": oc }));
            }
            self.end_patch(slug, id, p);
            return Next::Done;
        }
        if let Some(c) = &chat
            && c.act()
            && !c.raw
            && target.is_none()
            && let Some((st, oc)) = &c.from
            && st != "in_progress"
            && !blocked
            && super::text::stays(&final_text)
            && !self.huddle_open(slug, id)
        {
            let oc = if oc.as_str() == Some("needs_input") && took_back(&current, started_at) { &Value::Null } else { oc };
            let mut p = with(json!({ "status": st, "outcome": outcome_after_reply(oc), "badEndAt": current.get("badEndAt"), "error": null, "lastActivity": null }));
            says_close(&mut p, result.as_ref());
            self.tickets.only_replied(slug, id);
            self.end_patch(slug, id, p);
            return Next::Done;
        }
        // A quiet schedule's run that found nothing: Done without a word to the user.
        if chat.is_none() && target.is_none() && let Some(r) = &result
            && run.st.lock().self_move.is_none() && !current.is("oneSessionAsked")
            && self.can_end_quietly(slug, &current, r)
            && !self.huddle_open(slug, id)
        {
            let summary = if !r.summary.is_empty() { r.summary.clone() } else if !body.is_empty() { body.clone() } else { "Nothing new.".into() };
            run.st.lock().quiet_end = Some((summary.clone(), spent_with(&spend)));
            self.note(slug, id, &summary);
            if !self.end_patch(slug, id, with(json!({ "status": "done", "outcome": "done", "error": null, "lastActivity": null }))) {
                run.st.lock().quiet_end = None;
                return Next::Done;
            }
            self.note(slug, id, "Moved it to done: the scheduled run found nothing for you.");
            return Next::Done;
        }
        let questions = result.as_ref().is_some_and(|r| r.status == "questions");
        run.st.lock().asked = questions;
        let summary = {
            let x = if questions { body.clone() } else { result.as_ref().map(|r| r.summary.clone()).unwrap_or_default() };
            if !x.is_empty() {
                x
            } else if !body.is_empty() {
                body.clone()
            } else {
                "(no output)".into()
            }
        };
        self.note(slug, id, &summary);
        // "Try this": what the run says now behaves differently, or the warning when it changed files and named nothing.
        let changed = run.st.lock().check_changed || super::try_it::edited_under(&out.events, &session.dir);
        if let Some(p) = super::try_it::patch(&current.json, result.as_ref(), changed, &now_iso()) {
            self.patch_quiet(slug, id, p);
        }
        // "Ideas I didn't act on": changes the run left alone because the ticket didn't ask for them.
        if let Some(p) = super::ideas::patch(&current.json, result.as_ref(), &now_iso()) {
            self.patch_quiet(slug, id, p);
        }
        let urls: Vec<String> = result.as_ref().map(|r| r.pr_urls.clone()).unwrap_or_default();
        if let Some(auto) = current.get("autoHuddle").filter(|a| js::truthy(Some(a)))
            && target.is_none()
            && !blocked
            && !questions
        {
            let mut p = with(json!({ "status": "in_progress", "outcome": null, "error": null, "lastActivity": rules::auto_huddle_activity(auto) }));
            p.extend(prs(&current, &urls));
            self.end_patch(slug, id, p);
            return Next::Done;
        }
        // The board's done check: a run that changed files and says it's done is checked before it can end that way.
        let check_cmd = if !questions && !only_waits && !blocked && target.is_none() && result.as_ref().is_some_and(|r| r.status == "done") {
            done_check::command(&prep.profile)
        } else {
            None
        };
        if let Some(command) = check_cmd {
            let list = done_check::entries(&current.json);
            let changed = run.st.lock().check_changed;
            if changed || done_check::owed(&list) {
                if !current.is("skipDoneCheck") {
                    return Next::Check(Box::new(CheckEnd { base, result, chat, target, urls, summary, command, dir: session.dir.clone() }));
                }
                if changed {
                    let e = json!({ "at": now_iso(), "state": "skipped", "command": command });
                    self.patch_quiet(slug, id, obj(json!({ "doneChecks": done_check::with_entry(list, e) })));
                }
            }
        }
        if only_waits && target.is_none() && base.get("status").and_then(Value::as_str) == Some("done") {
            base.insert("status".into(), "review".into());
        }
        self.end_tail(slug, id, base, result, questions, blocked, chat, target, urls, &summary)
    }

    /// The end of `finish` for a run that ends as its result says (after a passed done check too): status, outcome,
    /// pull requests, the report to its main ticket.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn end_tail(&self, slug: &str, id: &str, mut base: Map<String, Value>, result: Option<RunResult>, questions: bool, blocked: bool, chat: Option<super::types::Chat>, target: Option<String>, urls: Vec<String>, summary: &str) -> Next {
        let Some(current) = self.get(slug, id) else { return Next::Done };
        let prs = |cur: &Tk, urls: &[String]| crate::git::pr::add_prs(&Value::Object(cur.json.clone()), urls);
        let asks = questions || blocked;
        if chat.as_ref().is_some_and(|c| c.follow_up) && asks && matches!(base.get("status").and_then(Value::as_str), Some("done" | "backlog")) {
            base.insert("status".into(), "review".into());
        }
        // A main ticket's run gives its card no column (`end_status`): one its follow-up woke in Done moves here, if it is
        // still there. A tracked one stays: it asks for nothing.
        let from_done = chat.as_ref().is_some_and(|c| c.follow_up && c.return_to.as_deref() == Some("done"));
        let back = from_done && asks && current.main && current.status == "done" && target.is_none() && !base.contains_key("status")
            && !crate::index::attention::tracking_on(&current);
        if back {
            base.insert("status".into(), "review".into());
        }
        let status_done = result.as_ref().map(|r| r.status.as_str()).unwrap_or("done") == "done";
        let merge_fails = current.get("mergeFails").and_then(Value::as_f64).unwrap_or(0.0);
        let unmerged = current.tool && merge_fails >= crate::git::landing::MERGE_TRIES as f64 && status_done;
        let tool_done = current.tool && !unmerged && status_done && target.is_none() && !self.huddle_open(slug, id);
        let mut p = base.clone();
        if tool_done {
            p.insert("status".into(), "done".into());
        }
        let outcome = if unmerged {
            "blocked".to_string()
        } else if questions {
            "needs_input".into()
        } else {
            result.as_ref().map(|r| r.status.clone()).unwrap_or_else(|| "done".into())
        };
        p.insert("outcome".into(), Value::String(outcome));
        if questions {
            p.insert("interviewed".into(), Value::Bool(true));
        }
        if !(chat.as_ref().is_some_and(|c| c.raw && !c.host_wake)) {
            p.extend(prs(&current, &urls));
        }
        says_close(&mut p, result.as_ref());
        if current.kind.as_deref() == Some("test") && let Some(r) = &result {
            p.insert("verdict".into(), r.verdict.clone().map(Value::String).unwrap_or(Value::Null));
        }
        p.insert("error".into(), Value::Null);
        let to_done = p.get("status").and_then(Value::as_str) == Some("done") && current.status != "done" && target.is_none();
        if !self.end_patch(slug, id, p) {
            return Next::Done;
        }
        if to_done {
            self.note(slug, id, if tool_done { "Moved it to done: its run finished the task." } else { "Back to Done: its run has ended and it was there before." });
        }
        if back && questions {
            self.note(slug, id, crate::families::board::UNPARKED_ASKING);
        }
        if unmerged {
            self.note(slug, id, &format!("Ended blocked: merging into the main ticket's copy failed {} times.", crate::git::landing::MERGE_TRIES));
        }
        self.families.report_to_main(slug, id, summary);
        self.note_step_waiting(slug, id, summary);
        Next::Done
    }

    /// `canEndQuietly` (`src/schedules/quiet.ts`): a quiet schedule's run that found nothing for the user.
    fn can_end_quietly(&self, slug: &str, t: &Tk, r: &RunResult) -> bool {
        let Some(sid) = ts(t, "scheduleId") else { return false };
        let file = ckanban_core::DataDir::new(self.root.clone()).profile_dir(slug).join("schedules").join(format!("{sid}.json"));
        let Some(s) = std::fs::read_to_string(file).ok().and_then(|x| js::parse(&x)) else { return false };
        if !js::truthy(s.get("quiet")) || !r.quiet {
            return false;
        }
        if s.get("id").and_then(Value::as_str) != Some(sid) {
            return false;
        }
        if !r.pr_urls.is_empty() || t.is("prUrl") || t.is("autoHuddle") || !self.waiting(slug, &t.id).is_empty() {
            return false;
        }
        let list = self.tickets.list(slug);
        !list.tickets.iter().any(|o| o.get("raisedBy").and_then(|b| b.get("ticketId")).and_then(Value::as_str) == Some(&t.id))
    }

    /// `noteStepWaiting`: a "with you" step ended waiting for the user: a board note in its main ticket's chat.
    fn note_step_waiting(&self, slug: &str, id: &str, summary: &str) {
        let Some(t) = self.get(slug, id) else { return };
        if !crate::index::attention::you_waiting(&t, false) {
            return;
        }
        let list = self.tickets.list(slug);
        let Some(main) = crate::index::family::main_of(&list, &t).map(|i| list.tickets[i].clone()).filter(|m| m.id != id) else { return };
        let form = self.open_form(&t);
        let ask = form.first().and_then(|q| q.get("question")).and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| summary.to_string());
        let first = ask.split('\n').map(super::text::strip_bullet).find(|l| !l.is_empty()).unwrap_or_default();
        let line = if js::len16(&first) > 160 { format!("{}…", js::head16(&first, 159)) } else { first };
        let text = format!("{} needs you{}", crate::index::attention::step_name(&t), if line.is_empty() { String::new() } else { format!(": {line}") });
        let note = json!({ "at": now_iso(), "ticketId": t.id, "text": text });
        let _ = self.tickets.update_with(slug, &main.id, |meta| {
            let mut notes = meta.get("boardNotes").and_then(Value::as_array).cloned().unwrap_or_default();
            notes.push(note);
            let keep = notes.len().saturating_sub(30);
            Ok(obj(json!({ "boardNotes": notes[keep..].to_vec() })))
        });
    }

    /// `openForm`: the questions form in the ticket's chat still waiting for the user's answers.
    pub fn open_form(&self, t: &Tk) -> Vec<Value> {
        let s = ts(t, "sessionId").and_then(|s| self.sessions.summary(s));
        if crate::index::family::form_closed(t, s.as_ref()) {
            return Vec::new();
        }
        s.and_then(|s| s.get("openForm").and_then(Value::as_array).cloned()).unwrap_or_default()
    }

    /// Its id, while it waits.
    pub(super) fn open_form_id(&self, t: &Tk) -> Option<String> {
        let s = ts(t, "sessionId").and_then(|s| self.sessions.summary(s))?;
        if crate::index::family::form_closed(t, Some(&s)) {
            return None;
        }
        s.get("openFormId").and_then(Value::as_str).map(str::to_string)
    }

    /// `from` is the ticket's own main ticket (or the group it is a task of): its message answers for the user.
    fn own_main(&self, slug: &str, t: &Tk, from: &str) -> bool {
        if from == t.id {
            return false;
        }
        let list = self.tickets.list(slug);
        t.parent_link().is_some_and(|(p, _)| p == from) || crate::index::family::main_of(&list, t).is_some_and(|i| list.tickets[i].id == from)
    }

    /// The form a message from ticket `from` closes once it is read: only its own main ticket's does.
    pub(super) fn form_answered_by(&self, slug: &str, t: &Tk, from: Option<&Value>) -> Option<String> {
        let from = from?.get("ticketId")?.as_str()?;
        if self.own_main(slug, t, from) { self.open_form_id(t) } else { None }
    }

    /// What another ticket's message, or one a teammate passes on from the Chat page (`text`, as the chat route writes
    /// it), adds while the user's form is open; "" for any other message.
    pub(super) fn form_open_note(&self, slug: &str, t: &Tk, text: &str) -> String {
        match crate::sessions::markers::from_ticket(text) {
            Some((from, ..)) if !self.own_main(slug, t, &from) => crate::prompts::chat::form_still_open_note(self.open_form(t).len(), false),
            None if crate::sessions::markers::from_chat_page(text) => crate::prompts::chat::form_still_open_note(self.open_form(t).len(), true),
            _ => String::new(),
        }
    }

    /// The ticket's own main ticket, or the user from the Chat page (`from` None), answered this form in a message a
    /// working run just read. Such a message closes no
    /// form in the chat itself (`closes_form`: it was sent mid-run), so it is recorded; by "main", not "user", or the AI
    /// would hear that the user pressed Skip. A message that starts a run closes the form by itself.
    pub(super) fn form_answered(&self, slug: &str, id: &str, form: &str, from: Option<&Value>) {
        let Some(t) = self.get(slug, id) else { return };
        // Answered, replaced or skipped meanwhile.
        if self.open_form_id(&t).as_deref() != Some(form) {
            return;
        }
        let run = t.get("runEndedAt").cloned().filter(|v| !v.is_null()).unwrap_or_else(|| json!(""));
        let sid = ts(&t, "sessionId").unwrap_or("").to_string();
        let who = from.and_then(|f| f.get("ticketId")).cloned().unwrap_or(Value::Null);
        let form = form.to_string();
        let _ = self.tickets.update_with(slug, id, move |meta| {
            let mut c = meta.get("closedForms").and_then(Value::as_object).cloned().unwrap_or_default();
            let by = if who.is_null() { "chat" } else { "main" };
            c.insert(form, json!({ "at": now_iso(), "by": by, "ticketId": who, "run": run, "sessionId": sid }));
            Ok(obj(json!({ "closedForms": c })))
        });
    }

    /// `close_question`: the ticket's AI takes its own open form back because something settled it, with why in one
    /// line. By "ai", never "user" (the AI would hear that the user pressed Skip). By the form's own id, as a form asked
    /// later in the same run can be taken back too. The questions stay in the chat, and the user can still answer by typing.
    pub(super) fn take_back_question(&self, slug: &str, id: &str, why: &str) -> Result<Arc<Tk>, RunError> {
        let why = why.split_whitespace().collect::<Vec<_>>().join(" ");
        if why.is_empty() {
            return Err(RunError { status: 400, message: "why is required: one line for the user, what settled the question".into() });
        }
        if js::len16(&why) > MAX_WHY {
            return Err(RunError { status: 400, message: format!("why must be one line of at most {MAX_WHY} characters (it has {})", js::len16(&why)) });
        }
        let t = self.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        let none = || RunError::conflict("no question form of yours is open in this ticket's chat: it was answered, skipped, replaced or taken back already");
        let sid = ts(&t, "sessionId").filter(|s| !s.is_empty()).ok_or_else(none)?.to_string();
        // Its form may be from this very run.
        self.sessions.refresh(slug, id, &sid);
        let s = self.sessions.summary(&sid).ok_or_else(none)?;
        let form = s.get("openFormId").and_then(Value::as_str).filter(|_| js::truthy(s.get("openQuestions"))).map(str::to_string);
        // No form: the question it asked in its reply before a task's result woke it.
        if form.is_none() && t.is(ASKED_IN_WORDS) {
            let t = self.patch(slug, id, obj(json!({ ASKED_IN_WORDS: null }))).map_err(|e| RunError { status: 500, message: e.message })?;
            self.note(slug, id, &format!("Took its question back: {why}"));
            return Ok(t);
        }
        let form = form.ok_or_else(none)?;
        // Their answers are waiting for this AI to read them.
        if t.get("queued").and_then(Value::as_array).is_some_and(|q| q.iter().any(|x| x.get("text").and_then(Value::as_str).is_some_and(|m| m.trim_start().starts_with(rules::ANSWER_PREFIX)))) {
            return Err(RunError::conflict("the user has just answered this question; their answer reaches you as a message"));
        }
        let run = t.get("runEndedAt").cloned().filter(|v| !v.is_null()).unwrap_or_else(|| json!(""));
        self.tickets
            .update_with(slug, id, move |meta| {
                let mut c = meta.get("closedForms").and_then(Value::as_object).cloned().unwrap_or_default();
                // Skipped or taken back meanwhile, in this conversation (an older board kept no conversation with it).
                if c.get(&form).is_some_and(|c| c.get("sessionId").is_none_or(|s| s.as_str() == Some(sid.as_str()))) {
                    let e = none();
                    return Err((e.status, e.message));
                }
                c.insert(form, json!({ "at": now_iso(), "by": "ai", "why": why, "run": run, "sessionId": sid }));
                Ok(obj(json!({ "closedForms": c })))
            })
            .map_err(|(status, message)| RunError { status, message })
    }

    /// How many questions the last run's form had when the user skipped it (Skip: `closedForms[id].by == "user"`
    /// for this run); 0 when nothing was skipped.
    pub fn skipped_form(&self, t: &Tk) -> usize {
        let Some(s) = ts(t, "sessionId").and_then(|s| self.sessions.summary(s)) else { return 0 };
        let Some(id) = s.get("openFormId").and_then(Value::as_str) else { return 0 };
        let ended = ts(t, "runEndedAt").unwrap_or("");
        let by_user = t.get("closedForms").and_then(|c| c.get(id)).is_some_and(|c| {
            c.get("by").and_then(Value::as_str) == Some("user") && c.get("run").and_then(Value::as_str) == Some(ended)
        });
        if !by_user {
            return 0;
        }
        s.get("openForm").and_then(Value::as_array).map_or(0, Vec::len)
    }

    /// `keysOpen`: a key box (or a connect box) in the chat still waits for the user.
    pub fn keys_open(&self, t: &Tk) -> bool {
        let Some(s) = ts(t, "sessionId").and_then(|s| self.sessions.summary(s)) else { return false };
        let open = |list: &str, cards: &str| {
            let cards = t.get(cards);
            s.get(list).and_then(Value::as_array).is_some_and(|a| a.iter().filter_map(Value::as_str).any(|k| !js::truthy(cards.and_then(|c| c.get(k)))))
        };
        open("pendingKeys", "keyCards") || open("pendingConnects", "connectCards")
    }

    /// `watchWorkflows`: keep a run's workflow progress for the chat, and what it spends.
    fn watch_workflows(&self, slug: &str, id: &str, ev: &Value, spend: &Arc<Mutex<RunSpend>>, provider: &dyn Provider) {
        let ty = ev.get("type").and_then(Value::as_str);
        if ty == Some("system") && ev.get("subtype").and_then(Value::as_str) == Some("task_progress") {
            if let (Some(tool), Some(p)) = (ev.get("tool_use_id").and_then(Value::as_str), ev.get("workflow_progress").filter(|p| p.is_array())) {
                self.state.lock().workflow_live.insert(format!("{slug}/{id}/{tool}"), p.clone());
            }
        } else if let Some(m) = provider.message_spend(ev) {
            // Only dollars are added up; a plan's share used has no dollar value.
            let Spend::Usd(cost) = m.spend else { return };
            let mut sp = spend.lock();
            let mid = m.id.unwrap_or_else(|| format!("#{}", sp.main.len()));
            if sp.main.insert(mid.clone(), cost).is_none() {
                sp.main_order.push(mid);
            }
        } else if ty == Some("user") && let Some(Value::Array(content)) = ev.get("message").and_then(|m| m.get("content")) {
            for b in content {
                if b.get("type").and_then(Value::as_str) != Some("tool_result") {
                    continue;
                }
                let text = match b.get("content") {
                    Some(Value::String(s)) => s.clone(),
                    Some(Value::Array(a)) => a.iter().map(|c| c.get("text").and_then(Value::as_str).unwrap_or("")).collect::<Vec<_>>().join("\n"),
                    _ => String::new(),
                };
                // Claude-only: a Workflow tool launch names the folder of its helpers' transcripts.
                if text.starts_with("Workflow launched")
                    && let Some(dir) = crate::provider::claude::history::workflows::transcript_dir_of(&text)
                {
                    let mut sp = spend.lock();
                    if !sp.workflow_dirs.contains(&dir) {
                        sp.workflow_dirs.push(dir);
                    }
                }
            }
        }
    }

    /// The live progress of a workflow in this ticket's run (`workflowProgress`).
    pub fn workflow_progress(&self, slug: &str, id: &str, tool_use_id: &str) -> Option<Value> {
        self.state.lock().workflow_live.get(&format!("{slug}/{id}/{tool_use_id}")).cloned()
    }
}

/// The run's word on closing at a merge goes in the write that ends it, after its new PRs (`add_prs` clears an older one).
fn says_close(p: &mut Map<String, Value>, r: Option<&RunResult>) {
    if let Some(c) = r.and_then(|r| r.close_on_merge) {
        p.insert(crate::git::pr::CLOSE_ON_MERGE.into(), Value::Bool(c));
    }
}

/// What the board does after an attempt.
pub(super) enum Next {
    Done,
    /// Continue in the same session with this text (a stall restart).
    Again(String),
    /// Start over once in a new session (Claude lost the old one).
    Healed,
    /// A passing API error: resume once after this many ms.
    Retry(u64),
    /// The run said done after changing files: the board's done check runs before the card moves.
    Check(Box<CheckEnd>),
}

/// What `end_tail` needs once the done check passed, and where the check runs.
pub(super) struct CheckEnd {
    pub base: Map<String, Value>,
    pub result: Option<RunResult>,
    pub chat: Option<super::types::Chat>,
    pub target: Option<String>,
    pub urls: Vec<String>,
    pub summary: String,
    pub command: String,
    pub dir: PathBuf,
}

#[allow(dead_code)]
fn _unused(_: HashMap<String, String>) {}

#[cfg(test)]
mod stale_limit_tests {
    use super::*;

    #[test]
    fn a_planning_turn_that_worked_clears_a_limit_pause_in_any_column() {
        for status in ["backlog", "planning", "review", "ready"] {
            assert!(clears_stale_limit(Some("limit"), status, true), "{status}");
        }
    }

    #[test]
    fn a_quiet_turn_clears_it_only_on_a_card_with_no_paused_work() {
        assert!(clears_stale_limit(Some("limit"), "planning", false));
        assert!(clears_stale_limit(Some("limit"), "backlog", false));
        // A work run paused at its limit still waits for its (automatic) continue.
        assert!(!clears_stale_limit(Some("limit"), "review", false));
        assert!(!clears_stale_limit(Some("limit"), "in_progress", false));
    }

    #[test]
    fn other_outcomes_are_left_alone() {
        for o in [None, Some("done"), Some("failed"), Some("needs_input"), Some("blocked")] {
            assert!(!clears_stale_limit(o, "planning", true), "{o:?}");
        }
    }

    fn waiting(status: &str, auto: bool, reset: &str) -> Map<String, Value> {
        obj(json!({ "status": status, "outcome": "limit", "limit": { "resetAt": reset, "auto": auto, "at": "2026-12-12T06:49:00.000Z", "message": "limit" } }))
    }

    #[test]
    fn a_quiet_reply_that_worked_makes_a_paused_work_run_continue_now() {
        let now = super::super::followup::iso_ms("2026-12-12T08:00:00.000Z");
        let l = continue_now(&waiting("review", true, "2026-12-12T11:00:00.000Z"), now).expect("due now");
        // Due by the watcher's rule (reset + its delay <= now), the rest of the wait kept.
        let reset = super::super::followup::iso_ms(l["resetAt"].as_str().unwrap());
        assert!(reset + super::super::limit::CONTINUE_DELAY_MS <= now);
        assert_eq!(l["auto"], json!(true));
        assert_eq!(l["at"], json!("2026-12-12T06:49:00.000Z"));
    }

    #[test]
    fn no_early_continue_with_auto_off_a_reset_already_due_or_no_work_waiting() {
        let now = super::super::followup::iso_ms("2026-12-12T08:00:00.000Z");
        assert!(continue_now(&waiting("review", false, "2026-12-12T11:00:00.000Z"), now).is_none());
        assert!(continue_now(&waiting("review", true, "2026-12-12T07:00:00.000Z"), now).is_none());
        for status in ["backlog", "planning", "done"] {
            assert!(continue_now(&waiting(status, true, "2026-12-12T11:00:00.000Z"), now).is_none(), "{status}");
        }
        let mut other = waiting("review", true, "2026-12-12T11:00:00.000Z");
        other.insert("outcome".into(), json!("failed"));
        assert!(continue_now(&other, now).is_none());
    }

    #[test]
    fn a_chat_reply_that_stays_puts_back_every_outcome_but_a_limit() {
        assert_eq!(outcome_after_reply(&json!("limit")), Value::Null);
        assert_eq!(outcome_after_reply(&json!("done")), json!("done"));
        assert_eq!(outcome_after_reply(&Value::Null), Value::Null);
    }
}

#[cfg(test)]
mod one_session_prompt_tests {
    use super::super::board::{ActiveRun, RunLoopDeps, RunLoopOptions, RunSt};
    use super::super::types::Chat;
    use super::*;
    use crate::api::StandIn;
    use crate::core::{Core, Services};
    use crate::families::Families;
    use crate::git::landing::Git;
    use crate::git::ops::mem::MemBoard;
    use tokio::sync::watch;

    fn board() -> (tempfile::TempDir, Arc<Core>, Arc<RunLoop>) {
        let d = tempfile::tempdir().unwrap();
        let project = d.path().join("project");
        std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let profile = json!({ "name": "B", "slug": "b", "path": project, "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" });
        std::fs::write(d.path().join("profiles/b/profile.json"), profile.to_string()).unwrap();
        let mem = MemBoard::default();
        mem.profiles.lock().push(profile);
        let core = Core::new(d.path(), Services::stand_ins());
        let runs = RunLoop::new(RunLoopDeps {
            root: d.path().to_path_buf(),
            tickets: core.tickets.clone(),
            bus: core.bus.clone(),
            families: Families::new(core.tickets.clone(), core.reads.clone()),
            git: Git::new(d.path(), Arc::new(mem)),
            sessions: Arc::new(StandIn),
            huddles: Arc::new(StandIn),
            browsers: None,
            devices: Arc::new(StandIn),
            satellite: Arc::new(StandIn),
            opts: RunLoopOptions::new("/nonexistent/claude-for-tests"),
        });
        (d, core, runs)
    }

    fn make(core: &Core, fields: Value) -> String {
        let mut m = Map::new();
        m.insert("title".into(), "Small".into());
        m.insert("body".into(), "Change one line.".into());
        let id = core.tickets.create("b", m).unwrap().id.clone();
        core.tickets.patch("b", &id, fields.as_object().unwrap().clone()).unwrap();
        id
    }

    /// The prompt a run of `id` would get, in a plain folder edited in place.
    async fn prompt_of(runs: &Arc<RunLoop>, id: &str, chat: Option<Chat>, existed: bool) -> (String, bool) {
        let st = RunSt { chat, ..Default::default() };
        let run = Arc::new(ActiveRun { slug: "b".into(), id: id.into(), no_edit: false, st: Mutex::new(st), done: watch::channel(false).0 });
        let dir = runs.board_path("b").map(PathBuf::from).unwrap();
        let session = Session { dir, session_id: "s-1".into(), existed, is_git: false, repo: RepoKind::Plain, in_place: true };
        let me = runs.clone();
        let pv = me.provider.clone();
        let p = tokio::task::spawn_blocking(move || me.prepare(&run, &session, None, pv)).await.unwrap().unwrap();
        (p.prompt, p.one_session_start)
    }

    /// The first message after a lost session is a raw one (a follow-up, a huddle's, a restart's): it still carries the
    /// old chat, and the run is marked as having carried it (`carryChat` then goes, and the divider says so).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_raw_first_message_after_a_lost_session_carries_the_old_chat() {
        let (_d, core, runs) = board();
        let lost = json!({ "status": "review", "runCount": 2, "sessionStarted": false, "freshSession": true, "carryChat": true,
            "earlierSessions": [{ "sessionId": "s-old", "endedAt": "2026-12-01T00:00:00.000Z", "lost": true }] });
        let id = make(&core, lost);
        let ev = |ty: &str, uuid: &str, text: &str| json!({ "run": 1, "at": "2026-10-23T03:53:18Z", "event": { "type": ty, "session_id": "s-old", "uuid": uuid,
            "timestamp": "2026-10-23T03:53:18.000Z", "parent_tool_use_id": null, "message": { "role": ty, "content": [{ "type": "text", "text": text }] } } });
        let log = [ev("user", "u1", "The counter is 155 x 100 cm"), ev("assistant", "a1", "Noted: RM5,300.")].iter().map(|l| format!("{l}\n")).collect::<String>();
        let dir = core.tickets.ticket_dir("b", &id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("activity.jsonl"), log).unwrap();
        let raw = Chat { text: "Follow-up: check the reply".into(), mode: "act".into(), raw: true, follow_up: true, ..Default::default() };
        let st = RunSt { chat: Some(raw), ..Default::default() };
        let run = Arc::new(ActiveRun { slug: "b".into(), id: id.clone(), no_edit: false, st: Mutex::new(st), done: watch::channel(false).0 });
        let session = Session { dir: runs.board_path("b").map(PathBuf::from).unwrap(), session_id: "s-new".into(), existed: false, is_git: false, repo: RepoKind::Plain, in_place: true };
        let (me, pv) = (runs.clone(), runs.provider.clone());
        let p = tokio::task::spawn_blocking(move || me.prepare(&run, &session, None, pv)).await.unwrap().unwrap();
        assert!(p.prompt.starts_with("Follow-up: check the reply"), "{}", p.prompt);
        assert!(p.prompt.contains("The counter is 155 x 100 cm"), "{}", p.prompt);
        assert!(p.fresh_chat && p.carried);
        // Without a lost session a raw message is still sent as written.
        assert!(!fresh_context_for(true, false, false));
        assert!(fresh_context_for(true, false, true) && fresh_context_for(false, false, false) && fresh_context_for(true, true, false));
    }

    /// The check after a late restart in a fresh chat knows what to check, the ticket, its last result and the rules for
    /// where it works, so it can fix what it finds.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_late_check_in_a_fresh_chat_gets_the_ticket_and_the_rules() {
        let (_d, core, runs) = board();
        let id = make(&core, json!({ "status": "review", "outcome": "done", "runCount": 2, "sessionStarted": false, "freshSession": true, "freshAuto": true }));
        runs.note("b", &id, "Built it; the restart is pending.");
        let raw = Chat { text: "Follow-up: open the cart".into(), mode: "act".into(), raw: true, follow_up: true, ..Default::default() };
        let (p, _) = prompt_of(&runs, &id, Some(raw), false).await;
        assert!(p.starts_with("Follow-up: open the cart"), "{p}");
        for part in ["Change one line.", "Built it; the restart is pending.", "# Where things stand", "# Rules", "search_chat"] {
            assert!(p.contains(part), "{part} is missing: {p}");
        }
    }

    /// A ticket from before `sessionStarted` whose file is gone is continued like any other once it has run; a new
    /// ticket, a fresh chat or session and a linked folder aren't.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_lost_session_is_found_without_the_session_started_field() {
        let (_d, core, _runs) = board();
        let lost = |fields: Value| lost_candidate(&core.tickets.get("b", &make(&core, fields)).unwrap());
        assert!(lost(json!({ "status": "done", "runCount": 3 })), "an old ticket that ran");
        assert!(lost(json!({ "status": "review", "runCount": 1, "sessionStarted": true })));
        assert!(!lost(json!({ "status": "ready" })), "a new ticket");
        assert!(!lost(json!({ "status": "review", "runCount": 2, "sessionStarted": false })));
        assert!(!lost(json!({ "status": "review", "runCount": 2, "sessionStarted": true, "freshSession": true })));
        assert!(!lost(json!({ "status": "review", "runCount": 2, "workdir": "/tmp/x" })));
    }

    fn act(text: &str) -> Chat {
        Chat { text: text.into(), mode: "act".into(), user: true, ..Default::default() }
    }

    /// The follow-up stays until the AI's process has the note: a run that never gets that far leaves it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_run_after_the_restart_its_follow_up_waited_for_hears_it_and_keeps_it_until_it_starts() {
        let (_d, core, runs) = board();
        let follow = json!({ "dueAt": "2099-01-01T10:00:00.000Z", "note": "check the live page", "cancelOnReply": true, "setAt": "2026-12-01T10:00:00.000Z", "wait": { "kind": "restart" } });
        let id = make(&core, json!({ "status": "in_progress", "runCount": 1, "sessionStarted": true, "followUp": follow }));
        let raw = |text: &str| Chat { text: text.into(), mode: "act".into(), raw: true, ..Default::default() };
        // Carrying on by itself, and a main ticket woken for its plan.
        for chat in [None, Some(raw(&crate::prompts::chat::interrupted_prompt())), Some(raw("What happened on the plan since"))] {
            let (prompt, _) = prompt_of(&runs, &id, chat, true).await;
            assert!(prompt.contains("The board restarted") && prompt.contains("check the live page"), "{prompt}");
            assert!(core.tickets.get("b", &id).unwrap().is("followUp"));
        }
        // The user's own message isn't mixed with it.
        let (prompt, _) = prompt_of(&runs, &id, Some(act("Hi")), true).await;
        assert!(!prompt.contains("check the live page"), "{prompt}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_fresh_work_session_after_planning_gets_the_notes_line_only_when_notes_md_exists() {
        let (_d, core, runs) = board();
        let fresh = json!({ "status": "in_progress", "freshSession": true, "freshFromPlanning": true });
        let id = make(&core, fresh.clone());
        let (prompt, _) = prompt_of(&runs, &id, None, false).await;
        assert!(prompt.contains("Board started work on the ticket"));
        assert!(!prompt.contains("Your research notes from Planning"), "{prompt}");
        let notes = runs.outputs_dir("b", &id).join("notes.md");
        std::fs::create_dir_all(notes.parent().unwrap()).unwrap();
        std::fs::write(&notes, "# Notes\n").unwrap();
        let (prompt, _) = prompt_of(&runs, &id, None, false).await;
        assert!(prompt.contains(&super::super::rules::planning_notes_line(&notes.to_string_lossy())), "{prompt}");
        // Not a fresh session after Planning: no line, even with the file.
        let other = make(&core, json!({ "status": "in_progress", "runCount": 1, "sessionStarted": true }));
        let notes2 = runs.outputs_dir("b", &other).join("notes.md");
        std::fs::create_dir_all(notes2.parent().unwrap()).unwrap();
        std::fs::write(&notes2, "# Notes\n").unwrap();
        let (prompt, _) = prompt_of(&runs, &other, None, true).await;
        assert!(!prompt.contains("Your research notes from Planning"), "{prompt}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_first_run_after_the_switch_gets_the_one_session_line_as_a_work_run_or_a_chat_reply() {
        let (_d, core, runs) = board();
        let switched = json!({ "status": "ready", "oneSessionStart": true, "runCount": 2, "sessionStarted": true });
        // A work run: the plain first-run prompt and the line, in the session the main ticket used.
        let work = make(&core, switched.clone());
        let (prompt, marked) = prompt_of(&runs, &work, None, true).await;
        assert!(marked);
        assert!(prompt.contains("Board started work on the ticket") && prompt.contains(super::super::rules::ONE_SESSION_LINE), "{prompt}");
        // Parallel work only as tasks, chosen before the work started; extra agents only search and read.
        assert_eq!(prompt.matches(crate::prompts::main_role::PARALLEL_RULE).count(), 1, "{prompt}");
        // A chat reply first: the same news, with where it works and how it lands (plain folder rules).
        let chat = make(&core, switched);
        let (prompt, marked) = prompt_of(&runs, &chat, Some(act("Please go ahead")), true).await;
        assert!(marked);
        let pt = prompt_ticket(&core.tickets.get("b", &chat).unwrap());
        let want = super::super::rules::one_session_chat_line(&crate::prompts::rules::where_rule(&pt, "plain", false, true), &crate::prompts::rules::land_rule("plain", true, false, None));
        assert!(prompt.contains(&want), "{prompt}");
        assert!(prompt.contains("You are working directly in the project folder. It has no version history"));
        assert_eq!(prompt.matches(crate::prompts::main_role::PARALLEL_RULE).count(), 1, "{prompt}");
        // Without the mark (or for a Planning chat) nothing is added.
        let plain = make(&core, json!({ "status": "review", "runCount": 2, "sessionStarted": true }));
        let (prompt, marked) = prompt_of(&runs, &plain, Some(act("Hi")), true).await;
        assert!(!marked && !prompt.contains("This ticket now runs as one session"));
        let planning = make(&core, json!({ "status": "planning", "oneSessionStart": true, "runCount": 2, "sessionStarted": true }));
        let refine = Chat { text: "Hi".into(), mode: "refine".into(), user: true, ..Default::default() };
        let (prompt, marked) = prompt_of(&runs, &planning, Some(refine), true).await;
        assert!(!marked && !prompt.contains("This ticket now runs as one session"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_chat_message_sends_the_full_rules_once_per_conversation() {
        let (_d, core, runs) = board();
        let id = make(&core, json!({ "status": "review", "runCount": 1, "sessionStarted": true }));
        let full_marker = "Act on the message as you would in an interactive session";
        let (first, _) = prompt_of(&runs, &id, Some(act("Hi")), true).await;
        assert!(first.contains(full_marker), "{first}");
        // Same session and rules: a short note, which still asks for the result line.
        let (second, _) = prompt_of(&runs, &id, Some(act("And now?")), true).await;
        assert!(second.starts_with("And now?") && !second.contains(full_marker) && second.contains("CKANBAN_RESULT"), "{second}");
        assert!(second.len() * 3 < first.len());
        // Another mode means other rules: full again.
        let refine = Chat { text: "Plan it".into(), mode: "refine".into(), user: true, ..Default::default() };
        let (third, _) = prompt_of(&runs, &id, Some(refine), true).await;
        assert!(third.contains("You are helping the user shape this ticket"), "{third}");
        // Claude summarized the conversation (or it was rewound): the board forgets, and sends them in full.
        core.tickets.patch("b", &id, json!({ "chatRules": null }).as_object().unwrap().clone()).unwrap();
        let (fourth, _) = prompt_of(&runs, &id, Some(act("Hi")), true).await;
        assert!(fourth.contains(full_marker));
        // A conversation that doesn't exist yet always gets them.
        let (fresh, _) = prompt_of(&runs, &id, Some(act("Hi")), false).await;
        assert!(fresh.contains(full_marker));
    }

    /// `prompt_of` in the conversation `sid`, with the AI answering: what it got is noted as in a real run.
    async fn sent(runs: &Arc<RunLoop>, id: &str, chat: Option<Chat>, existed: bool, sid: &str) -> String {
        let st = RunSt { chat, ..Default::default() };
        let run = Arc::new(ActiveRun { slug: "b".into(), id: id.into(), no_edit: false, st: Mutex::new(st), done: watch::channel(false).0 });
        let dir = runs.board_path("b").map(PathBuf::from).unwrap();
        let session = Session { dir, session_id: sid.into(), existed, is_git: false, repo: RepoKind::Plain, in_place: true };
        let (me, pv) = (runs.clone(), runs.provider.clone());
        let p = tokio::task::spawn_blocking(move || me.prepare(&run, &session, None, pv)).await.unwrap().unwrap();
        if let Some(d) = &p.described {
            runs.patch_quiet("b", id, obj(json!({ "descriptionSent": crate::prompts::chat::description_mark(sid, d) })));
        }
        p.prompt
    }

    /// A ticket sent back brings its description once when it changed since this conversation last got it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_ticket_sent_back_brings_its_changed_description_once() {
        const NEWS: &str = "The description changed since you last got it. This is the current one; it replaces the old one, so check your plan and any work under way against it:\n";
        let (_d, core, runs) = board();
        let parent = make(&core, json!({ "main": true, "status": "in_progress" }));
        let kinds = [
            ("plain", json!({ "status": "in_progress" })),
            ("main", json!({ "status": "in_progress", "main": true })),
            ("task", json!({ "status": "in_progress", "tool": true, "parentId": parent, "kind": "build" })),
        ];
        let body = |id: &str, text: &str| core.tickets.patch("b", id, obj(json!({ "body": text }))).unwrap();
        for (kind, fields) in kinds {
            let id = make(&core, fields);
            let first = sent(&runs, &id, None, false, "s-1").await;
            assert!(first.contains("Change one line.") && !first.contains(NEWS), "{kind}: {first}");
            core.tickets.patch("b", &id, obj(json!({ "runCount": 1, "sessionStarted": true }))).unwrap();

            // Unchanged: today's prompt.
            let today = sent(&runs, &id, None, true, "s-1").await;
            assert!(today.contains("- (no new comments; continue the task)\n\nContinue working on the ticket") && !today.contains("Change one line."), "{kind}: {today}");

            // Changed: the new text goes along, between the feedback and "Continue working", and nothing else is new.
            body(&id, "Change two lines instead.");
            let changed = sent(&runs, &id, None, true, "s-1").await;
            assert_eq!(changed.replace(&format!("{NEWS}Change two lines instead.\n\n"), ""), today, "{kind}");
            assert_eq!(changed.matches("Change two lines instead.").count(), 1, "{kind}: {changed}");
            // Sent back again: it has it.
            assert_eq!(sent(&runs, &id, None, true, "s-1").await, today, "{kind}");

            // Emptied.
            body(&id, "");
            assert!(sent(&runs, &id, None, true, "s-1").await.contains(&format!("{NEWS}(empty)\n\nContinue working")), "{kind}");

            // Another conversation, or a ticket from before the field: nothing is known, so nothing is said the first time,
            // but from then on a change is told.
            body(&id, "A third text.");
            assert_eq!(sent(&runs, &id, None, true, "s-2").await, today, "{kind}");
            core.tickets.patch("b", &id, obj(json!({ "descriptionSent": null }))).unwrap();
            assert_eq!(sent(&runs, &id, None, true, "s-1").await, today, "{kind}");
            body(&id, "A fourth text.");
            assert!(sent(&runs, &id, None, true, "s-1").await.contains(&format!("{NEWS}A fourth text.\n\nContinue working")), "{kind}: known since the last one");
        }
    }

    /// A rewind may cut off the message that held the description, and a lost conversation is gone: the board forgets.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_rewind_or_a_lost_session_forgets_which_description_was_sent() {
        let (_d, core, runs) = board();
        let had = || make(&core, json!({ "status": "review", "runCount": 1, "sessionId": "s-1", "sessionStarted": true, "descriptionSent": "s-1|0123456789abcdef" }));
        let forgot = |id: &str| core.tickets.get("b", id).unwrap().s("descriptionSent").is_none();
        let id = had();
        assert!(!forgot(&id));
        runs.rewound("b", &id, false, None, None).unwrap();
        assert!(forgot(&id), "rewind");
        let id = had();
        runs.continue_lost("b", &core.tickets.get("b", &id).unwrap(), "Claude").unwrap();
        assert!(forgot(&id), "lost session");
    }

    /// Every prompt that holds the whole description counts as having told it, and no other does.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_board_notes_which_prompts_held_the_description() {
        let (_d, core, runs) = board();
        let told = |id: &str| core.tickets.get("b", id).unwrap().s("descriptionSent").map(str::to_string);
        let refine = |text: &str| Chat { mode: "refine".into(), ..act(text) };
        let ran = json!({ "status": "review", "runCount": 1, "sessionStarted": true });
        let parent = make(&core, json!({ "main": true, "status": "in_progress" }));
        let task = json!({ "status": "review", "runCount": 1, "sessionStarted": true, "tool": true, "parentId": parent, "kind": "build" });
        let cases = [
            ("first run", json!({ "status": "in_progress" }), None, false, true),
            ("fresh session", json!({ "status": "in_progress", "runCount": 2, "freshSession": true }), None, false, true),
            ("one session", json!({ "status": "ready", "runCount": 2, "sessionStarted": true, "oneSessionStart": true }), None, true, true),
            ("planning message", json!({ "status": "planning" }), Some(refine("Hi")), false, true),
            ("fresh chat", json!({ "status": "review", "runCount": 2, "freshSession": true }), Some(act("Hi")), false, true),
            ("message in Review", ran.clone(), Some(act("Hi")), true, false),
            ("raw message", ran, Some(Chat { raw: true, ..act("Hi") }), true, false),
            // Its context goes into that turn's instructions, not into the conversation.
            ("slash command", json!({ "status": "planning" }), Some(Chat { slash: Some("prompt".into()), ..refine("/review") }), true, false),
            ("message to a task", task, Some(refine("Hi")), true, false),
        ];
        for (what, fields, chat, existed, want) in cases {
            let id = make(&core, fields);
            let prompt = sent(&runs, &id, chat, existed, "s-1").await;
            assert_eq!(prompt.contains("Change one line."), want, "{what}: {prompt}");
            assert_eq!(told(&id).is_some_and(|m| m.starts_with("s-1|")), want, "{what}");
        }
        // The short note of a second Planning message holds it too.
        let id = make(&core, json!({ "status": "planning", "sessionStarted": true }));
        sent(&runs, &id, Some(refine("Hi")), true, "s-1").await;
        let before = told(&id);
        core.tickets.patch("b", &id, obj(json!({ "body": "Rewritten." }))).unwrap();
        let brief = sent(&runs, &id, Some(refine("And now?")), true, "s-1").await;
        assert!(brief.contains("Rewritten.") && told(&id) != before, "{brief}");
    }

    /// Tracking only: a question the run ends with shows no alert, so a message to a tracked ticket says so, with the
    /// full rules and with the short ones. The rules themselves stay as sent (`chatRules`).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_message_to_a_tracked_ticket_says_that_its_questions_show_no_alert() {
        let (_d, core, runs) = board();
        let line = "This ticket is on Tracking only: a question or a step for the user that you end with shows no alert and isn't in Need me.";
        let full_marker = "Act on the message as you would in an interactive session";
        let id = make(&core, json!({ "status": "review", "runCount": 1, "sessionStarted": true }));
        let set = |v: Value| core.tickets.patch("b", &id, json!({ "tracking": v }).as_object().unwrap().clone()).unwrap();
        let rules = || core.tickets.get("b", &id).unwrap().get("chatRules").cloned();
        let on = json!({ "on": true, "since": "2026-12-01T10:00:00.000Z" });

        // Not tracked: no line.
        let (plain, _) = prompt_of(&runs, &id, Some(act("Hi")), true).await;
        assert!(plain.contains(full_marker) && !plain.contains("Tracking only: a question"), "{plain}");
        let key = rules();
        assert!(key.is_some());

        // Turned on: the short rules and the line, once; the rules aren't sent again, nor when it is turned off.
        set(on.clone());
        let (brief, _) = prompt_of(&runs, &id, Some(act("And now?")), true).await;
        assert!(brief.starts_with("And now?") && !brief.contains(full_marker), "{brief}");
        assert_eq!(brief.matches(line).count(), 1, "{brief}");
        assert_eq!(rules(), key);
        set(Value::Null);
        let (off, _) = prompt_of(&runs, &id, Some(act("Thanks")), true).await;
        assert!(!off.contains(full_marker) && !off.contains("Tracking only: a question"), "{off}");
        assert_eq!(rules(), key);

        // Tracked with the full rules, also when another ticket sent the message.
        set(on.clone());
        core.tickets.patch("b", &id, json!({ "chatRules": null }).as_object().unwrap().clone()).unwrap();
        let other = Chat { user: false, ..act("News from the other ticket") };
        let (full, _) = prompt_of(&runs, &id, Some(other), true).await;
        assert!(full.contains(full_marker), "{full}");
        assert_eq!(full.matches(line).count(), 1, "{full}");
        assert_eq!(rules(), key);

        // A slash command goes as typed.
        let slash = Chat { slash: Some("prompt".into()), ..act("/review") };
        let (cmd, _) = prompt_of(&runs, &id, Some(slash), true).await;
        assert!(!cmd.contains("Tracking only: a question"), "{cmd}");

        // A follow-up that wakes it breaks through by itself, also when the user has opened the ticket meanwhile.
        let wake = || Chat { user: false, follow_up: true, ..act("Follow-up: check the reply") };
        for tracking in [json!({ "on": true, "since": "2026-12-01T10:00:00.000Z", "wokeAt": "2026-12-02T10:00:00.000Z" }), on] {
            set(tracking);
            for raw in [true, false] {
                let (woke, _) = prompt_of(&runs, &id, Some(Chat { raw, ..wake() }), true).await;
                assert!(!woke.contains("Tracking only: a question"), "{woke}");
            }
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unattended_tool_ticket_asks_for_the_recall_without_the_user() {
        let (_d, core, runs) = board();
        runs.set_recall(Arc::new(|_: &str, _: &Map<String, Value>, with_user: bool, _: &str| format!("RECALL with_user={with_user}")));
        let main = make(&core, json!({ "main": true, "status": "in_progress" }));
        let tool = make(&core, json!({ "tool": true, "parentId": main, "kind": "build", "status": "in_progress" }));
        let (prompt, _) = prompt_of(&runs, &tool, None, false).await;
        assert!(prompt.contains("You are an autonomous agent working a tool ticket") && prompt.contains("RECALL with_user=false"), "{prompt}");
        // A "with you" step talks to the user, and so does a chat with any tool ticket.
        let live = make(&core, json!({ "tool": true, "parentId": main, "kind": "with_you", "status": "in_progress" }));
        let (prompt, _) = prompt_of(&runs, &live, None, false).await;
        assert!(prompt.contains("RECALL with_user=true"), "{prompt}");
        let (prompt, _) = prompt_of(&runs, &tool, Some(act("Why did you stop?")), false).await;
        assert!(!prompt.contains("RECALL with_user=false"), "{prompt}");
        // The main ticket gets everything.
        let (prompt, _) = prompt_of(&runs, &main, None, false).await;
        assert!(prompt.contains("RECALL with_user=true"), "{prompt}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn personal_ticket_refreshes_notes_on_resume() {
        use crate::team::bots::{Agent, Page, Profile, Store};
        let (d, core, runs) = board();
        let store = Store::new(d.path());
        store.initialize().unwrap();
        let id = store.put(store.list(None).unwrap().revision, None, Profile {
            name: "mia".into(), label: "Mia".into(), does: String::new(),
            agent: Agent { provider: "claude".into(), model: None, effort: None },
        }, &[]).unwrap();
        let rev = store.get(&id, Page::Soul).unwrap().revision;
        store.update(&id, Page::Soul, rev, "Speak quietly".into()).unwrap();
        store.update(&id, Page::BoardSoul("elsewhere"), 0, "Other project".into()).unwrap();
        let ticket = make(&core, json!({"status":"review","teammate":id,"runCount":1}));
        let (first, _) = prompt_of(&runs, &ticket, Some(act("Hi")), false).await;
        assert!(first.contains("Speak quietly") && !first.contains("Other project"), "{first}");
        store.update(&id, Page::Soul, rev+1, "Use short words".into()).unwrap();
        let (next, _) = prompt_of(&runs, &ticket, Some(act("Again")), true).await;
        assert!(next.contains("Use short words") && !next.contains("Speak quietly"), "{next}");
        // Emptied: still sent, so the copy above no longer counts.
        store.update(&id, Page::Soul, rev+2, String::new()).unwrap();
        let (emptied, _) = prompt_of(&runs, &ticket, Some(act("Once more")), true).await;
        assert!(emptied.contains("What you remember") && emptied.contains("These replace earlier copies") && !emptied.contains("Use short words"), "{emptied}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_teammate_with_nothing_written_sends_no_note() {
        use crate::team::bots::{Agent, Page, Profile, Store};
        let (d, core, runs) = board();
        let store = Store::new(d.path());
        store.initialize().unwrap();
        let id = store.put(store.list(None).unwrap().revision, None, Profile {
            name: "mia".into(), label: "Mia".into(), does: String::new(),
            agent: Agent { provider: "claude".into(), model: None, effort: None },
        }, &[]).unwrap();
        assert_eq!(store.get(&id, Page::Soul).unwrap().revision, 0);
        let ticket = make(&core, json!({"status":"review","teammate":id,"runCount":1}));
        let (none, _) = prompt_of(&runs, &ticket, Some(act("Hi")), false).await;
        assert!(!none.contains("What you remember") && !none.contains("Project Soul") && !none.ends_with('\n'), "{none}");
        // The project's page alone is enough.
        store.update(&id, Page::BoardSoul("b"), 0, "Speak quietly".into()).unwrap();
        let (one, _) = prompt_of(&runs, &ticket, Some(act("Again")), true).await;
        assert!(one.contains("What you remember") && one.contains("Speak quietly"), "{one}");
    }

    /// Its one-line job is all a teammate has until somebody writes it instructions, so a ticket run is told it, once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_ticket_run_is_told_its_teammates_job() {
        use crate::team::bots::{Agent, Page, Profile, Store};
        let (d, core, runs) = board();
        let store = Store::new(d.path());
        store.initialize().unwrap();
        let profile = |name: &str, does: &str| Profile {
            name: name.into(), label: name.into(), does: does.into(),
            agent: Agent { provider: "claude".into(), model: None, effort: None },
        };
        let put = |p: Profile| store.put(store.list(None).unwrap().revision, None, p, &[]).unwrap();
        let mia = put(profile("mia", "Counts every apple twice"));
        let bare = put(profile("ben", ""));
        let plain = put(profile("ada", crate::team::ai_rows::AI_DOES));
        let ticket = make(&core, json!({ "status": "review", "teammate": mia, "runCount": 1 }));
        let old = make(&core, json!({ "status": "review", "teammate": mia, "teammatePrompt": "First words", "runCount": 1 }));
        let quiet = [&bare, &plain].map(|who| make(&core, json!({ "status": "review", "teammate": who, "runCount": 1 })));
        let team = Arc::new(crate::team::Team::new(d.path()));
        core.tickets.set_team(team.clone());
        runs.set_team(team);
        let told = |id: &str| runs.desk_instructions("b", &core.tickets.get("b", id).unwrap()).unwrap();
        let words = told(&ticket);
        assert!(words.starts_with("# You are @mia\n") && words.matches("Counts every apple twice").count() == 1, "{words}");
        // With instructions it is still told once: they come in the message, the job doesn't.
        store.update(&mia, Page::Soul, 0, "Speak quietly".into()).unwrap();
        let (prompt, _) = prompt_of(&runs, &ticket, Some(act("Hi")), false).await;
        assert!(prompt.contains("Speak quietly") && !prompt.contains("Counts every apple"), "{prompt}");
        // Words an older version saved on the ticket stay, beside the job.
        let own = told(&old);
        assert!(own.contains("Counts every apple twice") && own.ends_with("First words"), "{own}");
        // Nothing written, or only what every AI's own teammate says: no line.
        for id in &quiet {
            let words = told(id);
            assert!(!words.contains("Your job"), "{words}");
        }
    }

    /// An older version saved a teammate's instructions on each of its tickets. The upgrade gave it a permanent ID: such
    /// a ticket keeps its own words, once, and one without any gets the teammate's.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_old_ticket_of_a_brought_teammate_keeps_the_words_it_was_saved_with() {
        let (d, core, runs) = board();
        let rows = json!([{ "name": "eve", "label": "Eve", "prompt": "Newer words", "provider": "claude" }]);
        std::fs::write(d.path().join("huddle-presets.json"), rows.to_string()).unwrap();
        let store = crate::team::bots::Store::new(d.path());
        store.initialize().unwrap();
        let id = store.list(None).unwrap().bots[0].id.clone();
        let old = make(&core, json!({ "status": "review", "teammate": "eve", "teammatePrompt": "First words", "runCount": 1 }));
        let bare = make(&core, json!({ "status": "review", "teammate": "eve", "runCount": 1 }));
        let new = make(&core, json!({ "status": "review", "teammate": id, "runCount": 1 }));
        let team = Arc::new(crate::team::Team::new(d.path()));
        core.tickets.set_team(team.clone());
        runs.set_team(team);
        assert_eq!(runs.at_desk("b", &core.tickets.get("b", &old).unwrap()).unwrap().name, id);
        let (prompt, _) = prompt_of(&runs, &old, Some(act("Hi")), false).await;
        assert!(!prompt.contains("Newer words"), "{prompt}");
        let told = runs.desk_instructions("b", &core.tickets.get("b", &old).unwrap()).unwrap();
        assert!(told.contains("You are @eve") && told.contains("First words"), "{told}");
        assert!(prompt_of(&runs, &bare, Some(act("Hi")), false).await.0.contains("Newer words"));
        assert!(prompt_of(&runs, &new, Some(act("Hi")), false).await.0.contains("Newer words"));
    }

    /// A run gets the board's memory, the same whoever works it. A chat message that starts a new conversation outside
    /// Planning gets it once, with the lines for runs with the user only where the user is there.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_new_conversation_gets_the_boards_memory_once() {
        let (d, core, runs) = board();
        let put = |f: &str, t: &str| {
            let p = d.path().join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, t).unwrap();
        };
        put("profiles/b/learned-rules.md", "- Shared line <!-- by you, for all runs -->\n- Ask first <!-- by you, for runs with you -->\n");
        put("profiles/b/memory-facts.json", r#"{"version":1,"facts":[{"id":"f_1","topic":"Shop","title":"Opening hours","text":"Nine to six.","by":"you"}]}"#);
        runs.set_recall(Arc::new(|_: &str, _: &Map<String, Value>, _: bool, ai: &str| format!("RECALL for {ai}")));
        let ai = make(&core, json!({ "status": "in_progress" }));
        assert!(prompt_of(&runs, &ai, None, false).await.0.contains("RECALL for claude"));
        let mia = make(&core, json!({ "status": "in_progress", "teammate": "mia" }));
        assert!(prompt_of(&runs, &mia, None, false).await.0.contains("RECALL for claude"), "whoever sits there: the AI it runs on");

        // A fresh chat in Review: in the first message only.
        let review = make(&core, json!({ "status": "review", "runCount": 1, "teammate": "mia" }));
        let (first, _) = prompt_of(&runs, &review, Some(act("Hi")), false).await;
        assert!(first.contains("- Shared line\n- Ask first") && first.contains("- [f_1] Opening hours"), "{first}");
        assert!(!first.contains("Nine to six"), "{first}");
        let (next, _) = prompt_of(&runs, &review, Some(act("And?")), true).await;
        assert!(!next.contains("Shared line") && !next.contains("Opening hours"), "{next}");
        // The user's message to a tool ticket: the user is there.
        let main = make(&core, json!({ "main": true, "status": "in_progress" }));
        let tool = make(&core, json!({ "tool": true, "parentId": main, "kind": "build", "status": "in_progress" }));
        let (p, _) = prompt_of(&runs, &tool, Some(act("Why did you stop?")), false).await;
        assert!(p.contains("- Ask first") && p.contains("[f_1]") && !p.contains("RECALL"), "{p}");
        // Planning has it in the block of its first prompt: not twice.
        let plan = make(&core, json!({ "status": "planning" }));
        let refine = Chat { text: "Plan it".into(), mode: "refine".into(), user: true, ..Default::default() };
        let (p, _) = prompt_of(&runs, &plan, Some(refine), false).await;
        assert!(p.contains("RECALL for claude") && !p.contains("Shared line"), "{p}");
    }
}
