//! The model and effort of a ticket's runs, in two places:
//! - `check_named`: a model or effort a main ticket names for one task must be one its teammate's AI takes, else the
//!   task isn't made and the refusal says what can be used instead.
//! - `Tickets::run_choice`: what a ticket's next run uses and which of it is only the default, for `GET .../runs-on`
//!   and the answer to a new task. The same order as `RunLoop::run_setup`: the ticket, its teammate, the board, the AI.

use std::path::Path;

use serde_json::{Map, Value, json};

use super::norm::valid_model;
use super::writer::Tickets;
use crate::index::ticket::Tk;
use crate::provider::catalog::{plain_model_name, provider_setting_keys};
use crate::provider::choice::{AiInfo, ai_id, effort_names};
use crate::provider::claude::effort::ClaudeDefaults;
use crate::provider::{CLAUDE, provider_name};
use crate::runs::model_versions::family_version;
use crate::team::memory::personal_id;
use crate::team::who::Who;

fn info<'a>(ais: &'a [AiInfo], ai: &str) -> Option<&'a AiInfo> {
    ais.iter().find(|a| a.id == ai)
}

/// The levels `ai` offers with `model` (None: its default model).
pub(super) fn offered(ai: &str, model: Option<&str>, ais: &[AiInfo], claude: &ClaudeDefaults) -> Vec<String> {
    if ai == CLAUDE {
        return claude.offered(model);
    }
    info(ais, ai).map(|i| i.efforts(model)).unwrap_or_else(|| effort_names(ai).iter().map(|e| e.to_string()).collect())
}

/// "Opus 5.6", "GPT-6.1 Sol": a model as people say it; the name itself when the board doesn't know it.
pub fn model_name(ai: &str, model: &str, ais: &[AiInfo]) -> String {
    let label = |m: &str| info(ais, ai).and_then(|i| i.model(m)).map(|x| x.label.clone());
    if ai != CLAUDE {
        return plain_model_name(&label(model).unwrap_or_else(|| model.to_string()));
    }
    let lower = model.to_lowercase();
    let (base, long) = lower.strip_suffix("[1m]").map(|b| (b, " (1M)")).unwrap_or((&lower, ""));
    let name = label(model).or_else(|| label(base)).or_else(|| {
        let (family, version) = family_version(base)?;
        Some(format!("{}{} {version}", family[..1].to_uppercase(), &family[1..]))
    });
    name.map(|n| if n.contains("1M") { n } else { n + long }).unwrap_or_else(|| model.to_string())
}

/// Why `who` (its name; None: the AI alone), which runs on `ai`, can't take the model a call names, if it can't.
pub(super) fn check_model(who: &str, ai: &str, model: &str, ais: &[AiInfo]) -> Result<(), String> {
    let mine = info(ais, ai).map(|i| i.models.as_slice()).unwrap_or(&[]);
    let ok = if ai == CLAUDE { valid_model(model) } else { mine.iter().any(|m| m.id == model) };
    if ok {
        return Ok(());
    }
    let name = provider_name(ai);
    let other = if valid_model(model) { Some(CLAUDE) } else { ais.iter().find(|a| a.id != ai && a.model(model).is_some()).map(|a| a.id) };
    let list = mine.iter().map(|m| m.id.as_str()).collect::<Vec<_>>().join(", ");
    let instead = match other {
        Some(o) => format!("It is a {} model: name a teammate that runs on {0}, or leave model out.", provider_name(o)),
        None if list.is_empty() => format!("{name} hasn't listed its models yet, so the board can't check it: try again in a minute, or leave model out."),
        None => format!("Use one of {list}, or name a teammate that runs on that model's AI."),
    };
    Err(format!("The model \"{model}\" can't be used by {who}, which runs on {name}. {instead} No task was made."))
}

/// The same for an effort, with the model the task gets (None: the AI's default one) and the levels it `offers`.
pub(super) fn check_effort(who: &str, ai: &str, model: Option<&str>, effort: &str, offers: &[String], ais: &[AiInfo]) -> Result<(), String> {
    if offers.iter().any(|e| e == effort) {
        return Ok(());
    }
    let on = model.map(|m| model_name(ai, m, ais)).unwrap_or_else(|| "its default model".into());
    let instead = if offers.is_empty() { format!("{on} has no effort levels: leave effort out.") } else { format!("{on} offers {}.", offers.join(", ")) };
    Err(format!("The effort \"{effort}\" can't be used by {who}, which runs on {}. {instead} No task was made.", provider_name(ai)))
}

/// "@designer": a teammate by its handle now (a permanent id is only for routing).
pub(super) fn mention(who: &Who, key: &str) -> String {
    let handle = if personal_id(key) { who.known(key).and_then(|r| r.get("handle")).and_then(Value::as_str).unwrap_or("") } else { key };
    if handle.trim().is_empty() || personal_id(handle) { "the teammate".into() } else { format!("@{handle}") }
}

impl Tickets {
    /// The teammate whose model and effort a run of `t` on `ai` takes for what the ticket doesn't say: the one at its
    /// desk, or that AI's own when the desk's runs on another AI (the ticket was handed over) or is gone.
    pub fn desk_row(&self, slug: &str, t: &Tk, profile: Option<&Map<String, Value>>, ai: &str) -> Option<Map<String, Value>> {
        let team = self.team()?;
        let who = team.who(slug);
        // A ticket with a permanent teammate already holds its settings.
        if (!who.personal && who.rows.is_empty()) || (who.personal && t.s("teammate").is_some_and(personal_id)) {
            return None;
        }
        // An older row saved without an AI gets one, as its run does.
        let settled = |r: &Map<String, Value>| if r.get("provider").is_some_and(Value::is_string) { r.clone() } else { crate::team::ai_rows::runs_on(r, &team.ais()) };
        let seat = self.at_desk(slug, t, profile, &who).and_then(|s| s.row).map(settled);
        seat.filter(|r| r.get("provider").and_then(Value::as_str) == Some(ai)).or_else(|| (!who.personal).then(|| who.of_ai(ai).cloned()).flatten())
    }

    /// `{who, provider, model, modelName, modelDefault, effort, effortDefault, efforts}`: what the ticket's next run uses.
    /// `...Default`: the ticket names none, so it is the teammate's, the board's or the AI's. `model` or `effort` null:
    /// the board can't tell the default (`efforts` empty: the model takes no effort). Blocking (settings files, the
    /// AIs' model lists): for one ticket, never for a list.
    pub fn run_choice(&self, slug: &str, t: &Tk, profile: Option<&Map<String, Value>>) -> Value {
        let who = self.team().map(|x| x.who(slug)).unwrap_or_default();
        let ais = self.team().map(|x| x.ais()).unwrap_or_default();
        // A teammate that changed its AI before the ticket's first run brings its new settings, as its run gets them.
        let change = crate::index::desk::agent_change(t, &who);
        let t = &match change {
            Some(c) => {
                let mut j = t.json.clone();
                j.extend(c);
                Tk::from_json(j, t.corrupt)
            }
            None => t.clone(),
        };
        let ai = ai_id(&self.provider_of(slug, t, profile)).unwrap_or(CLAUDE);
        let row = self.desk_row(slug, t, profile, ai);
        let (mk, ek) = provider_setting_keys(ai);
        let text = |m: Option<&Map<String, Value>>, k: &str| m.and_then(|m| m.get(k)).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let level = |e: String| if ai == CLAUDE && e == "ultracode" { "xhigh".to_string() } else { e };
        let folder = text(profile, "path");
        let claude = ClaudeDefaults::read(&Default::default(), folder.as_deref().map(Path::new));
        let default_model = || if ai == CLAUDE { claude.usual_model() } else { info(&ais, ai)?.default_model().map(|m| m.id.clone()) };
        let own_model = text(Some(&t.json), "model");
        let model = own_model.clone().or_else(|| text(row.as_ref(), "model")).or_else(|| text(profile, mk)).or_else(default_model);
        let own_effort = text(Some(&t.json), "effort");
        let default_effort = || if ai == CLAUDE { claude.effort(model.as_deref()) } else { info(&ais, ai)?.model(model.as_deref()?)?.default_effort.clone() };
        let effort = own_effort.clone().or_else(|| text(row.as_ref(), "effort")).or_else(|| text(profile, ek)).map(level).or_else(default_effort);
        let name = self.at_desk(slug, t, profile, &who).map(|s| mention(&who, &s.name)).unwrap_or_else(|| provider_name(ai).to_string());
        json!({
            "who": name, "provider": ai,
            "model": model, "modelName": model.as_deref().map(|m| model_name(ai, m, &ais)), "modelDefault": own_model.is_none(),
            "effort": effort, "effortDefault": own_effort.is_none(), "efforts": offered(ai, model.as_deref(), &ais, &claude),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::choice::offline_ais;
    use crate::provider::{CODEX, ModelChoice};

    fn ais() -> Vec<AiInfo> {
        let mut l = offline_ais();
        l[1].models = vec![ModelChoice { id: "gpt-6.1-sol".into(), label: "gpt-6.1-sol".into(), efforts: vec!["low".into(), "high".into()], default: true, default_effort: None, older: false }];
        l
    }

    #[test]
    fn a_model_of_another_ai_is_refused_with_who_can_run_it() {
        let ais = ais();
        assert!(check_model("@claude", CLAUDE, "claude-opus-5-6", &ais).is_ok());
        assert!(check_model("@codex", CODEX, "gpt-6.1-sol", &ais).is_ok());
        assert_eq!(check_model("@claude", CLAUDE, "gpt-6.1-sol", &ais).unwrap_err(), "The model \"gpt-6.1-sol\" can't be used by @claude, which runs on Claude. It is a Codex model: name a teammate that runs on Codex, or leave model out. No task was made.");
        assert!(check_model("@codex", CODEX, "opus", &ais).unwrap_err().contains("It is a Claude model: name a teammate that runs on Claude"));
        // Nobody's: what the AI has. An AI that listed nothing yet can't be checked.
        assert!(check_model("@codex", CODEX, "gpt-0", &ais).unwrap_err().contains("Use one of gpt-6.1-sol"));
        assert!(check_model("@gemini", "gemini", "gemini-4", &ais).unwrap_err().contains("hasn't listed its models yet"));
    }

    #[test]
    fn an_effort_not_offered_is_refused_with_the_ones_that_are() {
        let ais = ais();
        let low = ["low".to_string(), "high".to_string()];
        assert!(check_effort("@codex", CODEX, None, "high", &low, &ais).is_ok());
        assert_eq!(check_effort("@codex", CODEX, Some("gpt-6.1-sol"), "max", &low, &ais).unwrap_err(), "The effort \"max\" can't be used by @codex, which runs on Codex. GPT-6.1 Sol offers low, high. No task was made.");
        assert!(check_effort("@claude", CLAUDE, Some("claude-haiku-4-5"), "low", &[], &ais).unwrap_err().contains("Haiku 4.5 has no effort levels"));
    }

    #[test]
    fn models_read_as_people_say_them() {
        let ais = ais();
        for (m, want) in [("claude-opus-5-6", "Opus 5.6"), ("claude-opus-5-6[1m]", "Opus 5.6 (1M)"), ("my-model", "my-model")] {
            assert_eq!(model_name(CLAUDE, m, &ais), want);
        }
        assert_eq!(model_name(CODEX, "gpt-6.2-sol", &ais), "GPT-6.2 Sol");
    }
}
