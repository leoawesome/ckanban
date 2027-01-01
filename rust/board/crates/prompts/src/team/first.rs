//! `POST /api/profiles/:slug/teammates/first`: the first teammate, made at setup. It is the own teammate (`aiOf`) of the
//! AI the user has, under the name they wrote on its nameplate; it becomes the default on every board and has the jobs.
//! Other AIs that are signed in may join in the same step. `GET /teammates` says when a board still needs it
//! (`needsFirst`).

use serde_json::{Value, json};

use super::ai_rows::plan;
use super::jobs::{ALERTS, SMALL};
use super::jsv::Obj;
use super::layers::{self, Level};
use super::presets;
use super::store::{Fail, Team, WRITES};
use super::who::Who;
use crate::provider::choice::ai_id;
use crate::provider::{CLAUDE, CODEX, PROVIDER_IDS, provider_name};

/// The longest name a nameplate takes (`avatars.json` keeps the same for an AI's name).
const MAX_LABEL: usize = 24;

/// Whether setup still has to make the board's first teammate: it has no default one, and whoever is there was added
/// by the board itself (for a review or a squad, or an AI somebody mentioned). Not on a board that waits for its move or
/// can't be read.
pub(super) fn needs_first(who: &Who) -> bool {
    !who.is_waiting() && who.default().is_none() && who.rows.iter().all(|r| presets::ai_of(r).is_some() || r.get("addedBy").is_some_and(Value::is_string))
}

/// The name on the nameplate: one line, its spaces collapsed. Empty: the AI's own name.
fn label_of(v: Option<&Value>, ai: &str) -> Result<String, Fail> {
    let text = match v {
        None | Some(Value::Null) => "",
        Some(Value::String(s)) => s,
        Some(_) => return Err(Fail::new(400, "name must be text")),
    };
    let one = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect::<String>();
    let one = one.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() > MAX_LABEL {
        return Err(Fail::new(400, format!("that name is too long (max {MAX_LABEL} characters)")));
    }
    Ok(if one.is_empty() { provider_name(ai).to_string() } else { one })
}

impl Team {
    /// Makes the board's first teammate. `b`: `{ ai, name?, also? }`, `also` the other AIs that join. 409 when the board
    /// has one already (a second tap, another window) or waits for its move.
    pub fn make_first(&self, slug: &str, b: &Value) -> Result<(), Fail> {
        if !self.has_board_or_none(slug) {
            return Err(Fail::new(404, format!("board {slug} not found")));
        }
        let known = |v: Option<&Value>| v.and_then(Value::as_str).and_then(ai_id).ok_or_else(|| Fail::new(400, format!("ai must be one of {}", PROVIDER_IDS.join(", "))));
        let ai = known(b.get("ai"))?;
        let also = match b.get("also") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(a)) => a.iter().map(|x| known(Some(x))).collect::<Result<Vec<_>, _>>()?,
            Some(_) => return Err(Fail::new(400, "also must be a list of AIs")),
        };
        let label = label_of(b.get("name"), ai)?;
        // A name without Latin letters or digits makes no handle: the AI's own, with the name as written on the plate.
        let handle = Some(presets::preset_name(&label)).filter(|h| !h.is_empty()).unwrap_or_else(|| ai.to_string());
        if presets::is_reserved(&handle) {
            return Err(Fail::new(400, format!("\"{handle}\" is reserved; pick another name")));
        }
        if !self.personal_enabled() && ai_id(&handle).is_some_and(|other| other != ai) {
            return Err(Fail::new(409, format!("@{handle} is the name of another AI's teammate; pick another name")));
        }
        if self.personal_enabled() {
            if !also.is_empty() {
                return Err(Fail::new(400, "Add other teammates separately"));
            }
            let made = self.save_bot(slug, None, &json!({"name":handle,"label":label,"provider":ai}), true, None)?;
            // Its permanent ID, so a new handle keeps the jobs.
            let id = made.get("name").and_then(Value::as_str).filter(|_| matches!(ai, CLAUDE | CODEX));
            // The teammate is there by now and can't be made again: the jobs can still be given in Team.
            if let Some(Err(e)) = id.map(|id| self.first_jobs(Some(id), Some(id))) {
                eprintln!("[team] the first teammate didn't get the jobs: {}", e.message);
            }
            return Ok(());
        }
        // It was mentioned before setup, or an earlier try stopped halfway: that one gets the name.
        let there = {
            let _w = WRITES.lock();
            let who = self.who(slug);
            if who.is_waiting() {
                return Err(Fail::new(409, super::ai_rows::WAITING));
            }
            if !needs_first(&who) {
                return Err(Fail::new(409, "this board has teammates already"));
            }
            let there = who.of_ai(ai).cloned();
            let has = there.as_ref().and_then(|r| r.get("name")).and_then(Value::as_str);
            let (global, boards) = (self.level_presets(None), self.board_rows());
            let taken: Vec<String> = layers::names(&global).into_iter().chain(boards.iter().flat_map(|b| layers::names(&b.rows))).collect();
            if taken.contains(&handle) && has != Some(&handle) {
                return Err(Fail::new(409, format!("there is already a @{handle}")));
            }
            if there.is_none() {
                let (new, own) = plan(&self.dir.root, ai, &global, &boards, &taken);
                let named = |mut r: Obj| {
                    r.insert("name".into(), Value::from(handle.clone()));
                    r.insert("label".into(), Value::from(label.clone()));
                    r
                };
                self.with_joining_face(slug, &handle, &label, "", || {
                    self.add_rows(None, new.into_iter().map(named).collect())
                })?;
                for (b, r) in own {
                    self.add_rows(Some(&b), vec![named(r)])?;
                }
            }
            there
        };
        if let Some(r) = there {
            let s = |k: &str| r.get(k).and_then(Value::as_str);
            let level = if s("source") == Some("board") { "board" } else { "global" };
            if let Some(old) = s("name").filter(|n| *n != handle) {
                self.rename_preset(slug, old, Some(&json!(handle)), Some(level))?;
            }
            self.save_preset(slug, Some(&json!({ "name": handle, "label": label })), Some(&json!(level)))?;
        }
        for other in also.iter().filter(|o| **o != ai) {
            self.ensure_ai(slug, other)?;
        }
        // The jobs that read text from outside go to Claude when it joined, else to the first one when that is Codex. Never
        // to Gemini or Grok by themselves: nobody has them then, until the user picks (`provider::ONLY_WHEN_PICKED`).
        let claude = (ai == CLAUDE || also.contains(&CLAUDE)).then(|| self.who(slug).name_of_ai(CLAUDE));
        let first = matches!(ai, CLAUDE | CODEX).then(|| handle.clone());
        let (alerts, small) = (first.clone().or_else(|| claude.clone()), claude.or(first));
        self.first_jobs(alerts.as_deref(), small.as_deref())?;
        // A board that already picked another AI keeps it: that AI's teammate is its default.
        for b in self.boards().into_iter().filter(|b| b != slug && !self.who(b).is_waiting() && self.who(b).default().is_none()) {
            let picked = self.profile_map(&b).and_then(|p| p.get("provider").and_then(Value::as_str).and_then(ai_id)).filter(|p| *p != ai);
            if let Some(p) = picked {
                let r = self.ensure_ai(&b, p)?;
                self.set_default(&b, r.get("name").and_then(Value::as_str).unwrap_or(p), Level::Board)?;
            }
        }
        self.set_default(slug, &handle, Level::Global)?;
        self.teammate_changed(slug, Level::Global, (label != provider_name(ai)).then_some((ai, label)));
        Ok(())
    }

    /// Saves who does the two jobs for all boards. Welcoming the first teammate is the user's pick; one saved already stays.
    fn first_jobs(&self, alerts: Option<&str>, small: Option<&str>) -> Result<(), Fail> {
        let _w = WRITES.lock();
        self.patch_global(|m| {
            let mut jobs = m.get("jobs").and_then(Value::as_object).cloned().unwrap_or_default();
            for (k, v) in [(ALERTS, alerts), (SMALL, small)] {
                if let Some(v) = v {
                    jobs.entry(k).or_insert(json!(v));
                }
            }
            m.insert("jobs".into(), Value::Object(jobs));
        })
    }
}
