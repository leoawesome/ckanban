//! The routes of `src/api/schedules.ts` (`/api/profiles/:p/schedules`, `automation-setup`, `checkin-setup`,
//! `loops`, `jobs`), `GET /api/routines` (the same lists over every board) and `POST /api/automation-call` of `src/api/passes.ts`, answered in board mode. The server runs
//! Bun's gate first (Host, the Origin of a change, a JSON body type) and gives what it knows of the caller. Blocking:
//! call from the blocking pool.

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::scheduler::editor;
use super::{Fail, Schedules, fail, js_str, obj};
use crate::tickets::sent_ids::{self, Sent};

/// One request, as the routes need it.
pub struct Req<'a> {
    pub method: &'a str,
    /// The decoded path parts after `/api/`.
    pub parts: &'a [String],
    pub query: &'a str,
    /// `x-ckanban-run` (`<board>/<ticket>`), as sent.
    pub run: Option<String>,
    pub huddle: bool,
    /// The run or chat the caller was proven to be (`rust/src/identify.rs`).
    pub live: Option<crate::runloop::live_pass::Live>,
    /// A request the user confirmed (it acts as the user).
    pub confirmed: bool,
    /// On the phone access listener.
    pub phone: bool,
    pub origin: bool,
    pub body: &'a [u8],
    /// `userOnly(what)`: Err refuses (403).
    pub user: &'a (dyn Fn(&str) -> Result<(), Fail> + Sync),
    /// `isOutsideBoard`: the caller is a program the board didn't start.
    pub outside: &'a (dyn Fn() -> bool + Sync),
    /// A ticket's view as the board sends it.
    pub view: &'a (dyn Fn(&str, &str) -> Value + Sync),
}

/// An answer: status and JSON body (None: no body, 204).
pub type Answer = (u16, Option<Value>);

const SECTIONS: [&str; 5] = ["schedules", "automation-setup", "checkin-setup", "loops", "jobs"];

/// Whether these routes answer the path.
pub fn claims(parts: &[String]) -> bool {
    (parts.len() >= 3 && parts[0] == "profiles" && SECTIONS.contains(&parts[2].as_str())) || (parts.len() == 1 && matches!(parts[0].as_str(), "automation-call" | "routines"))
}

/// `(await body(req)) ?? {}`: Err for a body that isn't JSON; anything but an object reads as `{}`.
fn body(r: &Req) -> Result<Map<String, Value>, Fail> {
    let text = std::str::from_utf8(r.body).map_err(|_| fail(400, "invalid JSON body"))?;
    match crate::runs::js::parse(text).map(ckanban_core::jsnum::normalize) {
        Some(Value::Object(m)) => Ok(m),
        Some(_) => Ok(Map::new()),
        None => Err(fail(400, "invalid JSON body")),
    }
}

fn query(q: &str, name: &str) -> Option<String> {
    url::form_urlencoded::parse(q.as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
}

/// The caller's ticket, when it is on this board: what it schedules reports there.
fn own_ticket(r: &Req, slug: &str) -> Option<String> {
    let (board, id) = r.run.as_deref()?.split_once('/')?;
    (board == slug && !id.is_empty()).then(|| id.to_string())
}

/// Refuses a caller that names a run or huddle without being one that works now.
fn no_stranger(r: &Req) -> Result<(), Fail> {
    if r.live.is_none() && (r.huddle || r.run.as_deref().is_some_and(|h| !h.is_empty())) {
        return Err(crate::tickets::rights::not_live(r.run.as_deref()));
    }
    Ok(())
}

/// For running a schedule now and for jobs: a named ticket of this board passes too, also just after its run ended
/// (`identify` lets such an unproven name through only from the user's own terminal); a 404 follows when it is gone.
fn known(r: &Req, slug: &str) -> Result<(), Fail> {
    if !r.huddle && own_ticket(r, slug).is_some() { Ok(()) } else { no_stranger(r) }
}

/// How many jobs led to a caller on another board: the job it makes here has no source ticket on this board, so the
/// guard against endless chains counts on from this.
fn source_depth(s: &Schedules, r: &Req, slug: &str) -> Option<usize> {
    let l = r.live.as_ref().filter(|l| l.board != slug)?;
    Some(s.chain_depth(&l.board, l.ticket()?))
}

/// `scheduleDeleter`: who may delete a schedule, and change or delete an automation: the user (page or own terminal),
/// and a run or chat that works now. `what` names it for the user-only refusal ("Deleting a schedule"), `does` for
/// the other one ("deletes a schedule").
fn working_or_user(r: &Req, what: &str, does: &str) -> Result<(), Fail> {
    no_stranger(r)?;
    if r.confirmed || r.live.is_some() {
        return Ok(());
    }
    if r.origin {
        return (r.user)(what);
    }
    if r.phone || !(r.outside)() {
        return Err(fail(403, format!("only the user, or a run or chat that works now, {does}: a job's command or another program the board started can't")));
    }
    Ok(())
}

fn ok(v: Value) -> Result<Answer, Fail> {
    Ok((200, Some(v)))
}

/// The answer, or None when these routes don't take the request (it goes on).
pub fn answer(s: &Arc<Schedules>, r: &Req) -> Option<Answer> {
    if !claims(r.parts) {
        return None;
    }
    Some(route(s, r).unwrap_or_else(|(status, m)| (status, Some(json!({ "error": m })))))
}

fn route(s: &Arc<Schedules>, r: &Req) -> Result<Answer, Fail> {
    let parts = r.parts;
    let m = r.method;
    let p = |i: usize| parts.get(i).map(String::as_str).unwrap_or("");
    let n = parts.len();
    if p(0) == "automation-call" {
        if m != "POST" {
            return Err(fail(404, "not found"));
        }
        let b = body(r)?;
        let text = |k: &str| b.get(k).map(js_str).unwrap_or_default();
        let result = s.call(&text("token"), &text("service"), &text("tool"), b.get("args").cloned().unwrap_or(Value::Null))?;
        return ok(json!({ "result": result }));
    }
    if p(0) == "routines" {
        if m != "GET" {
            return Err(fail(404, "not found"));
        }
        return ok(s.all(|name| query(r.query, name))?);
    }
    let slug = p(1);
    if s.files.board(slug).is_none() {
        return Err(fail(404, format!("board {slug} not found")));
    }
    if n == 3 && m == "GET" && matches!(p(2), "schedules" | "jobs" | "loops") {
        let arg = |name: &str| query(r.query, name);
        // A linked ticket can contain a card referring to a single definition.
        if let Some(id) = arg("detail") {
            match p(2) {
                "loops" => return ok(s.files.get_loop(slug, &id).map(|l| json!({"autoStart":l.get("autoStart"),"column":l.get("column")})).unwrap_or(Value::Null)),
                "schedules" => return ok(s.files.get_schedule(slug, &id).map(|row| json!({
                    "name":row.get("name"),"enabled":row.get("enabled"),"nextRunAt":row.get("nextRunAt"),
                    "summary":super::cron::describe(super::st(&row, "cron"))
                })).unwrap_or(Value::Null)),
                _ => {}
            }
        }
        if arg("offset").is_some() || (p(2) == "schedules" && arg("summary").is_some()) || (p(2) == "jobs" && arg("badges").is_some()) {
            return ok(s.page(slug, p(2), arg)?);
        }
    }
    // On the caller's own ticket: what an AI changed outside it.
    let noted = |what: &str| s.d.tickets.log_change(r.live.as_ref(), &format!("{what} (board {slug})"));
    match p(2) {
        "schedules" => {
            // Set by the MCP tools inside a board run: the edit is credited to that ticket.
            let run = r.run.as_deref().and_then(|h| h.split('/').nth(1)).unwrap_or("");
            let by_run = (!run.is_empty() && run.len() > 2 && run[..2].eq_ignore_ascii_case("t_") && run[2..].bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')).then_some(run);
            // A run on another board: its board goes with it, so the history says where the ticket is.
            let run_board = r.run.as_deref().and_then(|h| h.split('/').next()).filter(|b| *b != slug && s.files.board(b).is_some());
            let by = editor(by_run, run_board.filter(|_| by_run.is_some()));
            if n == 3 && m == "GET" {
                return ok(Value::Array(s.list_schedule_rows(slug)));
            }
            if n == 3 && m == "POST" {
                let b = body(r)?;
                let sc = s.create_schedule(slug, &b, &by)?;
                noted(&format!("Created the schedule \"{}\"", super::st(&sc, "name")));
                return Ok((201, Some(Value::Object(s.schedule_view(slug, &sc)))));
            }
            let sid = p(3);
            if n == 4 && m == "PATCH" {
                let b = body(r)?;
                let sc = s.update_schedule(slug, sid, &b, &by)?;
                noted(&format!("Changed the schedule \"{}\"", super::st(&sc, "name")));
                return ok(Value::Object(s.schedule_view(slug, &sc)));
            }
            if n == 4 && m == "DELETE" {
                working_or_user(r, "Deleting a schedule", "deletes a schedule")?;
                let name = s.get_schedule(slug, sid)?.get("name").and_then(Value::as_str).unwrap_or(sid).to_string();
                s.remove_schedule(slug, sid, &by)?;
                noted(&format!("Deleted the schedule \"{name}\" ({sid})"));
                return Ok((204, None));
            }
            if n == 5 && p(4) == "history" && m == "GET" {
                return ok(Value::Array(s.schedule_history(slug, sid)?));
            }
            if n == 5 && p(4) == "run" && m == "POST" {
                known(r, slug)?;
                if let Some(t) = own_ticket(r, slug)
                    && s.d.tickets.get(slug, &t).is_none()
                {
                    return Err(fail(404, format!("ticket {t} not found")));
                }
                let entry = s.run_schedule_now(slug, sid, by_run)?;
                let sc = s.get_schedule(slug, sid)?;
                noted(&format!("Ran the schedule \"{}\" now", super::st(&sc, "name")));
                return ok(json!({ "entry": entry, "schedule": s.schedule_view(slug, &sc) }));
            }
            Err(fail(404, "not found"))
        }
        "automation-setup" | "checkin-setup" if n == 3 && m == "POST" => {
            let automation = p(2) == "automation-setup";
            (r.user)(if automation { "Setting up an automation" } else { "Setting up check-ins" })?;
            let (title, text, flag) = if automation {
                (
                    "Set up an automation",
                    "Set up an automation for this board: say what to watch (for example \"new Linear issues assigned to me\") and how often to check.",
                    "automationSetup",
                )
            } else {
                (
                    "Set up proactive check-ins",
                    "Set up proactive check-ins: every work hour, your teammate checks what needs you (messages, reviews, meetings coming up) and raises only that in Review. Pick what to check, your hours and what counts as urgent.",
                    "checkinSetup",
                )
            };
            let t = s.d.tickets.create(slug, obj(json!({ "title": title, "status": "planning", "body": text }))).map_err(|(st, e)| (st, e))?;
            let t = s.d.tickets.update_quiet(slug, &t.id, obj(json!({ flag: true }))).map_err(|(st, e)| (st, e))?;
            s.d.tickets.emit(slug, &t);
            Ok((201, Some((r.view)(slug, &t.id))))
        }
        "loops" => {
            if n == 3 && m == "GET" {
                return ok(Value::Array(s.list_loops(slug)));
            }
            if n == 4 && p(3) == "test" && m == "POST" {
                // A test with a connection or saved key is for the user only (test_script): the caller check runs only then.
                let by_user = || (r.user)("Testing a check script with a connection").is_ok();
                return ok(s.test_script(slug, &body(r)?, &by_user)?);
            }
            let lid = p(3);
            if n == 4 && matches!(m, "PATCH" | "DELETE") {
                working_or_user(r, "Changing or deleting an automation", "changes or deletes an automation")?;
                // The tools ask for the old values too, so a change can be put back from the chat.
                let old_too = query(r.query, "previous").as_deref() == Some("1");
                if m == "DELETE" {
                    let old = s.remove_loop(slug, lid)?;
                    noted(&format!("Deleted the automation \"{}\" ({lid})", super::st(&old, "name")));
                    return Ok(if old_too { (200, Some(json!({ "previous": old }))) } else { (204, None) });
                }
                let b = body(r)?;
                // Asked only when it counts (it looks up the caller), and before the automation's lock is taken.
                let by_user = (b.contains_key("script") || b.contains_key("passes")) && (r.user)("Changing an automation's script or connections").is_ok();
                let (mut l, old) = s.update_loop(slug, lid, &b, by_user)?;
                let mut fields: Vec<&str> = b.keys().map(String::as_str).filter(|k| old.contains_key(*k)).collect();
                fields.sort_unstable();
                noted(&format!("Changed the automation \"{}\" ({lid}): {}", super::st(&l, "name"), fields.join(", ")));
                // A new script or switching it on starts with a check that notes what is there. For anyone but the
                // user's page only when it really is new or was off: a check now stays the user's.
                let fresh = r.origin || ["enabled", "script", "scriptHash"].iter().any(|k| l.get(*k) != old.get(*k));
                if fresh && l.get("enabled") == Some(&Value::Bool(true)) && super::st(&l, "state") == "ok" && (b.contains_key("script") || b.get("enabled") == Some(&Value::Bool(true))) {
                    check_later(s, slug, lid);
                }
                if old_too {
                    l.insert("previous".into(), Value::Object(old));
                }
                return ok(Value::Object(l));
            }
            (r.user)("Saving or changing an automation")?;
            if n == 3 && m == "POST" {
                let b = body(r)?;
                // A card's press that is repeated after a lost answer gets the automation it made.
                let claim = match sent_ids::claim(s.d.root.join("profiles").join(slug).join(sent_ids::NEW_TICKETS), b.get("requestId").and_then(Value::as_str)) {
                    Sent::New(claim) => claim,
                    Sent::Before(before) => {
                        let l = s.files.get_loop(slug, before.made("loop")).ok_or_else(|| fail(410, "This automation was made, but it isn't on this board any more."))?;
                        return ok(Value::Object(l));
                    }
                    Sent::Busy => return Err(fail(503, "The automation is still being saved. Try again in a moment.")),
                };
                let l = s.create_loop(slug, &b)?;
                claim.accepted(Some(("loop", super::st(&l, "id"))));
                // Its first check notes what is there already (no tickets) and fills "Last check found".
                check_later(s, slug, super::st(&l, "id"));
                return Ok((201, Some(Value::Object(l))));
            }
            if n == 5 && p(4) == "check" && m == "POST" {
                return ok(Value::Object(s.check_now(slug, lid)?));
            }
            if n == 5 && p(4) == "copy" && m == "POST" {
                let to = body(r)?.get("to").map(js_str).unwrap_or_default();
                return Ok((201, Some(Value::Object(s.copy_loop(slug, lid, &to)?))));
            }
            Err(fail(404, "not found"))
        }
        "jobs" => {
            if n == 3 && m == "GET" {
                let days = query(r.query, "finishedDays").map(|d| crate::runs::js::number_of_str(&d)).filter(|d| d.is_finite() && *d > 0.0).map(|d| d.min(365.0));
                // `?scheduledBy=a,b`: the jobs still waiting to run that a delete of those tickets would leave behind
                // (a main ticket counts with its tool tickets, which go with it).
                if let Some(ids) = query(r.query, "scheduledBy") {
                    let ids = s.doomed_ids(slug, &ids.split(',').map(str::trim).filter(|x| !x.is_empty()).map(str::to_string).collect::<Vec<_>>());
                    return ok(s.jobs_view(slug, &s.waiting_jobs_of(slug, &ids)));
                }
                let tid = query(r.query, "ticketId");
                return ok(s.jobs_view(slug, &s.list_jobs(slug, tid.as_deref(), days)));
            }
            if n == 4 && m == "GET" {
                return ok(s.job_view(slug, &s.get_job(slug, p(3))?));
            }
            known(r, slug)?;
            let by = own_ticket(r, slug);
            if let Some(t) = &by
                && s.d.tickets.get(slug, t).is_none()
            {
                return Err(fail(404, format!("ticket {t} not found")));
            }
            let by = by.as_deref();
            if n == 3 && m == "POST" {
                let j = s.create_job(slug, &body(r)?, by, source_depth(s, r, slug), r.live.as_ref())?;
                noted(&format!("Scheduled the job \"{}\"", super::st(&j, "name")));
                return Ok((201, Some(s.job_view(slug, &j))));
            }
            let jid = p(3);
            if n == 4 && m == "PATCH" {
                let j = s.update_job(slug, jid, &body(r)?, by)?;
                noted(&format!("Changed the job \"{}\"", super::st(&j, "name")));
                return ok(s.job_view(slug, &j));
            }
            if n == 5 && m == "POST" {
                if p(4) == "cancel" {
                    let j = s.cancel_job(slug, jid, by)?;
                    noted(&format!("Cancelled the job \"{}\"", super::st(&j, "name")));
                    return ok(s.job_view(slug, &j));
                }
                if p(4) == "run" {
                    return ok(s.job_view(slug, &s.run_job_now(slug, jid, by)?));
                }
            }
            Err(fail(404, "not found"))
        }
        _ => Err(fail(404, "not found")),
    }
}

/// `void loops.checkNow(...)`: a check after the answer, on a thread of its own.
fn check_later(s: &Arc<Schedules>, slug: &str, id: &str) {
    let (s, slug, id) = (s.clone(), slug.to_string(), id.to_string());
    let run = move || {
        let _ = s.check_now(&slug, &id);
    };
    match tokio::runtime::Handle::try_current() {
        Ok(h) => drop(h.spawn_blocking(run)),
        Err(_) => drop(std::thread::spawn(run)),
    }
}
