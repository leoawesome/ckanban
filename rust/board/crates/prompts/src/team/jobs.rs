//! The jobs of a teammate besides its tickets: "alerts" (tells the user what needs them: alerts, Inbox, summaries) and
//! "small" (lessons from corrections, simpler words, explanations, related tickets), and who runs each background
//! call (`Team::job_run`, asked by `extras::side_caller`). Schedules are jobs too; they keep their teammate themselves.
//!
//! - Both read text from outside. A teammate on Codex or Grok has one only when somebody picks it (`ONLY_WHEN_PICKED`) and
//!   does it through a locked call; one on Gemini can't have any (`outside_refusal`).
//! - A saved choice is never swapped or rewritten: when its AI can't do the job, the job is off and says who and why.
//! - On Claude a call keeps the model it asks for (Haiku, or Sonnet for the few that had it); on another AI it gets
//!   that AI's light model, never more than the board's own setting for it (`choice::light`).
//! - "alerts" is one job for all boards, so its teammate is one all boards have. "small" is for all boards too, and a
//!   board may have its own.
//! - A board that waits for its move (`Who::waiting`), or has no default teammate yet and nobody picked for the job,
//!   works by its older setting (`helperProvider`).

use std::collections::HashSet;

use serde_json::{Map, Value};

use super::ai_rows::{WAITING, read_object_strict, runs_on, set_board_job};
use super::jsv::Obj;
use super::layers::{self, Level};
use super::moving::MOVED_FILE;
use super::people;
use super::presets;
use super::store::{Fail, Team, WRITES};
use super::who::{JOBS_KEY, Who, read_global};
use crate::provider::choice::{self, AiInfo, ai_id};
use crate::provider::{CLAUDE, GROK, ONLY_WHEN_PICKED, PROVIDER_IDS, board_model, outside_refusal, provider_name};

pub const ALERTS: &str = "alerts";
pub const SMALL: &str = "small";

/// Who makes a background call.
#[derive(Debug, Clone, PartialEq)]
pub enum JobRun {
    /// No teammates to ask yet: the board's older setting.
    Settings,
    On(Box<JobSeat>),
    /// Nobody can do it: why, in one plain line.
    Off(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct JobSeat {
    pub name: String,
    pub ai: &'static str,
    /// For an AI other than Claude: its light model and effort. Claude's calls name their own.
    pub model: Option<String>,
    pub effort: Option<String>,
    /// `{ name, label, face }`, for what the call writes.
    pub card: Value,
}

fn text<'a>(p: &'a Obj, k: &str) -> Option<&'a str> {
    p.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn name_of(p: &Obj) -> &str {
    text(p, "name").unwrap_or("")
}

/// What screens call it after the @: a personal teammate's `name` is its permanent ID.
pub fn handle_of(p: &Obj) -> &str {
    text(p, "handle").unwrap_or(name_of(p))
}

pub fn ai_of_row(p: &Obj) -> &'static str {
    text(p, "provider").and_then(ai_id).unwrap_or(CLAUDE)
}

/// Why a teammate on `ai` can't do the jobs that read text from outside; None when it may.
pub fn job_refusal(job: &str, ai: &str) -> Option<String> {
    let why = outside_refusal(ai).filter(|_| matches!(job, ALERTS | SMALL))?;
    Some(format!("This job reads text from outside, and {why}. So nobody on {} can do it.", provider_name(ai)))
}

/// `job_refusal` for a list of teammates, under the name.
pub fn job_off(job: &str, ai: &str) -> Option<String> {
    outside_refusal(ai).filter(|_| matches!(job, ALERTS | SMALL)).map(|why| format!("Can't do this job: {why}"))
}

const NOBODY: &str = "Choose a teammate on Claude, Codex or Grok to do this job.";

/// A teammate picked for a job, its AI settled on `ais`. One saved without an AI of its own runs on the first that can:
/// for a job never Grok, which nobody picked then. Without another AI that is Claude, so the job is off and says so.
fn for_job(row: &Obj, ais: &[AiInfo]) -> Obj {
    let settled = runs_on(row, ais);
    if ai_of_row(&settled) != GROK || text(row, "provider").and_then(ai_id).is_some() {
        return settled;
    }
    runs_on(row, &ais.iter().filter(|a| a.id != GROK).cloned().collect::<Vec<_>>())
}

/// The teammate that has `job`, its AI settled on `ais`: the saved one, also when its AI can't do it (`job_run` is off
/// then). With nobody saved the default, else the first other one that is set up (then any), in the AIs' usual order; each
/// only if the board may pick it by itself. Personal teammates: the board's default, else the one for all boards. None:
/// nobody.
fn does_job(who: &Who, job: &str, ais: &[AiInfo]) -> Option<Obj> {
    let settled = |r: &Obj| runs_on(r, ais);
    let may = |r: &Obj| !ONLY_WHEN_PICKED.contains(&ai_of_row(r));
    if let Some(row) = who.saved_job(job) {
        return Some(for_job(row, ais));
    }
    if who.personal {
        if who.has_job(job) { return None; }
        // The board's default, else the one for all boards; a default that is gone is never replaced by itself.
        let everywhere = who.starter().and(who.core_agent.as_deref());
        return who.starter().into_iter().chain(everywhere).filter_map(|id| who.choice(id)).map(settled).find(may);
    }
    let first = who.default().map(settled).filter(may);
    first.or_else(|| {
        let ready = |r: &Obj| ais.iter().any(|a| a.id == ai_of_row(r) && a.ready);
        let order = |r: &Obj| PROVIDER_IDS.iter().position(|p| *p == ai_of_row(r));
        who.rows.iter().map(settled).filter(may).min_by_key(|r| (!ready(r), order(r), name_of(r).to_string()))
    })
}

/// The light model and effort of an AI other than Claude: never more than the board's own, and always a model's name when
/// the AI lists any (the locked calls name theirs).
fn light_choice(info: Option<&AiInfo>, profile: Option<&Map<String, Value>>, ai: &str) -> (Option<String>, Option<String>) {
    if ai == CLAUDE {
        return (None, None);
    }
    let (m, e) = board_model(profile, ai);
    let (model, effort) = choice::light(info, m.as_deref(), e.as_deref());
    (model.or_else(|| info?.default_model().or_else(|| info?.models.first()).map(|m| m.id.clone())), effort)
}

impl Team {
    /// The teammates all boards have with their default and jobs; None before the one-time move, with files that can't
    /// be read, or before there is a default or somebody picked for `job`.
    fn who_everywhere(&self, job: &str) -> Option<Who> {
        if let Some(w) = self.personal_who(None) {
            return Some(w);
        }
        read_object_strict(&self.dir.root.join(MOVED_FILE)).ok()??;
        let rows = layers::merge_layers(&[], &self.level_presets(None), &[]);
        let who = Who::new(rows, read_global(&self.dir.root).as_ref(), None);
        who.staffs(job).then_some(who)
    }

    /// Who has `job` on board `slug` (None: for all boards), able to do it or not. None: nobody, or no teammates to ask yet.
    pub fn job_of(&self, slug: Option<&str>, job: &str) -> Option<Obj> {
        let ais = self.ais();
        match slug {
            Some(s) => Some(self.who(s)).filter(|w| w.staffs(job)).and_then(|w| does_job(&w, job, &ais)),
            None => does_job(&self.who_everywhere(job)?, job, &ais),
        }
    }

    /// Who makes a background call of `job` for board `slug` (None: for all boards), and on what. Blocking: the AIs'
    /// states (kept) and a few small files.
    pub fn job_run(&self, slug: Option<&str>, job: &str) -> JobRun {
        let ais = self.ais();
        let row = match slug {
            Some(s) => {
                let who = self.who(s);
                if !who.staffs(job) {
                    return JobRun::Settings;
                }
                does_job(&who, job, &ais)
            }
            None => match self.who_everywhere(job) {
                Some(who) => does_job(&who, job, &ais),
                None => return JobRun::Settings,
            },
        };
        let Some(row) = row else {
            return JobRun::Off(if job == ALERTS { "Choose a teammate on Claude, Codex or Grok to watch alerts." } else { NOBODY }.into());
        };
        let ai = ai_of_row(&row);
        if let Some(why) = job_refusal(job, ai) {
            return JobRun::Off(format!("@{} is saved for this job but can't do it. {why}", handle_of(&row)));
        }
        let info = ais.iter().find(|a| a.id == ai);
        if let Some(i) = info.filter(|i| !i.ready) {
            let why = i.why.clone().unwrap_or_else(|| format!("{} isn't signed in.", provider_name(ai)));
            return JobRun::Off(format!("@{} does this job, but {why}", handle_of(&row)));
        }
        let profile = slug.filter(|_| ai != CLAUDE).and_then(|s| self.dir.work_profile(s).map(|p| p.record.0));
        let (model, effort) = light_choice(info, profile.as_ref(), ai);
        JobRun::On(Box::new(JobSeat {
            name: name_of(&row).to_string(),
            ai,
            model,
            effort,
            card: people::card(&row, &people::faces(&self.dir.root)),
        }))
    }

    /// What a call runs with on `ai` for a board that works by its older setting. Blocking: the AIs' states (kept).
    pub fn job_model(&self, profile: Option<&Map<String, Value>>, ai: &str) -> (Option<String>, Option<String>) {
        light_choice(self.ais().iter().find(|a| a.id == ai), profile, ai)
    }

    /// `{ name, label, face }` of who has `job`, for what the board itself writes for it; None without one.
    pub fn job_card(&self, slug: Option<&str>, job: &str) -> Option<Value> {
        self.job_of(slug, job).map(|r| people::card(&r, &people::faces(&self.dir.root)))
    }

    /// The @handle of the teammate that does `job` for board `slug`.
    pub fn job_handle(&self, slug: Option<&str>, job: &str) -> Option<String> {
        self.job_of(slug, job).map(|r| handle_of(&r).to_string())
    }

    /// The teammate `name` on board `slug` for `job` at `level`, if it may do it: else why not.
    pub fn may_do(&self, slug: &str, name: &str, job: &str, level: Level) -> Result<Obj, Fail> {
        let who = self.who(slug);
        if who.is_waiting() {
            return Err(Fail::new(409, WAITING));
        }
        let name = presets::assignment_id(name);
        let Some(row) = who.choice(&name) else { return Err(Fail::new(404, format!("no teammate \"{name}\" on this board"))) };
        let shared = text(row, "source") == Some("global") || text(row, "base") == Some("global");
        if level == Level::Global && !shared {
            return Err(Fail::new(400, format!("@{} is only on this board, so it can't do a job for all boards", handle_of(row))));
        }
        // For all boards: as all boards have it, not this board's own version.
        let row = if !who.personal && level == Level::Global {
            layers::find(&self.level_presets(None), &name).cloned().unwrap_or_else(|| row.clone())
        } else {
            row.clone()
        };
        let row = runs_on(&row, &self.ais());
        match job_refusal(job, ai_of_row(&row)) {
            Some(why) => Err(Fail::new(409, format!("@{} can't do it. {why}", handle_of(&row)))),
            None => Ok(row),
        }
    }

    /// Edit just one scope. Changing Team must leave this board's own choice alone.
    pub fn small_default(&self, slug: &str, name: &str, shared: bool) -> Result<(), Fail> {
        let _guard = self.naming();
        let level = if shared { Level::Global } else { Level::Board };
        if !name.is_empty() {
            let row = self.may_do(slug, name, SMALL, level)?;
            self.put_job(slug, SMALL, &row, level)
        } else if shared {
            let _w = WRITES.lock();
            self.patch_global(|m| {
                if let Some(Value::Object(jobs)) = m.get_mut("jobs") {
                    jobs.shift_remove(SMALL);
                }
            })
        } else {
            self.patch_board(slug, |p, _| drop_job(p, SMALL))
        }
    }

    /// Gives `job` ("alerts" for all boards, "small" at `level`) to teammate `name`. The board's older setting follows
    /// (`mirror`).
    pub fn set_job(&self, slug: &str, job: &str, name: &str, level: Level) -> Result<(), Fail> {
        let level = if job == ALERTS { Level::Global } else { level };
        let _guard = self.naming();
        let row = self.may_do(slug, name, job, level)?;
        self.put_job(slug, job, &row, level)?;
        if level == Level::Global && job == SMALL {
            // This board follows the one for all boards now.
            self.patch_board(slug, |p, _| drop_job(p, job))?;
        }
        self.jobs_changed(slug, level)
    }

    /// Writes who does `job` at `level`; nothing else follows yet.
    pub(super) fn put_job(&self, slug: &str, job: &str, row: &Obj, level: Level) -> Result<(), Fail> {
        match level {
            Level::Board => self.patch_board(slug, |p, _| set_board_job(p, job, row)),
            Level::Global => {
                let _w = WRITES.lock();
                self.patch_global(|m| {
                    let jobs = m.entry("jobs").or_insert_with(|| Value::Object(Map::new()));
                    if let Value::Object(jobs) = jobs {
                        jobs.insert(job.into(), Value::from(name_of(row)));
                    }
                })
            }
        }
    }

    fn jobs_changed(&self, slug: &str, level: Level) -> Result<(), Fail> {
        let boards: HashSet<String> = if level == Level::Global { self.boards().into_iter().collect() } else { [slug.to_string()].into() };
        for b in boards {
            self.mirror(&b)?;
        }
        Ok(())
    }
}

/// Takes the board's own pick for `job` out of its settings.
pub(super) fn drop_job(p: &mut Map<String, Value>, job: &str) {
    let empty = p.get_mut(JOBS_KEY).and_then(Value::as_object_mut).is_some_and(|jobs| {
        jobs.shift_remove(job);
        jobs.is_empty()
    });
    if empty {
        p.shift_remove(JOBS_KEY);
    }
}
