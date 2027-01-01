//! One teammate's whole life on a board, put together from every part that knows a piece of it: its jobs (`jobs.rs`),
//! where it is right now (`now.rs`), deleting it with a hand-over (`handover.rs`, `delete.rs`), and removing the AI it runs
//! on (`ais.rs`). The rows themselves,
//! the default and the memory are `team` (`ckanban-board-prompts`); this module sits above the run loop, schedules and
//! meetings, because a teammate's desks and jobs are there.
//!
//! Routes under `/api/profiles/:slug` (contracts/api.md "One list of teammates"): `GET teammates`,
//! `POST teammates/default`, `GET teammates/:name/now`, `GET teammates/:name/handover`, `POST teammates/:name/delete`,
//! `POST teammates/undo-delete`, `PUT jobs`, `GET ais/:ai/removal`, `POST ais/:ai/remove`, `POST ais/undo-remove`,
//! `POST ais/:ai/add`, and the older `DELETE huddle-presets/:name`, which follows the same rules.
//! Anyone reads; the user and every run or chat that works now change (checked by the server, `rust/src/identify.rs`).

pub mod ais;
pub mod delete;
pub mod handover;
mod instructions;
pub mod jobs;
mod manage;
pub mod now;

use std::sync::{Arc, OnceLock};

use parking_lot::ReentrantMutex;
use serde_json::{Value, json};

use crate::core::Core;
use crate::runloop::RunLoop;
use crate::schedules::Schedules;
use crate::team::Team;
use crate::team::jobs::{ALERTS, JobRun, SMALL, job_off, job_refusal};
use crate::team::routes::{self, Answer, Call};
use crate::team::store::Fail;

/// Told who does the alerts job now (its card) and why nobody can.
pub type AlertsJob = Arc<dyn Fn(Option<Value>, Option<String>) + Send + Sync>;

pub struct Teammates {
    pub team: Arc<Team>,
    pub core: Arc<Core>,
    pub runs: Arc<RunLoop>,
    pub schedules: Arc<Schedules>,
    alerts: OnceLock<AlertsJob>,
    ai_removed: OnceLock<ais::AiRemoved>,
    /// One change of jobs, deletion, removal of an AI or Undo at a time.
    busy: ReentrantMutex<()>,
}

/// A request turned down: the status and the whole answer (`error`, and for a deletion what is still open).
#[derive(Debug)]
pub struct Refused {
    pub status: u16,
    pub body: Value,
}

pub fn refused(status: u16, message: impl Into<String>) -> Refused {
    Refused { status, body: json!({ "error": message.into() }) }
}

impl From<Fail> for Refused {
    fn from(f: Fail) -> Refused {
        refused(f.status, f.message)
    }
}

/// What a request asks for.
#[derive(Debug, PartialEq)]
enum Ask<'a> {
    List,
    Default,
    Now(&'a str),
    Handover(&'a str),
    Delete(&'a str),
    Manage,
    UndoDelete,
    Jobs,
    /// What removing an AI changes, on all boards.
    AiRemoval(&'a str),
    RemoveAi(&'a str),
    UndoRemoveAi,
    AddAi(&'a str),
    /// `DELETE huddle-presets/:name`.
    OldDelete(&'a str),
}

fn ask<'a>(method: &str, parts: &'a [String]) -> Option<Ask<'a>> {
    if parts.len() < 3 || parts[0] != "profiles" {
        return None;
    }
    let p: Vec<&str> = parts[2..].iter().map(String::as_str).collect();
    Some(match (method, p.as_slice()) {
        ("POST", ["teammates", "manage"]) => Ask::Manage,
        ("GET", ["teammates"]) => Ask::List,
        ("POST", ["teammates", "default"]) => Ask::Default,
        ("POST", ["teammates", "undo-delete"]) => Ask::UndoDelete,
        ("GET", ["teammates", n, "now"]) => Ask::Now(n),
        ("GET", ["teammates", n, "handover"]) => Ask::Handover(n),
        ("POST", ["teammates", n, "delete"]) => Ask::Delete(n),
        ("PUT", ["jobs"]) => Ask::Jobs,
        ("GET", ["ais", ai, "removal"]) => Ask::AiRemoval(ai),
        ("POST", ["ais", "undo-remove"]) => Ask::UndoRemoveAi,
        ("POST", ["ais", ai, "remove"]) => Ask::RemoveAi(ai),
        ("POST", ["ais", ai, "add"]) => Ask::AddAi(ai),
        ("DELETE", ["huddle-presets", n]) => Ask::OldDelete(n),
        _ => return None,
    })
}

/// Whether this request is one of the routes here.
pub fn claims(method: &str, parts: &[String]) -> bool {
    ask(method, parts).is_some()
}

fn body(call: &Call) -> Result<Value, Refused> {
    if call.body.iter().all(u8::is_ascii_whitespace) {
        return Ok(json!({}));
    }
    ckanban_core::datafile::parse_json(&String::from_utf8_lossy(call.body)).filter(Value::is_object).ok_or_else(|| refused(400, "invalid JSON body"))
}

impl Teammates {
    pub fn new(core: Arc<Core>, team: Arc<Team>, runs: Arc<RunLoop>, schedules: Arc<Schedules>) -> Arc<Teammates> {
        Arc::new(Teammates { team, core, runs, schedules, alerts: OnceLock::new(), ai_removed: OnceLock::new(), busy: ReentrantMutex::new(()) })
    }

    pub fn on_alerts_job(&self, f: AlertsJob) {
        let _ = self.alerts.set(f);
    }

    /// Looks again who tells the user what needs them, for the alerts' name and face and the helper's state. Blocking.
    pub fn look_at_alerts(&self) {
        let Some(f) = self.alerts.get() else { return };
        let off = match self.team.job_run(None, ALERTS) {
            JobRun::Off(why) => Some(why),
            _ => None,
        };
        let mut by = self.team.job_card(None, ALERTS);
        if let (Some(Value::Object(b)), Some(row)) = (by.as_mut(), self.team.job_of(None, ALERTS)) {
            b.insert("ai".into(), crate::team::jobs::ai_of_row(&row).into());
            b.insert("handle".into(), crate::team::jobs::handle_of(&row).into());
        }
        f(by, off);
    }

    /// Answers a request `claims` took. Blocking: run it off the async runtime.
    pub fn answer(self: &Arc<Self>, call: &Call) -> Answer {
        let slug = call.parts[1].as_str();
        // Before there is a board, the Chat page asks who is there (`team/routes.rs`).
        let known = if matches!((call.method, &call.parts[2..]), ("GET", [t]) if t == "teammates") { self.team.has_board_or_none(slug) } else { self.team.has_board(slug) };
        if !known {
            return Answer { status: 404, value: json!({ "error": format!("board {slug} not found") }), success: false };
        }
        let Some(ask) = ask(call.method, call.parts) else {
            return Answer { status: 404, value: json!({ "error": "not found" }), success: false };
        };
        match self.run(slug, &ask, call) {
            Ok(value) => Answer { status: 200, value, success: true },
            Err(r) => Answer { status: r.status, value: r.body, success: false },
        }
    }

    fn run(self: &Arc<Self>, slug: &str, ask: &Ask, call: &Call) -> Result<Value, Refused> {
        match ask {
            Ask::Manage => self.manage(slug, &body(call)?, call.by.as_deref()),
            Ask::List => self.list(slug),
            Ask::Default => {
                let a = routes::answer(&self.team, call);
                if !a.success {
                    return Err(Refused { status: a.status, body: a.value });
                }
                if matches!(body(call)?["scope"].as_str(), Some("core" | "global")) {
                    self.core.bus.emit_json(json!({ "type": "core-agent.updated" }));
                }
                self.look_at_alerts();
                self.list(slug)
            }
            Ask::Now(n) => self.now_of(slug, n),
            Ask::Handover(n) => self.handover(slug, n, call.scope.as_deref()),
            Ask::Delete(n) => self.delete(slug, n, &body(call)?),
            Ask::UndoDelete => self.undo_delete(slug, &body(call)?),
            Ask::Jobs => {
                self.put_jobs(slug, &body(call)?)?;
                self.list(slug)
            }
            Ask::AiRemoval(ai) => self.ai_removal(slug, ai),
            Ask::RemoveAi(ai) => self.remove_ai(slug, ai, &body(call)?),
            Ask::UndoRemoveAi => self.undo_remove_ai(&body(call)?, call.by_ai),
            // An AI that is refused because the user removed this one can't add it back by itself.
            Ask::AddAi(_) if call.by_ai => Err(refused(403, ais::ONLY_THE_USER)),
            Ask::AddAi(ai) => self.add_ai(ai),
            Ask::OldDelete(n) => self.old_delete(slug, n, call.scope.as_deref()),
        }
    }

    /// `GET teammates`: the team's own list with each one's jobs, counts and why it can't do jobs that read text from
    /// outside, and the board's jobs side by side.
    pub fn list(&self, slug: &str) -> Result<Value, Refused> {
        let mut v = self.team.people(slug)?;
        let jobs = self.jobs(slug);
        let places = self.places(slug);
        for t in v["teammates"].as_array_mut().into_iter().flatten() {
            let name = t["name"].as_str().unwrap_or("").to_string();
            t["jobs"] = jobs.iter().filter(|(w, _)| w.as_deref() == Some(name.as_str())).map(|(_, j)| Value::Object(j.clone())).collect();
            t["counts"] = now::counts(&places, &name);
            t["outsideJobs"] = json!({ "can": true, "why": null });
            let ai = t["runsOn"]["ai"].as_str().unwrap_or("");
            let alerts = job_refusal(ALERTS, ai).is_none();
            if let Some(why) = job_off(SMALL, ai) {
                t["outsideJobs"] = json!({ "can": false, "why": why, "alerts": alerts });
            }
        }
        v["jobs"] = jobs
            .into_iter()
            .map(|(w, mut j)| {
                j.insert("who".into(), w.map(Value::from).unwrap_or(Value::Null));
                Value::Object(j)
            })
            .collect();
        Ok(v)
    }

    /// `GET teammates/:name/now`.
    fn now_of(&self, slug: &str, name: &str) -> Result<Value, Refused> {
        let name = crate::team::presets::assignment_id(name);
        let who = self.team.who(slug);
        let Some(row) = who.get(&name) else { return Err(refused(404, format!("no teammate \"{name}\" on this board"))) };
        let work = self.team.work_of(&crate::team::ai_rows::runs_on(row, &self.team.ais()));
        let places = self.places(slug);
        let counts = now::counts(&places, &name);
        let mine: Vec<Value> = places.into_iter().filter(|(w, _)| *w == name).map(|(_, p)| p).collect();
        Ok(json!({ "name": name, "canWork": work.can, "restsTill": work.rests_till, "why": work.why, "places": mine, "counts": counts }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parts(p: &str) -> Vec<String> {
        p.split('/').map(str::to_string).collect()
    }

    #[test]
    fn takes_its_own_routes_only() {
        for (m, p) in [
            ("GET", "profiles/b/teammates"),
            ("POST", "profiles/b/teammates/default"),
            ("GET", "profiles/b/teammates/x/now"),
            ("GET", "profiles/b/teammates/x/handover"),
            ("POST", "profiles/b/teammates/x/delete"),
            ("POST", "profiles/b/teammates/undo-delete"),
            ("PUT", "profiles/b/jobs"),
            ("GET", "profiles/b/ais/codex/removal"),
            ("POST", "profiles/b/ais/codex/remove"),
            ("POST", "profiles/b/ais/codex/add"),
            ("POST", "profiles/b/ais/undo-remove"),
            ("DELETE", "profiles/b/huddle-presets/x"),
        ] {
            assert!(claims(m, &parts(p)), "{m} {p}");
        }
        // The board's one-time jobs and the other preset routes are somebody else's.
        for (m, p) in [("GET", "profiles/b/jobs"), ("POST", "profiles/b/jobs"), ("PUT", "profiles/b/jobs/1"), ("PUT", "profiles/b/huddle-presets/x"), ("GET", "profiles"), ("DELETE", "profiles/b/teammates/x")] {
            assert!(!claims(m, &parts(p)), "{m} {p}");
        }
    }
}
