//! Who does a task ("Who does tasks", the board's `taskModels` setting): worked out once, when the task is made, and
//! written onto it (`Tickets::task_seat`), so a later change at the desk leaves tasks that exist as they are.
//!
//! 1. The teammate the plan or the call names; an AI it names means the one at work who runs on it, else that AI's own.
//! 2. The board's row for the kind: its `teammate`, or (older rows) the own teammate of its `provider`.
//! 3. Whoever is at the main ticket's desk now ("Follow the ticket"). Reviews too: the teammate that built the work may
//!    review it, in a new session.
//!
//! Model and effort (`task_pick`): always the teammate's own, else the board's for its AI. The row's `effortStep` (-1 or
//! 1) moves the effort one step along that AI's levels, stopping at the ends; with no effort set it steps from the AI's
//! default. A model or effort an older row saved counts for nothing.
//!
//! A `model` or `effort` the call names is for that one task (`pick_for`): checked against the AI of whoever does it, and
//! refused before the task is made when it can't be used. A named effort is used as it is, without the step; with only
//! a model named the effort above becomes the closest one that model offers.

use std::path::Path;
use std::sync::Arc;

use serde_json::{Map, Value};

use super::run_choice;
use super::writer::{EXTRA_FIELDS, Refusal, Tickets, bad, now};
use crate::index::ticket::Tk;
use crate::provider::catalog::provider_setting_keys;
use crate::provider::claude::effort::ClaudeDefaults;
use crate::provider::choice::{AiInfo, ai_id, closest_effort, effort_names};
use crate::provider::{CLAUDE, provider_name};
use crate::team::presets::{MAIN_PRESET, ai_of, own_prompt};
use crate::team::who::Who;

/// What a ticket keeps of whoever does it, next to `provider`, `model` and `effort`. `sameReviewer` stays for tasks
/// made before reviews could go to the builder: nothing reads it.
pub const EXTRA: [&str; 4] = ["teammate", "teammateAt", "teammatePrompt", "sameReviewer"];
/// The effort a task steps from when neither its teammate, the board nor the AI names one.
pub const FALLBACK_EFFORT: &str = "medium";

/// What a new task asks for.
#[derive(Debug, Clone, Copy, Default)]
pub struct TaskAsk<'a> {
    pub kind: Option<&'a str>,
    /// A teammate's name or an AI's id, with or without "@".
    pub teammate: Option<&'a str>,
    pub provider: Option<&'a str>,
    /// Named for this one task.
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
}

/// Somebody who can do a task.
#[derive(Debug, Clone, PartialEq)]
struct Doer {
    /// The teammate's name; None on a board without teammates, where the AI works on the board's settings alone.
    name: Option<String>,
    ai: &'static str,
    prompt: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    /// The AI's own teammate, or the AI alone.
    own: bool,
}

fn text(m: &Map<String, Value>, k: &str) -> Option<String> {
    m.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

impl Doer {
    fn of_ai(ai: &'static str) -> Doer {
        Doer { name: None, ai, prompt: None, model: None, effort: None, own: true }
    }

    fn of_row(row: &Map<String, Value>, ai: &'static str) -> Doer {
        Doer { name: text(row, "name"), ai, prompt: own_prompt(row).map(str::to_string), model: text(row, "model"), effort: text(row, "effort"), own: ai_of(row) == Some(ai) }
    }

    fn key(&self) -> &str {
        self.name.as_deref().unwrap_or(self.ai)
    }
}

/// A row's effort step: -1 (Lower), 1 (Higher) or 0 (the teammate's). Anything else reads as 0, as on the page.
pub fn effort_step(row: Option<&Map<String, Value>>) -> i64 {
    row.map(|r| ckanban_core::home::task_row_step(&Value::Object(r.clone()))).unwrap_or(0)
}

/// `effort` moved `step` along the levels `ai` offers with `model`, stopping at the ends. No effort: the model's default
/// effort, else `default(model)` (what Claude Code uses for it), else `FALLBACK_EFFORT`. Step 0 leaves `effort` as it is.
pub fn stepped(ai: &str, model: Option<&str>, effort: Option<String>, step: i64, info: Option<&AiInfo>, default: impl FnOnce(Option<&str>) -> Option<String>) -> Option<String> {
    if step == 0 {
        return effort;
    }
    let levels: Vec<String> = info.map(|i| i.efforts(model)).filter(|l| !l.is_empty()).unwrap_or_else(|| effort_names(ai).iter().map(|e| e.to_string()).collect());
    let listed = info.and_then(|i| model.and_then(|m| i.model(m)).or_else(|| i.default_model()));
    let base = effort.or_else(|| listed.and_then(|m| m.default_effort.clone())).or_else(|| default(model)).unwrap_or_else(|| FALLBACK_EFFORT.into());
    let at = levels.iter().position(|e| *e == base).or_else(|| {
        let near = closest_effort(Some(&base), &levels)?;
        levels.iter().position(|e| *e == near)
    })?;
    let to = (at as i64 + step).clamp(0, levels.len() as i64 - 1) as usize;
    Some(levels[to].clone())
}

/// The task's model and effort: the teammate's own, else the board's for its AI, the effort moved by `step`.
fn task_pick(d: &Doer, step: i64, profile: Option<&Map<String, Value>>, info: Option<&AiInfo>, default: impl FnOnce(Option<&str>) -> Option<String>) -> (Option<String>, Option<String>) {
    let (mk, ek) = provider_setting_keys(d.ai);
    let board = |k: &str| profile.and_then(|p| text(p, k));
    let model = d.model.clone().or_else(|| board(mk));
    let effort = d.effort.clone().or_else(|| board(ek));
    let effort = stepped(d.ai, model.as_deref(), effort, step, info, default);
    (model, effort)
}

/// `task_pick` with what the call names for this one task: a named model takes the place of the teammate's, a named effort
/// is used as it is (no step). `offers(model)`: the levels the AI has with it.
fn pick_for(d: &Doer, ask: &TaskAsk, step: i64, profile: Option<&Map<String, Value>>, info: Option<&AiInfo>, default: impl FnOnce(Option<&str>) -> Option<String>, offers: impl Fn(Option<&str>) -> Vec<String>) -> (Option<String>, Option<String>) {
    let named = |v: Option<&str>| v.map(str::to_string);
    let with = Doer { model: named(ask.model).or_else(|| d.model.clone()), ..d.clone() };
    let (model, effort) = task_pick(&with, if ask.effort.is_some() { 0 } else { step }, profile, info, default);
    let effort = match (ask.effort, ask.model) {
        (Some(e), _) => Some(e.to_string()),
        (None, Some(m)) => {
            let levels = offers(Some(m));
            effort.and_then(|e| if levels.contains(&e) { Some(e) } else { closest_effort(Some(&e), &levels) })
        }
        (None, None) => effort,
    };
    (model, effort)
}

/// What the choices share, read once.
struct Look<'a> {
    slug: &'a str,
    profile: Option<&'a Map<String, Value>>,
    who: Arc<Who>,
}

fn who_missing(w: &Who, row: Option<&Map<String, Value>>) -> bool {
    w.personal
        && row.is_some_and(|r| match text(r, "teammate") {
            Some(n) => w.saved_choice(&n).is_none(),
            None => text(r, "provider").is_some(),
        })
}
impl Tickets {
    /// What a new task of `planner`'s family holds from whoever does it: `provider`, `model`, `effort`, `teammate`,
    /// `teammateAt` and `teammatePrompt` (only those with a value). 404 for a teammate nobody has, 400 for one that runs
    /// on another AI than the one asked for, or that can't use the model or effort asked for. Blocking (the teammate files, the AIs' model lists).
    pub fn task_seat(&self, slug: &str, planner: &Tk, profile: Option<&Map<String, Value>>, ask: TaskAsk) -> Result<Map<String, Value>, Refusal> {
        let who = self.team().map(|t| t.who(slug)).unwrap_or_default();
        let l = Look { slug, profile, who };
        let main = self.main_of(slug, planner);
        let parent = main.as_deref().unwrap_or(planner);
        let desk = if l.who.personal {
            parent.s("teammate").and_then(|n| l.who.choice(n)).map(|r| self.row_of(r)).unwrap_or_else(|| self.at_the_desk(&l, parent))
        } else {
            self.at_the_desk(&l, parent)
        };
        let row = ask.kind.and_then(|k| profile.and_then(|p| p.get("taskModels")).and_then(|v| v.get(k))).and_then(Value::as_object);
        if ask.teammate.is_none() && (who_missing(&l.who, row) || (l.who.personal && ask.provider.is_some())) {
            return Err((409, "Choose a saved teammate in task settings".into()));
        }
        let set = row.and_then(|r| self.row_doer(&l, r));
        let named = |v: Option<&str>| v.map(|n| n.trim().trim_start_matches('@').to_lowercase()).filter(|n| !n.is_empty());
        let asked_ai = ask.provider.and_then(ai_id);
        let doer = if let Some(n) = named(ask.teammate) {
            let d = self.named_doer(&l, &n).ok_or_else(|| (404, format!("There is no teammate @{n} on this board.")))?;
            if asked_ai.is_some_and(|ai| ai != d.ai) {
                return Err(bad(format!("@{n} runs on {}: leave out provider, or name a teammate that runs on {}", provider_name(d.ai), provider_name(asked_ai.unwrap_or(CLAUDE)))));
            }
            d
        } else if let Some(ai) = asked_ai {
            set.into_iter().chain([desk]).find(|d| d.ai == ai).unwrap_or_else(|| self.ai_doer(&l, ai))
        } else {
            set.unwrap_or(desk)
        };
        let doer = if l.who.personal {
            let r = l.who.choice(doer.key());
            self.row_of(r.ok_or_else(|| (409, "Choose a saved teammate for this task".into()))?)
        } else {
            doer
        };
        // The row's step counts for whoever does the task, also one the call names.
        let step = effort_step(row);
        let picks = ask.model.is_some() || ask.effort.is_some();
        let ais = if step != 0 || picks { self.team().map(|t| t.ais()).unwrap_or_default() } else { Vec::new() };
        let folder = profile.and_then(|p| text(p, "path"));
        let claude = std::cell::LazyCell::new(|| ClaudeDefaults::read(&Default::default(), folder.as_deref().map(Path::new)));
        let offers = |model: Option<&str>| run_choice::offered(doer.ai, model, &ais, &claude);
        let name = doer.name.as_deref().map(|n| run_choice::mention(&l.who, n)).unwrap_or_else(|| provider_name(doer.ai).to_string());
        if let Some(m) = ask.model {
            run_choice::check_model(&name, doer.ai, m, &ais).map_err(bad)?;
        }
        let claude_effort = |model: Option<&str>| (doer.ai == CLAUDE).then(|| claude.effort(model)).flatten();
        let (model, effort) = pick_for(&doer, &ask, step, profile, ais.iter().find(|a| a.id == doer.ai), claude_effort, offers);
        if let Some(e) = ask.effort {
            run_choice::check_effort(&name, doer.ai, model.as_deref(), e, &offers(model.as_deref()), &ais).map_err(bad)?;
        }
        let mut out = Map::new();
        let at = doer.name.is_some().then(now);
        let fields = [("provider", Some(doer.ai.to_string())), ("model", model), ("effort", effort), ("teammate", doer.name), ("teammateAt", at), ("teammatePrompt", doer.prompt)];
        for (k, v) in fields {
            if let Some(v) = v {
                out.insert(k.into(), v.into());
            }
        }
        Ok(out)
    }

    /// The teammate `name` means for a "Who does tasks" row: its name and the AI it runs on.
    pub(super) fn task_mate(&self, who: &Arc<Who>, name: &str) -> Option<(String, &'static str)> {
        let l = Look { slug: "", profile: None, who: who.clone() };
        let name = name.trim().trim_start_matches('@').to_lowercase();
        self.saved_doer(&l, &name).map(|d| (d.name.unwrap_or(name), d.ai))
    }

    fn row_of(&self, r: &Map<String, Value>) -> Doer {
        Doer::of_row(r, self.runs_on(r).unwrap_or(CLAUDE))
    }

    /// AI `ai` by its own name: its own teammate, or the AI alone.
    fn ai_doer(&self, l: &Look, ai: &'static str) -> Doer {
        if l.who.personal {
            return Doer::of_ai(ai);
        }
        l.who.of_ai(ai).map(|r| self.row_of(r)).filter(|d| d.ai == ai).unwrap_or_else(|| Doer::of_ai(ai))
    }

    fn named_doer(&self, l: &Look, name: &str) -> Option<Doer> {
        if name == MAIN_PRESET {
            return None;
        }
        if l.who.personal {
            return l.who.choice(name).map(|r| self.row_of(r));
        }
        l.who.get(name).map(|r| self.row_of(r)).or_else(|| ai_id(name).map(|ai| self.ai_doer(l, ai)))
    }

    /// `named_doer` for a name saved in the board's settings, also by an older version.
    fn saved_doer(&self, l: &Look, name: &str) -> Option<Doer> {
        if l.who.personal && name != MAIN_PRESET {
            return l.who.saved_choice(name).map(|r| self.row_of(r));
        }
        self.named_doer(l, name)
    }

    /// Whoever the board's row names; a teammate deleted since: its AI's own. None: the row names nobody.
    fn row_doer(&self, l: &Look, row: &Map<String, Value>) -> Option<Doer> {
        let mate = text(row, "teammate").and_then(|n| self.saved_doer(l, &n));
        mate.or_else(|| text(row, "provider").as_deref().and_then(ai_id).map(|ai| self.ai_doer(l, ai)))
    }

    /// Whoever is at `main`'s desk, as that ticket keeps them: its own instructions, the AI its runs get.
    fn at_the_desk(&self, l: &Look, main: &Tk) -> Doer {
        let ai = ai_id(&self.provider_of(l.slug, main, l.profile)).unwrap_or(CLAUDE);
        let s = |k: &str| text(&main.json, k);
        let seat = self.at_desk(l.slug, main, l.profile, &l.who);
        match seat {
            // Deleted since: what its ticket kept.
            Some(seat) if seat.row.is_none() => {
                Doer { name: Some(seat.name), ai, prompt: s("teammatePrompt"), model: s("model"), effort: s("effort"), own: false }
            }
            Some(seat) => {
                let mut d = seat.row.map(|r| self.row_of(r)).filter(|d| d.ai == ai).unwrap_or_else(|| self.ai_doer(l, ai));
                if s("teammate").is_some() && !d.own {
                    d.prompt = s("teammatePrompt");
                }
                d
            }
            None => self.ai_doer(l, ai),
        }
    }
}

/// `seat` (`task_seat`) into a new task's `Tickets::create` input; what the input already says wins.
pub fn put_seat(input: &mut Map<String, Value>, seat: Map<String, Value>) {
    let mut extra = input.get(EXTRA_FIELDS).and_then(Value::as_object).cloned().unwrap_or_default();
    for (k, v) in seat {
        let to = if EXTRA.contains(&k.as_str()) { &mut extra } else { &mut *input };
        to.entry(k).or_insert(v);
    }
    if !extra.is_empty() {
        input.insert(EXTRA_FIELDS.into(), Value::Object(extra));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::ModelChoice;
    use serde_json::json;

    fn doer(ai: &'static str, model: Option<&str>, effort: Option<&str>) -> Doer {
        Doer { name: Some("x".into()), model: model.map(str::to_string), effort: effort.map(str::to_string), own: false, ..Doer::of_ai(ai) }
    }

    fn pick(d: &Doer, step: i64, profile: Value, info: Option<&AiInfo>) -> (String, String) {
        let (m, e) = task_pick(d, step, profile.as_object(), info, |_| None);
        (m.unwrap_or("-".into()), e.unwrap_or("-".into()))
    }

    fn is(v: (String, String), m: &str, e: &str) {
        assert_eq!((v.0.as_str(), v.1.as_str()), (m, e));
    }

    fn codex() -> AiInfo {
        let m = |id: &str, efforts: &[&str], default: bool, de: Option<&str>| ModelChoice { id: id.into(), label: id.into(), efforts: efforts.iter().map(|e| e.to_string()).collect(), default, default_effort: de.map(String::from), older: false };
        AiInfo { id: crate::provider::CODEX, ready: true, why: None, at_limit: false, reset_at: None, models: vec![m("gpt-6.1-sol", &["low", "medium", "high", "xhigh"], true, Some("medium")), m("gpt-6.1-mini", &["low", "medium"], false, None)] }
    }

    #[test]
    fn every_kind_runs_on_the_teammate_s_own_model_and_effort() {
        // No fixed model per kind any more: what the teammate has, else the board's for its AI.
        is(pick(&doer("claude", Some("fable"), Some("xhigh")), 0, json!({}), None), "fable", "xhigh");
        is(pick(&doer("claude", None, None), 0, json!({ "model": "opus", "effort": "high" }), None), "opus", "high");
        is(pick(&doer("claude", None, None), 0, json!({}), None), "-", "-");
        is(pick(&doer("codex", None, None), 0, json!({ "codexModel": "gpt-6.1-sol" }), None), "gpt-6.1-sol", "-");
    }

    #[test]
    fn a_step_moves_the_effort_one_level_and_stops_at_the_ends() {
        let mate = doer("claude", Some("opus"), Some("high"));
        is(pick(&mate, 1, json!({}), None), "opus", "xhigh");
        is(pick(&mate, -1, json!({}), None), "opus", "medium");
        is(pick(&doer("claude", None, Some("max")), 1, json!({}), None), "-", "max");
        is(pick(&doer("claude", None, Some("low")), -1, json!({}), None), "-", "low");
        // No effort anywhere: from what Claude Code uses, else medium.
        assert_eq!(task_pick(&doer("claude", None, None), 1, None, None, |_| Some("low".into())).1.as_deref(), Some("medium"));
        assert_eq!(task_pick(&doer("claude", None, None), 1, None, None, |_| None).1.as_deref(), Some("high"));
        // Another AI steps through its own levels for the model, from that model's default effort.
        let info = codex();
        is(pick(&doer("codex", Some("gpt-6.1-sol"), None), 1, json!({}), Some(&info)), "gpt-6.1-sol", "high");
        is(pick(&doer("codex", Some("gpt-6.1-mini"), Some("medium")), 1, json!({}), Some(&info)), "gpt-6.1-mini", "medium");
        is(pick(&doer("codex", None, Some("low")), -1, json!({}), Some(&info)), "-", "low");
    }

    #[test]
    fn a_named_model_or_effort_is_for_that_task() {
        let info = codex();
        let run = |d: &Doer, model: Option<&str>, effort: Option<&str>, step: i64| {
            let ask = TaskAsk { model, effort, ..Default::default() };
            let (m, e) = pick_for(d, &ask, step, None, Some(&info).filter(|i| i.id == d.ai), |_| None, |m| if d.ai == CLAUDE { vec!["low".into(), "medium".into(), "high".into(), "max".into()] } else { info.efforts(m) });
            (m.unwrap_or("-".into()), e.unwrap_or("-".into()))
        };
        let claude = doer("claude", Some("fable"), Some("high"));
        is(run(&claude, Some("opus"), Some("max"), 0), "opus", "max");
        is(run(&claude, None, Some("low"), 0), "fable", "low");
        is(run(&claude, Some("opus"), None, 0), "opus", "high");
        is(run(&claude, None, None, 1), "fable", "xhigh");
        // The step leaves a named effort alone, and still moves the teammate's under a named model.
        is(run(&claude, None, Some("low"), 1), "fable", "low");
        is(run(&claude, Some("opus"), None, -1), "opus", "medium");
        // The named model doesn't offer the teammate's effort: the closest it does.
        is(run(&doer("claude", None, Some("xhigh")), Some("opus"), None, 0), "opus", "high");
        is(run(&doer("codex", Some("gpt-6.1-sol"), Some("xhigh")), Some("gpt-6.1-mini"), None, 0), "gpt-6.1-mini", "medium");
        is(run(&doer("codex", Some("gpt-6.1-sol"), None), None, Some("xhigh"), -1), "gpt-6.1-sol", "xhigh");
    }

    #[test]
    fn a_row_s_step_reads_only_minus_one_or_one() {
        let row = |v: Value| effort_step(v.as_object());
        assert_eq!(row(json!({ "effortStep": 1 })), 1);
        assert_eq!(row(json!({ "effortStep": -1 })), -1);
        assert_eq!(row(json!({ "effortStep": 2 })), 0);
        assert_eq!(row(json!({ "effortStep": 1.0 })), 1);
        assert_eq!(row(json!({ "effortStep": "up" })), 0);
        // An old row with a model and effort: the teammate's.
        assert_eq!(row(json!({ "model": "fable", "effort": "high" })), 0);
        assert_eq!(effort_step(None), 0);
    }
}
