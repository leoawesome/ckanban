//! The run loop's routes in board mode (Bun's `ticket-cards.ts` chat and queue, `ticket-actions.ts` ask, stop, cap,
//! stall, limit, fresh session, take over, fresh chat, setup, `ticket-info.ts` follow-up, `ticket-files.ts` workflow
//! stop). They run inside `tickets::routes::Writes::answer`, after its gate, on a blocking thread; the ticket exists.

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{RunError, RunLoop, obj, ts};
use super::followups::FollowSet;
use crate::tickets::sent_ids::{self, Sent};
use super::types::ChatOptions;
use super::writer::{By, Writer};
use crate::tickets::rights::{Who, split_run};
use crate::tickets::routes::{Reply, Req, Writes, body_obj};
use crate::tickets::writer::{Refusal, bad, block};

pub use crate::tickets::upper_routes::runloop_wanted as wanted;

fn err(e: RunError) -> Refusal {
    (e.status, e.message)
}

/// Bun's `catch (e) { if (e instanceof ConflictError) throw e; throw new HttpError(status, e.message) }`.
fn or(status: u16) -> impl Fn(RunError) -> Refusal {
    move |e| if e.is_conflict() { (409, e.message) } else { (status, e.message) }
}

fn s(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(v) => crate::runs::js::to_string(v),
    }
}

/// `runTicket(req, slug)`: the run's ticket when it runs on this board.
fn run_ticket(req: &Req, slug: &str) -> Option<String> {
    let (s, id) = split_run(req.run.as_deref()?);
    (s == slug && !id.is_empty()).then_some(id)
}

/// Writes on the ticket which run or chat of the board did `what` ("Pull request merged"); nothing for the user.
pub(super) fn credit(runs: &RunLoop, req: &Req, slug: &str, id: &str, what: &str) {
    if let Some(live) = &req.live {
        let who = Who { tickets: &runs.tickets, hooks: runs.tickets.hooks() };
        runs.note(slug, id, &format!("{what} {}.", who.by(live, slug)));
    }
}

/// Whether this request starts the ticket's work (None: it doesn't), and whether it does so by ending a run that works
/// now. A chat message has its own call of the guard (`chat`).
fn starts(req: &Req, rest: &[&str]) -> Option<bool> {
    if req.method != "POST" {
        return None;
    }
    let b = || body_obj(req).unwrap_or_default();
    let action = |want: &str| b().get("action").and_then(Value::as_str) == Some(want);
    match rest {
        ["done-check"] => action("retry").then_some(false),
        ["queued", _] | ["pr", "resolve-conflicts" | "send-failures"] | ["fresh-session" | "take-over"] | ["follow-up", ..] => Some(false),
        ["stall"] => action("restart").then_some(true),
        ["limit"] => (action("continue") || b().get("auto") == Some(&Value::Bool(true))).then_some(false),
        ["handoff"] | ["desk", "resume" | "carry" | "undo" | "wait" | "try-now"] => Some(true),
        _ => None,
    }
}

pub fn answer(runs: &Arc<RunLoop>, w: &Writes, req: &Req, slug: &str, id: &str, rest: &[&str]) -> Result<Reply, Refusal> {
    match starts(req, rest) {
        Some(restarts) => {
            let who = Who { tickets: &runs.tickets, hooks: runs.tickets.hooks() };
            who.starting(req.caller(), slug, id, restarts, || route(runs, w, req, slug, id, rest))
        }
        None => route(runs, w, req, slug, id, rest),
    }
}

fn route(runs: &Arc<RunLoop>, w: &Writes, req: &Req, slug: &str, id: &str, rest: &[&str]) -> Result<Reply, Refusal> {
    let view = |id: &str| w.view_now_pub(slug, id);
    let m = req.method.as_str();
    // A tap on the Chat page counts only for the question it stood under.
    if matches!(rest, ["done-check"] | ["desk", "try-now"])
        && let Some(asked) = body_obj(req).unwrap_or_default().get("answers").and_then(Value::as_str)
        && let Some(t) = runs.tickets.get(slug, id)
    {
        let session = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| runs.sessions.summary(s));
        if let Some(no) = crate::index::reply_here::moved_on(&t, session.as_ref(), runs.is_running(slug, id), Some(asked)) {
            return Err(no);
        }
    }
    match rest {
        ["chat"] => chat(runs, w, req, slug, id),
        ["look-decide"] => {
            let by = Who { tickets: &runs.tickets, hooks: runs.tickets.hooks() }.start_by(req.caller(), slug, Some(id), None)?;
            let text = s(body_obj(req)?.get("answer")).to_string();
            let t = runs.look_decide(req.live.as_ref(), slug, id, &text, by.unwrap_or(Value::Null)).map_err(err)?;
            Ok(Reply::Json(202, json!({ "ticketId": t.id, "title": t.title })))
        }
        ["done-check"] => {
            req.no_strangers("Trying the done check again or marking the ticket done anyway")?;
            let b = body_obj(req)?;
            let action = s(b.get("action"));
            if action != "retry" && action != "override" {
                return Err(bad("action must be \"retry\" or \"override\""));
            }
            if runs.is_running(slug, id) {
                return Err((409, "the ticket is working right now".into()));
            }
            let t = runs.done_check_action(slug, id, action == "retry").map_err(err)?;
            if action == "override" && req.live.is_none() {
                runs.tickets.user_changed(slug, id);
            }
            credit(runs, req, slug, id, if action == "retry" { "Done check started again" } else { "Marked done without its done check" });
            Ok(Reply::Json(if action == "retry" { 202 } else { 200 }, w.view_pub(slug, &t)))
        }
        ["queued", msg] => {
            req.no_strangers("Changing, taking back or sending a waiting message")?;
            // The user's yes to a message holds the very text they approved: its card is where it changes.
            if m != "POST" && super::send_cards::is_yes(msg) {
                return Err((409, "This is the user's yes to a message. It changes only on the message's card.".into()));
            }
            let did = match m {
                "PATCH" => "Waiting message changed",
                "POST" => "Waiting message sent",
                _ => "Waiting message taken back",
            };
            // Changed on the board's own page: the user typed it. A run or a chat changed it: its words.
            let writer = |text: &str| -> Result<Writer, Refusal> {
                let target = runs.tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
                let r = Who { tickets: &runs.tickets, hooks: runs.tickets.hooks() }.rights(req.caller(), slug, Some(&target))?;
                Ok(if r.any() {
                    By::Ai.into()
                } else if req.source.as_deref() == Some("ui") {
                    Writer::of_page(text, &obj(json!({ "typed": true })), &crate::tickets::files::list_snippets(&runs.root, None))
                } else {
                    Writer::default()
                })
            };
            // A message held for a visitor at its limit (`guest_held`): the same edit, take back and send now; one sent
            // meanwhile says so (409).
            if runs.has_guest_turn(slug, id, msg) {
                let r = match m {
                    "PATCH" => {
                        let b = body_obj(req)?;
                        let text = crate::runs::js::trim(&s(b.get("text"))).to_string();
                        if text.is_empty() {
                            return Err(bad("text is required"));
                        }
                        runs.edit_held_guest(slug, id, msg, &text, writer(&text)?)
                    }
                    "POST" => runs.send_held_guest(slug, id, msg),
                    _ => runs.discard_held_guest(slug, id, msg),
                };
                r.map_err(or(404))?;
                credit(runs, req, slug, id, did);
                return Ok(Reply::Json(if m == "POST" { 202 } else { 200 }, view(id)));
            }
            let t = match m {
                "PATCH" => {
                    let b = body_obj(req)?;
                    let text = crate::runs::js::trim(&s(b.get("text"))).to_string();
                    if text.is_empty() {
                        return Err(bad("text is required"));
                    }
                    runs.edit_queued(slug, id, msg, &text, writer(&text)?)
                }
                "POST" => runs.send_queued(slug, id, msg),
                _ => runs.discard_queued(slug, id, msg),
            };
            t.map_err(or(404))?;
            credit(runs, req, slug, id, did);
            Ok(Reply::Json(if m == "POST" { 202 } else { 200 }, view(id)))
        }
        ["link-session"] => {
            let b = body_obj(req)?;
            let sid = b.get("sessionId").filter(|v| crate::runs::js::truthy(Some(v))).map(|v| s(Some(v)));
            let t = block(runs.link_session(slug, id, sid.as_deref())).map_err(|e| (400, e.message))?;
            Ok(Reply::Json(200, w.view_pub(slug, &t)))
        }
        ["follow-up-work"] => {
            req.no_strangers("Making follow-up work from a card")?;
            let b = body_obj(req)?;
            let start = crate::runs::js::truthy(b.get("start"));
            // The new ticket carries the chain of whoever starts it.
            let by = Who { tickets: &runs.tickets, hooks: runs.tickets.hooks() }.start_by(req.caller(), slug, None, None)?;
            let t = runs
                .follow_up_work(slug, id, &s(b.get("title")), &s(b.get("body")), start, by, b.get("important") == Some(&Value::Bool(true)), b.get("teammate").and_then(Value::as_str))
                .map_err(|e| (if e.status == 404 { 404 } else { 400 }, e.message))?;
            credit(runs, req, slug, &t.id, "Created");
            runs.tickets.handed_out(req.live.as_ref(), slug, &t.id);
            Ok(Reply::Json(201, w.view_pub(slug, &t)))
        }
        ["branch"] => {
            req.no_strangers("Branching a ticket")?;
            // A card's press that is repeated after a lost answer gets the copy it made.
            let b = if req.source.as_deref() == Some("ui") && !req.not_user() { body_obj(req).unwrap_or_default() } else { Map::new() };
            let claim = match w.new_ticket_claim(slug, b.get("requestId").and_then(Value::as_str)) {
                Sent::New(claim) => claim,
                Sent::Before(before) => {
                    let t = runs.tickets.get(slug, before.ticket()).ok_or((410, "The copy was made, but it isn't on this board any more: it was deleted or moved.".to_string()))?;
                    return Ok(Reply::Json(200, json!({ "ticket": w.view_pub(slug, &t), "warning": null })));
                }
                Sent::Busy => return Err((503, "The copy is still being made. Try again in a moment.".into())),
            };
            let (t, warning) = block(runs.branch_ticket(slug, id)).map_err(or(400))?;
            claim.accepted(Some(("ticket", &t.id)));
            credit(runs, req, slug, &t.id, "Created");
            runs.tickets.handed_out(req.live.as_ref(), slug, &t.id);
            Ok(Reply::Json(201, json!({ "ticket": w.view_pub(slug, &t), "warning": warning })))
        }
        ["check-pr"] => {
            let gh: Arc<dyn crate::git::pr::Gh> = Arc::new(crate::git::pr::GhCli);
            let state = block(crate::git::pr::check_pr_gh(&*runs.ops(), gh, slug, id));
            Ok(Reply::Json(200, json!({ "state": state, "ticket": view(id) })))
        }
        ["pr", what] => {
            if *what != "refresh" {
                req.no_strangers("Merging a pull request or sending its failures or conflicts")?;
            }
            let ops = runs.ops();
            let gh = Arc::new(crate::git::pr::GhCli);
            if *what == "refresh" {
                let force = body_obj(req).ok().is_some_and(|b| crate::runs::js::truthy(b.get("force")));
                let age = if force { std::time::Duration::ZERO } else { std::time::Duration::from_millis(30_000) };
                let pr = block(crate::git::pr::refresh_pr(&*ops, gh, slug, id, Some(age))).map_err(|e| (502, e))?;
                return Ok(Reply::Json(200, json!({ "pr": pr, "ticket": view(id) })));
            }
            let r = match *what {
                "merge" => block(crate::git::pr::merge_pr(&*ops, &*gh, slug, id)),
                "resolve-conflicts" => block(crate::git::pr::resolve_conflicts(&*ops, &*gh, slug, id)),
                _ => block(crate::git::pr::send_failures(&*ops, &*gh, slug, id)),
            };
            r.map_err(|e| (e.status, e.message))?;
            credit(runs, req, slug, id, match *what {
                "merge" => "Pull request merged",
                "resolve-conflicts" => "Pull request conflicts sent to this ticket",
                _ => "Pull request failures sent to this ticket",
            });
            Ok(Reply::Json(if *what == "merge" { 200 } else { 202 }, view(id)))
        }
        ["run-undo"] => Ok(Reply::Json(200, runs.run_undo_list(slug, id))),
        // Chat guests (`guest.rs`): this ticket's desk and turns, and who the @ picker offers here.
        ["guests"] => Ok(Reply::Json(200, runs.guests_view(slug, id).map_err(err)?)),
        ["guest-options"] => Ok(Reply::Json(200, runs.guest_options(slug, id).map_err(err)?)),
        ["run-undo", undo_id, what] => {
            req.live_or("Undoing or redoing a run", &*req.user)?;
            let asker = req.live.is_some().then(|| req.run.as_deref().map(split_run)).flatten();
            let out = runs.run_undo_action(slug, id, undo_id, *what == "redo", asker).map_err(err)?;
            credit(runs, req, slug, id, match (out["run"].get("task").is_some(), *what == "redo") {
                (true, true) => "Undone work of a task put back",
                (true, false) => "A task's work undone",
                (false, true) => "Undone run put back",
                (false, false) => "Run undone",
            });
            Ok(Reply::Json(200, out))
        }
        ["ask"] => {
            let asker = run_ticket(req, slug);
            req.own_or_live(slug, id, "Asking another ticket")?;
            if asker.as_deref() != Some(id) {
                return Err((403, "ask_ticket works from a board run, for that run's own ticket".into()));
            }
            let b = body_obj(req)?;
            let target_id = s(b.get("target"));
            let target = runs.tickets.get(slug, &target_id).ok_or_else(|| (404, format!("ticket {} not found", if b.get("target").is_none() { "undefined".into() } else { target_id.clone() })))?;
            let msg = runs.ask_ticket(slug, id, &target.id, &s(b.get("question"))).map_err(|e| (400, e))?;
            Ok(Reply::Json(202, json!({ "message": msg })))
        }
        ["stop"] => {
            let target = runs.tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
            let who = Who { tickets: &runs.tickets, hooks: runs.tickets.hooks() };
            let r = who.rights(req.caller(), slug, Some(&target))?;
            // A main ticket stops with its tasks, as on the board; a run that stops only its own family's run (a planner,
            // or the ticket itself) keeps the rest working.
            if !r.any() || req.live.is_some() {
                runs.tickets.stopped_by(req.live.as_ref(), slug, id);
            }
            let mine = r.planner.is_some() || r.runner.as_ref().is_some_and(|x| x.id == target.id);
            if target.main && !mine && r.agent.is_none() {
                let (stopped, tools) = runs.stop_family(slug, id);
                credit(runs, req, slug, id, "Stopped with its tasks");
                return Ok(Reply::Json(200, json!({ "stopped": stopped, "tools": tools })));
            }
            let stopped = runs.stop(slug, id);
            if stopped {
                if r.planner.is_some() {
                    runs.note(slug, id, "Planner stopped this run.");
                }
                if !r.by.is_empty() {
                    runs.note(slug, id, &format!("Run stopped {}.", r.by));
                }
            }
            Ok(Reply::Json(200, json!({ "stopped": stopped })))
        }
        ["stall"] => {
            req.no_strangers("Stopping, waiting on or restarting a stalled run")?;
            let b = body_obj(req)?;
            let action = b.get("action").and_then(Value::as_str).unwrap_or("");
            if !matches!(action, "stop" | "wait" | "restart") {
                return Err(bad("action must be stop, wait or restart"));
            }
            runs.stall_action(slug, id, action).map_err(|e| (409, e.message))?;
            credit(runs, req, slug, id, match action {
                "stop" => "Stalled run stopped",
                "wait" => "Stalled run left to go on",
                _ => "Stalled run restarted",
            });
            Ok(Reply::Json(200, view(id)))
        }
        ["limit"] => {
            req.no_strangers("Continuing after the usage limit or changing its auto-continue")?;
            let b = body_obj(req)?;
            if b.get("action").and_then(Value::as_str) == Some("continue") {
                runs.continue_after_limit(slug, id, false).map_err(or(400))?;
                credit(runs, req, slug, id, "Continued after the usage limit");
                return Ok(Reply::Json(202, view(id)));
            }
            let Some(auto) = b.get("auto").and_then(Value::as_bool) else {
                return Err(bad("send {action: \"continue\"} or {auto: true|false}"));
            };
            runs.set_auto_continue(slug, id, auto).map_err(err)?;
            credit(runs, req, slug, id, if auto { "Continuing by itself after a usage limit switched on" } else { "Continuing by itself after a usage limit switched off" });
            Ok(Reply::Json(200, view(id)))
        }
        ["fresh-session"] | ["take-over"] => {
            req.no_strangers("Recovering a ticket's conversation")?;
            if rest == ["fresh-session"] {
                let t = runs.start_fresh(slug, id).map_err(or(400))?;
                credit(runs, req, slug, id, "New conversation started");
                return Ok(Reply::Json(200, json!({ "ticket": w.view_pub(slug, &t), "external": false })));
            }
            let (t, external) = block(runs.take_over(slug, id)).map_err(or(400))?;
            credit(runs, req, slug, id, "Conversation taken over");
            Ok(Reply::Json(200, json!({ "ticket": w.view_pub(slug, &t), "external": external })))
        }
        ["handoff"] => {
            if m == "GET" {
                return Ok(Reply::Json(200, runs.handoff_options(slug, id).map_err(err)?));
            }
            req.no_strangers("Handing a ticket to another AI")?;
            let b = body_obj(req)?;
            let Some(to) = b.get("provider").and_then(Value::as_str) else {
                return Err(bad(format!("provider is required: {}", crate::provider::provider_help())));
            };
            let (t, handoff) = runs.hand_off(slug, id, to, true).map_err(err)?;
            credit(runs, req, slug, id, "Handed over");
            Ok(Reply::Json(202, json!({ "ticket": w.view_pub(slug, &t), "handoff": handoff })))
        }
        ["desk", what] => super::desk::answer(runs, w, req, slug, id, what),
        ["fresh-chat"] => {
            req.no_strangers("Starting a fresh chat")?;
            let t = runs.fresh_chat(slug, id).map_err(or(400))?;
            credit(runs, req, slug, id, "Fresh chat started");
            Ok(Reply::Json(200, w.view_pub(slug, &t)))
        }
        ["setup"] => {
            if m == "GET" {
                // Whether one runs now (and for how long) and whether a POST would start one: `ticket setup`'s first line.
                return Ok(Reply::Json(200, runs.git.setup_status(slug, id)));
            }
            req.own_or_live(slug, id, "Running a ticket's setup")?;
            let out = block(runs.git.run_setup(slug, id)).map_err(|e| (500, e))?;
            Ok(Reply::Json(200, out))
        }
        ["send-cards", rest @ ..] => super::send_cards::answer(runs, w, req, slug, id, rest),
        ["close-question"] => {
            // The user has Skip; this is for the AI that asked, also while its run goes.
            if req.agent.is_some() || !req.own_run(slug, id) {
                return Err((403, "close_question works only from the ticket's own run or chat, on its own question".into()));
            }
            let b = body_obj(req)?;
            let t = runs.take_back_question(slug, id, b.get("why").and_then(Value::as_str).unwrap_or("")).map_err(err)?;
            Ok(Reply::Json(200, w.view_pub(slug, &t)))
        }
        ["send-file"] => {
            // It posts into the caller's own chat: the user attaches files themselves, and a file for another ticket goes
            // with a message there.
            req.own_or_live(slug, id, "send_file")?;
            if req.run.as_deref() != Some(format!("{slug}/{id}").as_str()) {
                return Err((403, "send_file posts only into the chat of the ticket whose own run or chat calls it".into()));
            }
            let b = body_obj(req)?;
            Ok(Reply::Json(201, runs.send_file(slug, id, &s(b.get("path")))?))
        }
        ["follow-up", rest2 @ ..] => {
            if req.agent.is_some() {
                return Err((403, "follow-ups are set by a ticket's own run or the user, not a remote agent".into()));
            }
            req.own_or_live(slug, id, "Setting or stopping a follow-up")?;
            let caller = req.run.clone();
            let note = |what: &str| {
                if !req.own_run(slug, id) {
                    credit(runs, req, slug, id, what);
                }
            };
            if m == "POST" && rest2 == ["now"] {
                runs.wake_follow_up(slug, id, true).map_err(err)?;
                note("Follow-up started now");
                return Ok(Reply::Json(202, view(id)));
            }
            if m == "POST" {
                let b = body_obj(req)?;
                let opt = |k: &str| match b.get(k) {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(s(Some(v))),
                };
                let cancel = match b.get("cancelOnReply") {
                    None => None,
                    Some(Value::Bool(x)) => Some(*x),
                    Some(_) => return Err(bad("cancelOnReply must be true or false")),
                };
                let set = runs.set_follow_up(slug, id, opt("after").as_deref(), opt("at").as_deref(), opt("note").as_deref(), cancel, b.get("waitsFor")).map_err(err)?;
                let stands = match set {
                    FollowSet::Already(what) => return Ok(Reply::Json(200, json!({ "already": what }))),
                    FollowSet::Set(_, stands) => stands,
                };
                note("Follow-up set");
                let mut v = view(id);
                if !stands.is_empty() {
                    v["waitNote"] = json!(stands);
                }
                return Ok(Reply::Json(201, v));
            }
            let b = body_obj(req).unwrap_or_default();
            let reason = b.get("reason").map(|v| s(Some(v)));
            runs.cancel_follow_up(slug, id, if caller.is_some() { "claude" } else { "user" }, reason.as_deref()).map_err(err)?;
            note("Follow-up stopped");
            Ok(Reply::Json(200, view(id)))
        }
        ["workflow", tool, "stop"] => {
            req.no_strangers("Stopping a workflow")?;
            let t = runs.tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
            let sid = ts(&t, "sessionId").map(str::to_string);
            let entry = sid.as_deref().and_then(|s| runs.sessions.entries(s).into_iter().find(|e| e.get("workflow").and_then(|w| w.get("toolUseId")).and_then(Value::as_str) == Some(tool)));
            let Some(wf) = entry.and_then(|e| e.get("workflow").cloned()) else {
                return Err((404, "no such workflow in this ticket's conversation".into()));
            };
            let Some(task) = wf.get("taskId").and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_string) else {
                return Err(bad("this workflow hasn't started yet"));
            };
            if !runs.is_running(slug, id) {
                return Err(bad("this ticket isn't running"));
            }
            let out = block(runs.stop_workflow(slug, id, &task)).map_err(|e| (400, e.message))?;
            credit(runs, req, slug, id, "Workflow stopped");
            Ok(Reply::Json(200, out))
        }
        _ => Err((404, "not found".into())),
    }
}

/// `POST .../chat`.
fn chat(runs: &Arc<RunLoop>, w: &Writes, req: &Req, slug: &str, id: &str) -> Result<Reply, Refusal> {
    let target = runs.tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
    let who = Who { tickets: &runs.tickets, hooks: runs.tickets.hooks() };
    let r = who.rights(req.caller(), slug, Some(&target))?;
    // Not a run, a quick chat or a remote agent.
    let by_user = !r.any();
    let b = body_obj(req)?;
    let text = crate::runs::js::trim(&s(b.get("text"))).to_string();
    if text.is_empty() {
        return Err(bad("text is required"));
    }
    // None: the user's message to a ticket that isn't working clears it.
    let started_by = Some(who.start_by(req.caller(), slug, Some(id), req.agent_id.as_deref())?);
    let sender = r.runner.clone().or(r.planner.clone()).or(r.guest.as_ref().map(|g| g.ticket.clone()));
    let fresh = b.get("fresh") == Some(&Value::Bool(true)) && r.agent.is_none();
    // "Send anyway" on an old chat: the user chose to keep it, so no automatic fresh chat for this message.
    let keep = b.get("keep") == Some(&Value::Bool(true)) && r.agent.is_none();
    let waited = !runs.is_running(slug, id) && crate::index::attention::user_wait_reason(&target, target.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| runs.sessions.summary(s)).as_ref()).is_some();
    // A Claude session outside the board (the MCP server with no run, quick chat or huddle agent): sent
    // to Claude exactly like the user's message; only the chat page labels it, from a mark kept beside it.
    // A remote agent's message (its key, through the board's web address) is labelled with its own name.
    let outside: Option<String> = if by_user || r.agent.is_some() {
        req.agent.clone().or_else(|| req.source.as_deref().and_then(outside_host).map(str::to_string))
    } else {
        None
    };
    // The user's own typed message that names a guest (@codex, @reviewer): it goes to that guest only. Nothing reaches
    // the ticket's AI: no queued message, no steer, no run, and its AI, conversation and model stay as they are.
    // Answers to a form and ready replies (`typed: false`) are for the one at the desk: the words in them are the
    // form's or the AI's, so a name there calls nobody.
    let users_own = by_user && outside.is_none();
    // A Retry of the page's own message that went in before (its answer got lost): nothing happens a second time.
    let page = users_own && req.source.as_deref() == Some("ui");
    let ids = ckanban_core::DataDir::new(runs.root.clone()).ticket_dir(slug, id).join(sent_ids::FILE);
    let sent = match sent_ids::claim(ids, b.get("requestId").and_then(Value::as_str).filter(|_| page)) {
        Sent::New(claim) => claim,
        Sent::Before(before) => {
            let now = runs.tickets.get(slug, id).unwrap_or(target);
            let mut v = w.view_pub(slug, &now);
            before.mark(&mut v);
            return Ok(Reply::Json(202, v));
        }
        Sent::Busy => return Err((503, sent_ids::BUSY.into())),
    };
    // The question this answers (the Chat page): one that was answered, asked again or taken back since is refused, so the
    // words never land under another question.
    if let Some(asked) = b.get("answers").and_then(Value::as_str) {
        let now = runs.tickets.get(slug, id).unwrap_or(target.clone());
        let session = now.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| runs.sessions.summary(s));
        if crate::index::reply_here::question_id(&now, session.as_ref(), runs.is_running(slug, id)).as_deref() != Some(asked) {
            return Err((409, "This question was answered or has changed. Your answer was not sent.".into()));
        }
    }
    let mentions = match b.get("mentions") {
        None => &[][..],
        Some(Value::Array(items)) => items.as_slice(),
        _ => return Err(bad("mentions must be a list")),
    };
    if users_own
        && !text.starts_with('/')
        && !text.starts_with(super::rules::ANSWER_PREFIX)
        && b.get("typed") != Some(&Value::Bool(false))
        && let Some((pick, revision)) = runs.guest_pick(slug, &target, &text, mentions).map_err(err)?
    {
        let turn = runs.ask_guest(slug, id, &text, pick, revision).map_err(err)?;
        sent.accepted(Some(("guestTurn", &turn)));
        runs.note_user_typed();
        let now = runs.tickets.get(slug, id).unwrap_or(target);
        let mut v = w.view_pub(slug, &now);
        if let Value::Object(m) = &mut v {
            m.insert("guestTurn".into(), Value::from(turn));
        }
        return Ok(Reply::Json(202, v));
    }
    // A picker selection must never fall through to a command, a form or the desk.
    if !mentions.is_empty() {
        return Err((409, "Pick the teammate again or remove the mention.".into()));
    }
    // qid: the id its queued message gets, named here so the mark points at exactly that message (dropped with it
    // on Discard, skipped by the chat page while it waits or is left unsent).
    let qid = outside.as_ref().map(|_| super::board::uuid());
    // Only from the pass the request showed (`ChatPage::chat_by`), never from its body or a name it gives.
    let chat_page = runs.tickets.chat_page_writer(req.live.as_ref()).map(|name| format!("{name} on the Chat page"));
    let (body, opts) = match &sender {
        Some(x) => (
            match &req.live {
                Some(l) if l.beside() => format!("Message from {} (\"{}\"): {text}", l.by().trim_start_matches("by "), x.title),
                _ => format!("Message from ticket {} (\"{}\"): {text}", x.id, x.title),
            },
            ChatOptions { from_planner: true, from: Some(json!({ "ticketId": x.id, "title": x.title })), fresh, keep, ..Default::default() },
        ),
        // A remote agent's message says whose it is in the text Claude reads too, so it is never taken for the user's.
        None if !by_user && r.agent.is_none() => (
            format!("Message from {}: {text}", chat_page.as_deref().unwrap_or(r.by.trim_start_matches("by "))),
            ChatOptions { from_planner: true, chat_page: chat_page.is_some(), fresh, keep, writer: By::Ai.into(), ..Default::default() },
        ),
        None => {
            // Only the board's own page can say the user typed it.
            let writer = if outside.is_some() {
                By::Ai.into()
            } else if page {
                Writer::of_page(&text, &b, &crate::tickets::files::list_snippets(&runs.root, None))
            } else {
                Writer::default()
            };
            (match &req.agent {
            Some(name) => format!("Message from the remote agent \"{name}\" (not the user): {text}"),
            None => text.clone(),
        }, ChatOptions { writer, fresh, keep, outside: outside.as_ref().map(|h| json!({ "host": h })), msg_id: qid.clone(), ..Default::default() })
        }
    };
    // Before the message is written, so the message in the conversation is never older than its mark.
    let at = super::board::now_iso();
    let t = runs.chat_from(slug, id, &body, opts, started_by).map_err(err)?;
    sent.accepted(None);
    if let Some(host) = outside.clone() {
        // Read and written under the board's lock (two chat_ticket calls at once keep both marks). The message is
        // already sent, so a failed write is only logged.
        let txt = crate::runs::js::head16(&text, 2000).to_string();
        let done = runs.tickets.update_with(slug, id, move |meta| {
            let mut list = meta.get("outsideIn").and_then(Value::as_array).cloned().unwrap_or_default();
            // Claude may have read it already (its queued message dropped before this write): it left the queue now.
            let gone = !meta.get("queued").and_then(Value::as_array).is_some_and(|q| q.iter().any(|m| m.get("id").and_then(Value::as_str) == qid.as_deref()));
            let mut mark = json!({ "at": at, "text": txt, "host": host, "qid": qid.clone() });
            if gone {
                mark["out"] = json!(super::board::now_iso());
            }
            list.push(mark);
            let cut = list.len().saturating_sub(super::rules::OUTSIDE_KEEP);
            Ok(super::board::obj(json!({ "outsideIn": list[cut..].to_vec() })))
        });
        if let Err((_, e)) = done {
            eprintln!("board: {slug}/{id}: couldn't keep the outside-session mark: {e}");
        }
    }
    // Not `by_user` alone: a Claude session outside the board counts as the user there, but it isn't them at the keys.
    if users_own {
        runs.note_user_typed();
    }
    if by_user && !text.starts_with('/') {
        runs.user_replied(slug, id);
    }
    if by_user && !text.starts_with('/')
        && let Some(main) = runs.close_questions_about(slug, &t, waited)
    {
        runs.emit_ticket(slug, &main);
    }
    if by_user && t.tool && t.kind.as_deref() != Some("with_you") {
        runs.families.note_user_message(slug, id, &text);
    }
    if !r.by.is_empty() {
        runs.note(slug, id, &chat_page.map_or_else(|| format!("Message sent {}.", r.by), |who| format!("Message sent by {who}.")));
    }
    // The user's own message while a Connect box waits: the box closes, and a sign-in finishing later tells Claude nothing.
    if users_own {
        w.carry_on_connect(slug, id);
    }
    runs.tickets.handed_out(req.live.as_ref(), slug, id);
    let now = runs.tickets.get(slug, id).unwrap_or(t);
    Ok(Reply::Json(202, w.view_pub(slug, &now)))
}

/// The name shown for a Claude session outside the board, from its `x-ckanban-source` (`outside` or
/// `outside:<MCP client name>`); None for any other source. Only known client names get their own name.
pub fn outside_host(source: &str) -> Option<&'static str> {
    let client = if source == "outside" { "" } else { source.strip_prefix("outside:")? };
    Some(match client {
        "claude-code" => "Claude Code",
        "claude-ai" => "Claude desktop",
        _ => "Claude",
    })
}

impl RunLoop {
    /// `closeQuestionsAbout`: the user answered in a task's chat; a main ticket's question about it closes. The main
    /// ticket's id when it closed one.
    pub fn close_questions_about(&self, slug: &str, task: &crate::index::ticket::Tk, waited: bool) -> Option<String> {
        if !waited {
            return None;
        }
        let list = self.tickets.list(slug);
        let above = task.parent_link().and_then(|(p, _)| list.get(p)).cloned()?;
        let main = crate::index::family::main_of(&list, &above).map(|i| list.tickets[i].clone()).or_else(|| above.main.then(|| above.clone()))?;
        let sid = ts(&main, "sessionId")?;
        if self.is_running(slug, &main.id) {
            return None;
        }
        let s = self.sessions.summary(sid)?;
        if crate::index::family::form_closed(&main, Some(&s)) {
            return None;
        }
        let form = s.get("openFormId").and_then(Value::as_str)?.to_string();
        let about = s.get("openAsk").and_then(|a| a.get("about")).and_then(Value::as_array).is_some_and(|a| a.iter().any(|x| x.as_str() == Some(&task.id)));
        if !crate::runs::js::truthy(s.get("openQuestions")) || !about {
            return None;
        }
        let run = main.get("runEndedAt").cloned().filter(|v| !v.is_null()).unwrap_or_else(|| json!(""));
        let tid = task.id.clone();
        let conversation = sid.to_string();
        let _ = self.tickets.update_with(slug, &main.id, move |meta| {
            let mut c = meta.get("closedForms").and_then(Value::as_object).cloned().unwrap_or_default();
            c.insert(form, json!({ "at": super::board::now_iso(), "by": "task", "taskId": tid, "run": run, "sessionId": conversation }));
            Ok(super::board::obj(json!({ "closedForms": c })))
        });
        self.note(slug, &main.id, &format!("Closed the question about \"{}\": you answered it in that task's chat.", task.title));
        // It may be all that kept the main ticket's plan stuck.
        self.families.advance_plans(slug);
        Some(main.id.clone())
    }
}

#[cfg(test)]
mod outside_tests {
    use super::outside_host;

    #[test]
    fn outside_host_names() {
        assert_eq!(outside_host("outside:claude-code"), Some("Claude Code"));
        assert_eq!(outside_host("outside:claude-ai"), Some("Claude desktop"));
        assert_eq!(outside_host("outside:anything"), Some("Claude"));
        assert_eq!(outside_host("outside"), Some("Claude"));
        assert_eq!(outside_host("ui"), None);
        assert_eq!(outside_host("mcp"), None);
        assert_eq!(outside_host("outsider"), None);
    }
}

/// The run loop's and chat's ticket routes, for `Writes` (`tickets/upper_routes.rs`), set at start (`Writes::set_runs`).
impl crate::tickets::upper_routes::RunRoutes for RunLoop {
    fn runloop_answer(self: Arc<Self>, w: &Writes, req: &Req, slug: &str, id: &str, rest: &[&str]) -> Result<Reply, Refusal> {
        answer(&self, w, req, slug, id, rest)
    }
    fn chat_answer(self: Arc<Self>, w: &Writes, req: &Req, slug: &str, id: &str, rest: &[&str]) -> Result<Reply, Refusal> {
        crate::chat::routes::answer(&self, w, req, slug, id, rest)
    }
}

#[cfg(test)]
mod user_typed_tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::super::test_board::{board, ticket};
    use super::*;
    use crate::api::StandIn;
    use super::super::live_pass::Live;

    /// Only the user's own message to a ticket says they are awake: typed or a form's answers, not an AI's, a ticket's
    /// or a remote agent's.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn only_the_users_own_ticket_message_counts() {
        let b = board();
        let seen = Arc::new(AtomicUsize::new(0));
        let n = seen.clone();
        b.runs.set_user_typed(Arc::new(move || {
            n.fetch_add(1, Ordering::SeqCst);
        }));
        let w = Writes::new(b.core.tickets.clone(), b.core.reads.clone(), Arc::new(StandIn), Arc::new(|_, _| Ok(vec![])));
        let other = ticket(&b, "Other", json!({ "status": "in_progress" }));
        let send = |text: &str, change: &dyn Fn(&mut Req)| {
            let id = ticket(&b, "Target", json!({ "status": "review" }));
            let mut req = Req {
                method: "POST".into(),
                path: format!("/api/profiles/b/tickets/{id}/chat"),
                query: String::new(),
                run: None,
                huddle: false,
                live: None,
                source: Some("ui".into()),
                agent: None,
                agent_id: None,
                content_type: "application/json".into(),
                file_name: None,
                body: json!({ "text": text }).to_string().into_bytes(),
                user: Arc::new(|| true),
                from_user: Arc::new(|| true),
            };
            change(&mut req);
            let before = seen.load(Ordering::SeqCst);
            let r = chat(&b.runs, &w, &req, "b", &id);
            assert!(matches!(r, Ok(Reply::Json(202, _))), "{text}: {:?}", r.err());
            seen.load(Ordering::SeqCst) - before
        };
        assert_eq!(send("go on", &|_| ()), 1, "typed by the user");
        assert_eq!(send(&format!("{}\n1. Colour: Blue", super::super::rules::ANSWER_PREFIX), &|_| ()), 1, "a form's answers");
        assert_eq!(send("carry on", &|r| r.source = Some("outside:claude-code".into())), 0, "an AI outside the board");
        assert_eq!(send("hello", &|r| r.agent = Some("Grok Bot".into())), 0, "a remote agent");
        let from = other.clone();
        let run = move |r: &mut Req| {
            r.run = Some(format!("b/{from}"));
            r.live = Some(Live { board: "b".into(), id: from.clone(), seat: super::super::live_pass::Seat::Run, named: false });
        };
        assert_eq!(send("from a ticket", &run), 0, "another ticket's run");
    }
}
