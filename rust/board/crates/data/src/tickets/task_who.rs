//! Who does a task ("Who does tasks", the board's `taskModels` setting): worked out once, when the task is made, and
//! written onto it (`Tickets::task_seat`), so a later change at the desk leaves tasks that exist as they are.
//!
//! 1. The teammate the plan or the call names; an AI it names means the one at work who runs on it, else that AI's own.
//! 2. The board's row for the kind: its `teammate`, or (older rows) the own teammate of its `provider`.
//! 3. A review nobody is named for: another teammate than the one who built it that can work now, a reviewer first.
//!    Nobody else can: the copy below, marked `sameReviewer` so its report says so.
//! 4. A copy of whoever is at the main ticket's desk now.
//!
//! Model and effort (`task_pick`): what the board saved for the kind, else for designing, building, fixing and testing the
//! teammate's own, else what that AI used for the kind before teammates did tasks (`kind_pick`). An AI's own teammate
//! is everyone's default, so its own model and effort only count where they are lighter than that: by default no task
//! costs more than it did.

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::{Map, Value};

use super::norm::{kind_pick, valid_effort_for, valid_model_for};
use super::writer::{EXTRA_FIELDS, Refusal, Tickets, bad, children_of, now, resolve_deps};
use crate::index::ticket::Tk;
use crate::provider::choice::ai_id;
use crate::provider::{CLAUDE, provider_name};
use crate::team::presets::{MAIN_PRESET, ai_of, own_prompt};
use crate::team::who::Who;

/// The ticket field of a review whose reviewer also built the work: its run says so in its report.
pub const SAME_REVIEWER: &str = "sameReviewer";
pub const SAME_REVIEWER_NOTE: &str = "Nobody else could work when this review was made, so the same teammate that built the work reviews it.";
/// What a ticket keeps of whoever does it, next to `provider`, `model` and `effort`.
pub const EXTRA: [&str; 4] = ["teammate", "teammateAt", "teammatePrompt", SAME_REVIEWER];
/// The kinds that run on the teammate's own model and effort.
pub const OWN_MODEL_KINDS: [&str; 4] = ["design", "build", "fix", "test"];

/// What a new task asks for.
#[derive(Debug, Clone, Copy, Default)]
pub struct TaskAsk<'a> {
    pub kind: Option<&'a str>,
    /// A teammate's name or an AI's id, with or without "@".
    pub teammate: Option<&'a str>,
    pub provider: Option<&'a str>,
    /// The sibling tasks (ids or plan keys) it waits for: a review looks there for who built the work.
    pub depends_on: &'a [String],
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
    reviewer: bool,
}

fn text(m: &Map<String, Value>, k: &str) -> Option<String> {
    m.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

impl Doer {
    fn of_ai(ai: &'static str) -> Doer {
        Doer { name: None, ai, prompt: None, model: None, effort: None, own: true, reviewer: false }
    }

    fn of_row(row: &Map<String, Value>, ai: &'static str) -> Doer {
        let name = text(row, "name");
        let reviewer = text(row, "gallery").as_deref() == Some("reviewer") || name.as_deref().is_some_and(|n| n == "reviewer" || n.starts_with("reviewer-"));
        Doer {
            name,
            ai,
            prompt: own_prompt(row).map(str::to_string),
            model: text(row, "model"),
            effort: text(row, "effort"),
            own: ai_of(row) == Some(ai),
            reviewer,
        }
    }

    fn key(&self) -> &str {
        self.name.as_deref().unwrap_or(self.ai)
    }
}

/// Claude's models from light to heavy; None: not one the board knows.
fn weight(model: &str) -> Option<usize> {
    let m = model.to_lowercase();
    // "opus[1m]" and "opusplan" weigh as much as opus.
    ["haiku", "sonnet", "opus", "fable"].iter().position(|f| m.contains(f))
}

fn effort_weight(effort: &str) -> Option<usize> {
    ["low", "medium", "high", "xhigh", "max"].iter().position(|e| *e == effort)
}

/// `own` where it is lighter than `usual`, else `usual`.
fn lighter(own: Option<String>, usual: Option<String>, weigh: impl Fn(&str) -> Option<usize>) -> Option<String> {
    let light = matches!((own.as_deref().and_then(&weigh), usual.as_deref().and_then(&weigh)), (Some(a), Some(b)) if a < b);
    if light { own } else { usual }
}

/// The task's model and effort when its maker names none (see the top).
fn task_pick(d: &Doer, kind: Option<&str>, profile: Option<&Map<String, Value>>) -> (Option<String>, Option<String>) {
    let Some(kind) = kind else {
        // No kind: an AI's own teammate says it when the run starts, as at any desk.
        return if d.own { (None, None) } else { (d.model.clone(), d.effort.clone()) };
    };
    let row = profile.and_then(|p| p.get("taskModels")).and_then(|v| v.get(kind)).and_then(Value::as_object);
    // A row without an AI holds Claude's names.
    let row = row.filter(|r| text(r, "provider").as_deref().unwrap_or(CLAUDE) == d.ai);
    let saved = (
        row.and_then(|r| text(r, "model")).filter(|m| valid_model_for(d.ai, m)),
        row.and_then(|r| text(r, "effort")).filter(|e| valid_effort_for(d.ai, e)),
    );
    let mut plain = profile.cloned().unwrap_or_default();
    plain.shift_remove("taskModels");
    let usual = kind_pick(d.ai, Some(kind), Some(&plain));
    let (model, effort) = if !OWN_MODEL_KINDS.contains(&kind) {
        usual
    } else if !d.own {
        (d.model.clone().or(usual.0), d.effort.clone().or(usual.1))
    } else if d.ai == CLAUDE {
        (lighter(d.model.clone(), usual.0, weight), lighter(d.effort.clone(), usual.1, effort_weight))
    } else {
        // The same value twice: the board keeps another AI's settings equal to its own teammate's.
        (usual.0.or(d.model.clone()), usual.1.or(d.effort.clone()))
    };
    (saved.0.or(model), saved.1.or(effort))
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
            Some(n) => w.choice(&n).is_none(),
            None => text(r, "provider").is_some_and(|a| w.for_agent(&a).is_none()),
        })
}
impl Tickets {
    /// What a new task of `planner`'s family holds from whoever does it: `provider`, `model`, `effort`, `teammate`,
    /// `teammateAt`, `teammatePrompt` and `sameReviewer` (only those with a value). 404 for a teammate
    /// nobody has, 400 for one that runs on another AI than the one asked for. Blocking (the teammate files).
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
        if who_missing(&l.who, row) && ask.teammate.is_none() && ask.provider.is_none() {
            return Err((409, "Choose a saved bot in task settings".into()));
        }
        let set = row.and_then(|r| self.row_doer(&l, r));
        let named = |v: Option<&str>| v.map(|n| n.trim().trim_start_matches('@').to_lowercase()).filter(|n| !n.is_empty());
        let asked_ai = ask.provider.and_then(ai_id);
        let mut same = false;
        let doer = if let Some(n) = named(ask.teammate) {
            let d = self.named_doer(&l, &n).ok_or_else(|| (404, format!("There is no teammate @{n} on this board.")))?;
            if asked_ai.is_some_and(|ai| ai != d.ai) {
                return Err(bad(format!("@{n} runs on {}: leave out provider, or name a teammate that runs on {}", provider_name(d.ai), provider_name(asked_ai.unwrap_or(CLAUDE)))));
            }
            d
        } else if let Some(ai) = asked_ai {
            set.into_iter().chain([desk]).find(|d| d.ai == ai).unwrap_or_else(|| self.ai_doer(&l, ai))
        } else if let Some(d) = set {
            d
        } else if ask.kind == Some("review") {
            // A model or effort saved for reviews stays on the AI it was saved for.
            let only = row.map(|_| desk.ai);
            let built = self.builders(&l, planner, ask.depends_on, &desk);
            match self.reviewer(&l, &built, &desk, only) {
                Some(d) => d,
                None => {
                    same = built.contains(desk.key());
                    desk
                }
            }
        } else {
            desk
        };
        let doer = if l.who.personal {
            let r = if ask.teammate.is_none() && asked_ai.is_some() { l.who.for_agent(doer.ai) } else { l.who.choice(doer.key()) };
            let selected = self.row_of(r.ok_or_else(|| (409, "Choose a saved bot for this task".into()))?);
            selected
        } else {
            doer
        };
        let (model, effort) = task_pick(&doer, ask.kind, profile);
        let mut out = Map::new();
        let at = doer.name.is_some().then(now);
        let fields = [("provider", Some(doer.ai.to_string())), ("model", model), ("effort", effort), ("teammate", doer.name), ("teammateAt", at), ("teammatePrompt", doer.prompt)];
        for (k, v) in fields {
            if let Some(v) = v {
                out.insert(k.into(), v.into());
            }
        }
        if same {
            out.insert(SAME_REVIEWER.into(), true.into());
        }
        Ok(out)
    }

    /// The teammate `name` means for a "Who does tasks" row: its name and the AI it runs on.
    pub(super) fn task_mate(&self, who: &Arc<Who>, name: &str) -> Option<(String, &'static str)> {
        let l = Look { slug: "", profile: None, who: who.clone() };
        let name = name.trim().trim_start_matches('@').to_lowercase();
        self.named_doer(&l, &name).map(|d| (d.name.unwrap_or(name), d.ai))
    }

    fn row_of(&self, r: &Map<String, Value>) -> Doer {
        Doer::of_row(r, self.runs_on(r).unwrap_or(CLAUDE))
    }

    /// AI `ai` by its own name: its own teammate, or the AI alone.
    fn ai_doer(&self, l: &Look, ai: &'static str) -> Doer {
        if l.who.personal {
            return l.who.for_agent(ai).map(|r| self.row_of(r)).unwrap_or_else(|| Doer::of_ai(ai));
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

    /// Whoever the board's row names; a teammate deleted since: its AI's own. None: the row names nobody.
    fn row_doer(&self, l: &Look, row: &Map<String, Value>) -> Option<Doer> {
        let mate = text(row, "teammate").and_then(|n| self.named_doer(l, &n));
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
                Doer { name: Some(seat.name), ai, prompt: s("teammatePrompt"), model: s("model"), effort: s("effort"), own: false, reviewer: false }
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

    /// Who built what a new review looks at: the build and fix tasks it waits for, directly or through other tasks, else
    /// whoever is at the desk.
    fn builders(&self, l: &Look, planner: &Tk, deps: &[String], desk: &Doer) -> HashSet<String> {
        let list = self.list(l.slug);
        let kids: Vec<Arc<Tk>> = children_of(&list, &planner.id).into_iter().cloned().collect();
        let is = |t: &Tk, r: &String| t.id == *r || t.s("planKey") == Some(r.as_str());
        let mut todo: Vec<Arc<Tk>> = kids.iter().filter(|k| deps.iter().any(|r| is(k, r))).cloned().collect();
        let mut seen = HashSet::new();
        let mut out = HashSet::new();
        while let Some(t) = todo.pop() {
            if !seen.insert(t.id.clone()) {
                continue;
            }
            if matches!(t.s("kind"), Some("build" | "fix")) {
                let seat = self.at_desk(l.slug, &t, l.profile, &l.who).map(|s| s.name);
                out.insert(seat.unwrap_or_else(|| self.provider_of(l.slug, &t, l.profile)));
            }
            todo.extend(resolve_deps(&t, &kids).0);
        }
        if out.is_empty() {
            out.insert(desk.key().to_string());
        }
        out
    }

    /// Who reviews when nobody is named: not one who built it, able to work now; a reviewer first, then whoever is at
    /// the desk, the AIs' own teammates and the others, each time the desk's AI before another. `only`: on that AI.
    fn reviewer(&self, l: &Look, built: &HashSet<String>, desk: &Doer, only: Option<&str>) -> Option<Doer> {
        let rows = l.who.rows.iter().map(|r| self.row_of(r)).filter(|d| d.key() != desk.key() && d.key() != MAIN_PRESET);
        let mut all: Vec<Doer> = std::iter::once(desk.clone())
            .chain(rows)
            .filter(|d| (!l.who.personal || l.who.choice(d.key()).is_some()) && !built.contains(d.key()) && only.is_none_or(|ai| d.ai == ai))
            .collect();
        let place = |d: &Doer| match d {
            d if d.reviewer => 0,
            d if d.key() == desk.key() => 1,
            d if d.own => 2,
            _ => 3,
        };
        all.sort_by_key(|d| (place(d), d.ai != desk.ai));
        let hooks = self.hooks();
        all.into_iter().find(|d| hooks.can_work(d.ai))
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
    use serde_json::json;

    fn doer(own: bool, ai: &'static str, model: Option<&str>, effort: Option<&str>) -> Doer {
        Doer { name: Some("x".into()), model: model.map(str::to_string), effort: effort.map(str::to_string), own, ..Doer::of_ai(ai) }
    }

    fn pick(d: &Doer, kind: &str, profile: Value) -> (String, String) {
        let (m, e) = task_pick(d, Some(kind), profile.as_object());
        (m.unwrap_or("-".into()), e.unwrap_or("-".into()))
    }

    fn is(v: (String, String), m: &str, e: &str) {
        assert_eq!((v.0.as_str(), v.1.as_str()), (m, e));
    }

    #[test]
    fn building_runs_on_the_teammate_s_own_and_lookups_stay_light() {
        let painter = doer(false, "claude", Some("fable"), Some("xhigh"));
        is(pick(&painter, "build", json!({})), "fable", "xhigh");
        is(pick(&painter, "explore", json!({})), "sonnet", "medium");
        is(pick(&painter, "round", json!({})), "sonnet", "low");
        is(pick(&painter, "review", json!({})), "fable", "high");
        is(pick(&doer(false, "claude", Some("sonnet"), None), "test", json!({})), "sonnet", "medium");
        is(pick(&doer(false, "codex", Some("gpt-6.1-sol"), Some("ultra")), "explore", json!({ "codexModel": "gpt-6-luna" })), "gpt-6-luna", "-");
    }

    #[test]
    fn an_ai_s_own_teammate_never_makes_a_task_dearer_by_default() {
        for (m, e) in [(None, None), (Some("fable"), Some("max")), (Some("opus[1m]"), Some("high")), (Some("claude-something-9"), None)] {
            is(pick(&doer(true, "claude", m, e), "build", json!({})), "opus", "medium");
        }
        is(pick(&doer(true, "claude", Some("sonnet"), Some("low")), "fix", json!({})), "sonnet", "low");
        is(pick(&doer(true, "codex", Some("gpt-6-luna"), None), "build", json!({ "codexModel": "gpt-6-luna" })), "gpt-6-luna", "-");
    }

    #[test]
    fn a_saved_row_wins_on_the_ai_it_was_saved_for() {
        let rows = json!({ "taskModels": { "review": { "model": "opus", "effort": "high" }, "build": { "model": "opus", "effort": "" }, "test": { "provider": "codex", "model": "", "effort": "high" } }, "codexModel": "gpt-6-luna" });
        is(pick(&doer(false, "claude", Some("fable"), Some("max")), "review", rows.clone()), "opus", "high");
        is(pick(&doer(false, "claude", Some("fable"), Some("max")), "build", rows.clone()), "opus", "max");
        is(pick(&doer(true, "codex", None, None), "review", rows.clone()), "gpt-6-luna", "-");
        is(pick(&doer(true, "codex", None, None), "test", rows), "gpt-6-luna", "high");
    }
}
