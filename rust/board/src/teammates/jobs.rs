//! Who does which job on a board, for the teammates list and `PUT jobs`: "alerts" (one for all boards), "small" (for all
//! boards, or this board's own) and every schedule. Who a job falls to is worked out in `team::jobs` and
//! `schedules::runs_on::worker`; here they are put side by side.

use serde_json::{Map, Value, json};

use super::{Refused, Teammates, refused};
use crate::schedules::{cron, runs_on};
use crate::team::jobs::{ALERTS, JobRun, SMALL};
use crate::team::layers::Level;

pub const ALERTS_TITLE: &str = "Tells you what needs you";
pub const ALERTS_NOTE: &str = "Alerts, the Inbox and summaries, for all boards";
pub const SMALL_TITLE: &str = "Small jobs";
pub const SMALL_NOTE: &str = "Lessons from your corrections, simpler words, explanations, related tickets";

pub const TASKS_TITLE: &str = "Who does tasks";
pub const TASKS_NOTE: &str = "The kinds of task it does by the settings";

/// A job on a board: who does it by name (None: nobody), and the job as the routes give it.
pub type Job = (Option<String>, Map<String, Value>);

impl Teammates {
    /// The board's jobs, "alerts" and "small" first. Each `{id, kind, title, note, scope, off}` (`off`: why nobody does it
    /// now), a schedule also `{enabled, named}` (`named` false: it goes with the default teammate).
    pub fn jobs(&self, slug: &str) -> Vec<Job> {
        let board_pick = self.runs.profile(slug).is_some_and(|p| p.get("teammateJobs").and_then(|j| j.get(SMALL)).is_some_and(Value::is_string));
        let mut out = Vec::new();
        for (id, at, title, note, scope) in [(ALERTS, None, ALERTS_TITLE, ALERTS_NOTE, "global"), (SMALL, Some(slug), SMALL_TITLE, SMALL_NOTE, if board_pick { "board" } else { "global" })] {
            let who = self.team.job_of(at, id).and_then(|r| r.get("name").and_then(Value::as_str).map(str::to_string));
            let off = match self.team.job_run(at, id) {
                JobRun::Off(why) => json!(why),
                _ => Value::Null,
            };
            let v = json!({ "id": id, "kind": id, "title": title, "note": note, "scope": scope, "off": off });
            out.push((who, v.as_object().cloned().unwrap_or_default()));
        }
        let who = self.team.who(slug);
        for s in self.schedules.files.list_schedules(slug) {
            let text = |k: &str| s.get(k).and_then(Value::as_str).unwrap_or("");
            let w = runs_on::worker(&s, &who);
            let off = match (&w, text("teammate")) {
                (None, t) if !t.is_empty() => json!(format!("@{t} was deleted, so it doesn't run. Give it to someone.")),
                _ => Value::Null,
            };
            let v = json!({
                "id": format!("schedule:{}", text("id")), "kind": "schedule", "title": text("name"), "note": cron::describe(text("cron")), "scope": "board", "off": off,
                "enabled": s.get("enabled") == Some(&Value::Bool(true)), "named": w.as_ref().is_some_and(|w| w.named),
            });
            out.push((w.map(|w| w.name), v.as_object().cloned().unwrap_or_default()));
        }
        out
    }

    /// `PUT jobs` `{ jobs: { "<job id>": "<teammate>" }, scope }`: everything is checked first, then each job is given.
    /// `scope`: for "small", this board ("board", the default) or all boards ("global"); "alerts" is always for all.
    pub fn put_jobs(&self, slug: &str, body: &Value) -> Result<(), Refused> {
        let Some(want) = body.get("jobs").and_then(Value::as_object).filter(|j| !j.is_empty()) else {
            return Err(refused(400, "jobs is required: { \"small\": \"a teammate's name\" }, with alerts, small or schedule:<id>"));
        };
        let level = Level::of(Some(body.get("scope").unwrap_or(&Value::from("board")))).ok_or_else(|| refused(400, "scope must be board or global"))?;
        let mut give: Vec<(String, String)> = Vec::new();
        let _g = self.busy.lock();
        for (id, to) in want {
            let Some(name) = to.as_str().map(|n| crate::team::presets::assignment_id(n.trim().trim_start_matches('@'))).filter(|n| !n.is_empty()) else {
                return Err(refused(400, format!("{id}: say which teammate")));
            };
            if id != ALERTS && id != SMALL {
                let Some(sid) = id.strip_prefix("schedule:") else { return Err(refused(400, format!("\"{id}\" is not a job: use alerts, small or schedule:<id>"))) };
                self.schedules.get_schedule(slug, sid).map_err(|f| refused(f.0, f.1))?;
            }
            let at = if id == ALERTS { Level::Global } else if id == SMALL { level } else { Level::Board };
            self.team.may_do(slug, &name, id, at)?;
            give.push((id.clone(), name));
        }
        for (id, name) in give {
            match id.strip_prefix("schedule:") {
                Some(sid) => self.give_schedule(slug, sid, &name)?,
                None => self.team.set_job(slug, &id, &name, level)?,
            }
        }
        self.look_at_alerts();
        Ok(())
    }

    /// A schedule runs as teammate `name` now.
    fn give_schedule(&self, slug: &str, sid: &str, name: &str) -> Result<(), Refused> {
        for _ in 0..3 {
            let s = self.schedules.get_schedule(slug, sid).map_err(|f| refused(f.0, f.1))?;
            let (was, now) = (runs_on::worker_fields(&s), as_teammate(name));
            if was == now || self.schedules.hand_schedule(slug, sid, &was, &now).map_err(|f| refused(f.0, f.1))? {
                return Ok(());
            }
        }
        Err(refused(409, "this schedule is being changed: try again"))
    }
}

/// `runs_on::worker_fields` of a schedule that runs as `name`.
pub fn as_teammate(name: &str) -> Value {
    json!({ "teammate": name, "provider": null, "model": null, "effort": null })
}
