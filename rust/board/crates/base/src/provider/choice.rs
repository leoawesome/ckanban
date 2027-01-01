//! A teammate's AI, model and effort, and which AI can run: the rules the teammate store, the gallery and the huddles
//! share. Plain functions over `AiInfo` (one AI's state and models); the run loop builds the list from its readiness
//! (`RunLoop::ai_infos`, from `ai_states` and the `/api/providers` probe), tests build it by hand.
//!
//! - Can run: installed, signed in and not at its usage limit (`AiInfo::can_run`).
//! - First AI that can run: in the order Claude, Codex, Gemini, Grok (`first_can_run`). The gallery's default AI and an
//!   empty `huddleProvider` setting both use it (`gallery_ai`, `huddle_ai`).
//! - Each AI keeps its own model ids and effort names (Codex has xhigh and more). Switching a teammate to another AI sets
//!   the model to that AI's default and keeps the closest effort it offers (`switch_ai`).
//! - A choice the AI would refuse is never saved (`check_choice`).

use serde_json::{Map, Value, json};

use super::catalog::{CODEX_EFFORTS, EFFORTS, ID_EFFORTS};
use super::{CLAUDE, CODEX, GEMINI, GROK, HUDDLE_AI, in_use, ModelChoice, PROVIDER_IDS, provider_help, provider_name};

/// Every effort name any AI uses, lowest first: the scale "closest effort" measures on.
const EFFORT_SCALE: [&str; 8] = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

/// One AI as the board sees it now.
#[derive(Debug, Clone, PartialEq)]
pub struct AiInfo {
    pub id: &'static str,
    /// Installed and signed in (as the last probe saw it; true before the first probe).
    pub ready: bool,
    /// Plain words when it isn't ready ("Codex isn't signed in.").
    pub why: Option<String>,
    pub at_limit: bool,
    /// When its usage limit resets (ISO), when known.
    pub reset_at: Option<String>,
    /// Its models as `/api/providers` lists them; empty when it hasn't listed any (not installed, not probed).
    pub models: Vec<ModelChoice>,
}

impl AiInfo {
    /// Can run: in use, installed, signed in and not at its usage limit.
    pub fn can_run(&self) -> bool {
        self.ready && !self.at_limit && !in_use::removed(self.id)
    }

    /// The AI's default model: the one it marks as its default (None: the AI picks, as with Claude when Claude Code
    /// names no default).
    pub fn default_model(&self) -> Option<&ModelChoice> {
        self.models.iter().find(|m| m.default)
    }

    pub fn model(&self, id: &str) -> Option<&ModelChoice> {
        self.models.iter().find(|m| m.id == id)
    }

    /// Whether the AI takes the model `id`: one it lists, or for Claude also a full `claude-…` id (old teammates and
    /// the board's model setting name those; Claude Code takes them).
    pub fn knows_model(&self, id: &str) -> bool {
        self.model(id).is_some() || (self.id == CLAUDE && id.to_lowercase().starts_with("claude-"))
    }

    /// The efforts offered with `model` (None: the AI's default model). A model the AI lists gives its own; otherwise
    /// the AI's effort names (`effort_names`).
    pub fn efforts(&self, model: Option<&str>) -> Vec<String> {
        let m = match model {
            Some(id) => self.model(id),
            None => self.default_model(),
        };
        match m {
            Some(m) => m.efforts.clone(),
            None => effort_names(self.id).iter().map(|e| e.to_string()).collect(),
        }
    }

    /// As the API gives it: `{ id, name, canRun, ready, why, atLimit, resetAt, models, efforts }`, `efforts` being the
    /// AI's effort names for a model it doesn't list.
    pub fn to_json(&self) -> Value {
        let models: Vec<Value> = self
            .models
            .iter()
            .map(|m| {
                let mut v = json!({ "id": m.id, "label": m.label, "efforts": m.efforts, "default": m.default, "defaultEffort": m.default_effort });
                if m.older {
                    v["older"] = json!(true);
                }
                v
            })
            .collect();
        json!({
            "id": self.id, "name": provider_name(self.id), "canRun": self.can_run(), "ready": self.ready, "why": self.why,
            "atLimit": self.at_limit, "resetAt": self.reset_at, "models": models, "efforts": effort_names(self.id),
        })
    }
}

impl AiInfo {
    /// Reads one `ais` entry of `GET /teammate-gallery` (`to_json`'s shape) back; None for an AI it doesn't know.
    pub fn from_json(v: &Value) -> Option<AiInfo> {
        let id = ai_id(v.get("id")?.as_str()?)?;
        Some(AiInfo {
            id,
            ready: v.get("ready").and_then(Value::as_bool).unwrap_or(false),
            why: v.get("why").and_then(Value::as_str).map(str::to_string),
            at_limit: v.get("atLimit").and_then(Value::as_bool).unwrap_or(false),
            reset_at: v.get("resetAt").and_then(Value::as_str).map(str::to_string),
            models: models_of(Some(v)),
        })
    }
}

/// Reads `/api/providers` model entries (`{ id, label, efforts, default, defaultEffort }`).
pub fn models_of(entry: Option<&Value>) -> Vec<ModelChoice> {
    let list = entry.and_then(|e| e.get("models")).and_then(Value::as_array).cloned().unwrap_or_default();
    list.iter()
        .filter_map(|m| {
            let id = m.get("id").and_then(Value::as_str)?.to_string();
            Some(ModelChoice {
                label: m.get("label").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| id.clone()),
                efforts: m.get("efforts").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default(),
                default: m.get("default") == Some(&Value::Bool(true)),
                default_effort: m.get("defaultEffort").and_then(Value::as_str).map(str::to_string),
                older: m.get("older") == Some(&Value::Bool(true)),
                id,
            })
        })
        .collect()
}

/// Every effort name an AI uses: Claude's five, Codex's eight, Gemini's and Grok's four.
pub fn effort_names(ai: &str) -> &'static [&'static str] {
    match ai {
        CODEX => &CODEX_EFFORTS,
        GEMINI | GROK => &ID_EFFORTS,
        _ => &EFFORTS,
    }
}

/// The known AI id `id` names, as a `'static` str.
pub fn ai_id(id: &str) -> Option<&'static str> {
    PROVIDER_IDS.iter().copied().find(|p| *p == id)
}

/// The first AI that can run, in the order Claude, Codex, Gemini, Grok; None when none can.
pub fn first_can_run(ais: &[AiInfo]) -> Option<&'static str> {
    PROVIDER_IDS.iter().copied().find(|id| ais.iter().any(|a| a.id == *id && a.can_run()))
}

fn info<'a>(ais: &'a [AiInfo], id: &str) -> Option<&'a AiInfo> {
    ais.iter().find(|a| a.id == id)
}

/// Whether `id` can run now (an AI missing from the list can't).
pub fn can_run(ais: &[AiInfo], id: &str) -> bool {
    info(ais, id).is_some_and(AiInfo::can_run)
}

/// The gallery's default AI on a board: Claude when Claude can run, else the first AI that can, else Claude.
pub fn gallery_ai(ais: &[AiInfo]) -> &'static str {
    first_can_run(ais).unwrap_or_else(in_use::base)
}

/// Why the gallery picked `ai`, in one plain line: "because Claude is signed in", "because this board only has Codex",
/// "because Claude is at its usage limit"...
pub fn gallery_reason(ais: &[AiInfo], ai: &str) -> String {
    let runnable: Vec<&str> = PROVIDER_IDS.iter().copied().filter(|id| can_run(ais, id)).collect();
    if runnable.is_empty() {
        return "because no AI can run right now; set one up in Settings".into();
    }
    if ai == CLAUDE {
        return "because Claude is signed in".into();
    }
    if runnable.len() == 1 {
        return format!("because this board only has {}", provider_name(ai));
    }
    let claude = info(ais, CLAUDE);
    let why = match claude {
        Some(c) if c.at_limit && c.ready => "Claude is at its usage limit".to_string(),
        Some(c) => c.why.as_deref().map(|w| w.trim_end_matches('.').to_string()).unwrap_or_else(|| "Claude can't run here".into()),
        None => "Claude can't run here".into(),
    };
    format!("because {why}")
}

/// The AI a board's huddle helpers use: its `huddleProvider` setting when it names an AI, else the first AI that can
/// run (Claude when none can). The setting is kept even when that AI can't run now: the huddle says so then.
pub fn huddle_ai(profile: Option<&Map<String, Value>>, ais: &[AiInfo]) -> &'static str {
    let set = profile.and_then(|p| p.get(HUDDLE_AI)).and_then(Value::as_str).and_then(ai_id).filter(|ai| !in_use::removed(ai));
    set.unwrap_or_else(|| gallery_ai(ais))
}

/// Who stands in for `ai` in a huddle when it can't run: the board's huddle AI when that is another AI, else the
/// first other AI that can run; None when no other AI can.
pub fn stand_in(profile: Option<&Map<String, Value>>, ais: &[AiInfo], ai: &str) -> Option<&'static str> {
    let set = profile.and_then(|p| p.get(HUDDLE_AI)).and_then(Value::as_str).and_then(ai_id).filter(|s| *s != ai && can_run(ais, s));
    set.or_else(|| PROVIDER_IDS.iter().copied().find(|id| *id != ai && can_run(ais, id)))
}

/// The gallery's line on what happens when `ai` can't run: "When Claude can't run, uses Codex in huddles."
pub fn stand_in_text(ai: &str, stand_in: Option<&str>) -> String {
    match stand_in {
        Some(s) => format!("When {} can't run, uses {} in huddles.", provider_name(ai), provider_name(s)),
        None => format!("When {} can't run, no other AI here can stand in.", provider_name(ai)),
    }
}

/// Words in a model's id that say it is the AI's light one.
const LIGHT_WORDS: [&str; 5] = ["flash", "lite", "mini", "nano", "haiku"];

fn is_light(id: &str) -> bool {
    id.to_lowercase().split(|c: char| !c.is_alphanumeric()).any(|w| LIGHT_WORDS.contains(&w))
}

/// What a short background call runs with on an AI other than Claude: never more than the board's own `model` and
/// `effort` for it. The AI's light model when it lists one (else the board's), at "low" or the lowest effort it has.
pub fn light(info: Option<&AiInfo>, model: Option<&str>, effort: Option<&str>) -> (Option<String>, Option<String>) {
    let Some(info) = info else { return (model.map(str::to_string), effort.map(str::to_string)) };
    let now = model.or_else(|| info.default_model().map(|m| m.id.as_str()));
    let lighter = info.models.iter().find(|m| is_light(&m.id)).map(|m| m.id.as_str()).filter(|_| !now.is_some_and(is_light));
    let model = lighter.or(model);
    let offered = info.efforts(model);
    let cap = effort.and_then(rank).unwrap_or(usize::MAX).min(rank("low").unwrap_or(0));
    let at = |e: &String| rank(e).unwrap_or(usize::MAX);
    // The highest one that is not over "low" or what the board has; none that low: the lowest there is.
    let effort = offered.iter().filter(|e| at(e) <= cap).max_by_key(|e| at(e)).or_else(|| offered.iter().min_by_key(|e| at(e)));
    (model.map(str::to_string), effort.cloned())
}

fn rank(effort: &str) -> Option<usize> {
    EFFORT_SCALE.iter().position(|e| *e == effort)
}

/// The effort in `offered` closest to `effort` (on the scale none … ultra; a tie goes to the lower one). None for no
/// effort, an unknown name, or nothing offered.
pub fn closest_effort(effort: Option<&str>, offered: &[String]) -> Option<String> {
    let r = rank(effort?)? as i64;
    offered
        .iter()
        .filter_map(|o| rank(o).map(|x| (o, (x as i64 - r).abs(), x)))
        .min_by_key(|(_, d, x)| (*d, *x))
        .map(|(o, _, _)| o.clone())
}

/// A teammate switched to `to`: the model becomes that AI's default (None when it names none) and the effort the
/// closest one it offers with that model (None for none).
pub fn switch_ai(to: Option<&AiInfo>, effort: Option<&str>) -> (Option<String>, Option<String>) {
    let Some(to) = to else { return (None, None) };
    let model = to.default_model().map(|m| m.id.clone());
    let offered = to.efforts(model.as_deref());
    (model, closest_effort(effort, &offered))
}

/// The gallery's model and effort for `ai`: its default model and that model's default effort (None: the AI's own).
pub fn default_choice(ai: Option<&AiInfo>) -> (Option<String>, Option<String>) {
    let m = ai.and_then(AiInfo::default_model);
    (m.map(|m| m.id.clone()), m.and_then(|m| m.default_effort.clone()))
}

/// Why `ai` would refuse this model and effort, if it would. `info`: that AI's state (None: the board knows nothing of
/// it). A model must be one the AI lists; an effort one it offers with that model (or with its default model).
pub fn check_choice(info: Option<&AiInfo>, ai: &str, model: Option<&str>, effort: Option<&str>) -> Result<(), String> {
    if ai_id(ai).is_none() {
        return Err(format!("\"{ai}\" is not an AI. Use {}.", provider_help()));
    }
    if let Some(why) = in_use::refusal(ai) {
        return Err(why);
    }
    let name = provider_name(ai);
    let models = info.map(|i| i.models.as_slice()).unwrap_or(&[]);
    if let Some(m) = model {
        if models.is_empty() {
            return Err(format!("{name} hasn't listed its models on this Mac yet (is it installed and signed in?). Leave the model empty to use its default."));
        }
        if !info.is_some_and(|i| i.knows_model(m)) {
            let list = models.iter().map(|x| x.id.as_str()).collect::<Vec<_>>().join(", ");
            return Err(format!("{name} has no model \"{m}\". Pick one of: {list}; or leave it empty for its default."));
        }
    }
    if let Some(e) = effort {
        let offered: Vec<String> = match info {
            Some(i) => i.efforts(model),
            None => effort_names(ai).iter().map(|x| x.to_string()).collect(),
        };
        if !offered.iter().any(|x| x == e) {
            let what = model.map(|m| format!("{name}'s {m}")).unwrap_or_else(|| name.to_string());
            if offered.is_empty() {
                return Err(format!("{what} has no effort levels. Leave the effort empty."));
            }
            return Err(format!("{what} offers the efforts {}; \"{e}\" isn't one of them.", offered.join(", ")));
        }
    }
    Ok(())
}

/// Every AI with no known models, Claude ready and the rest not installed: what a store with no run loop (tests,
/// tools) assumes.
pub fn offline_ais() -> Vec<AiInfo> {
    PROVIDER_IDS
        .iter()
        .map(|id| {
            let claude = *id == CLAUDE;
            AiInfo {
                id,
                ready: claude,
                why: (!claude).then(|| format!("{} isn't installed on this Mac.", provider_name(id))),
                at_limit: false,
                reset_at: None,
                models: if claude { super::catalog::claude_model_choices(None) } else { Vec::new() },
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(id: &str, efforts: &[&str], default: bool, de: Option<&str>) -> ModelChoice {
        ModelChoice { id: id.into(), label: id.into(), efforts: efforts.iter().map(|e| e.to_string()).collect(), default, default_effort: de.map(String::from), older: false }
    }

    fn ai(id: &'static str, ready: bool, at_limit: bool, models: Vec<ModelChoice>) -> AiInfo {
        AiInfo { id, ready, why: (!ready).then(|| format!("{} isn't signed in.", provider_name(id))), at_limit, reset_at: None, models }
    }

    fn codex() -> AiInfo {
        ai(CODEX, true, false, vec![m("gpt-6.1-sol", &["low", "medium", "high", "xhigh"], true, Some("medium")), m("gpt-6.1-mini", &["low", "medium"], false, None)])
    }

    fn gemini() -> AiInfo {
        ai(GEMINI, true, false, vec![m("gemini-4-hydrogen", &["low", "medium", "high"], true, Some("high"))])
    }

    fn claude(ready: bool, at_limit: bool) -> AiInfo {
        ai(CLAUDE, ready, at_limit, super::super::catalog::claude_model_choices(None))
    }

    #[test]
    fn a_background_call_gets_the_light_model_and_never_more_than_the_board_has() {
        let o = |m: Option<&str>, e: Option<&str>| (m.map(String::from), e.map(String::from));
        // Codex lists a lighter one; an effort over "low" comes down to it.
        assert_eq!(light(Some(&codex()), None, Some("high")), o(Some("gpt-6.1-mini"), Some("low")));
        assert_eq!(light(Some(&codex()), Some("gpt-6.1-sol"), None), o(Some("gpt-6.1-mini"), Some("low")));
        // Gemini lists none: the board's model (None: the AI's default), at "low".
        assert_eq!(light(Some(&gemini()), None, None), o(None, Some("low")));
        // The board's own light pick stays, also when another light one comes first in the list.
        let two = ai(GEMINI, true, false, vec![m("gemini-4-flash", &["low", "high"], false, None), m("gemini-4-flash-lite", &["minimal", "low"], true, None)]);
        assert_eq!(light(Some(&two), Some("gemini-4-flash-lite"), Some("minimal")), o(Some("gemini-4-flash-lite"), Some("minimal")));
        assert_eq!(light(Some(&two), None, None), o(None, Some("low")), "its default is light already");
        // No effort as low as "low": the lowest there is. Unknown AI: the board's own words.
        let high = ai(GEMINI, true, false, vec![m("g", &["high", "medium"], true, None)]);
        assert_eq!(light(Some(&high), None, Some("high")), o(None, Some("medium")));
        assert_eq!(light(None, Some("x"), Some("high")), o(Some("x"), Some("high")));
        // A word of its own, not a piece of one.
        assert!(is_light("gpt-5-mini") && !is_light("gemini-4-hydrogen") && !is_light("minimax-2"));
    }

    #[test]
    fn can_run_needs_ready_and_no_limit() {
        assert!(claude(true, false).can_run());
        assert!(!claude(true, true).can_run());
        assert!(!claude(false, false).can_run());
    }

    #[test]
    fn first_ai_that_can_run_goes_claude_codex_gemini_grok() {
        assert_eq!(first_can_run(&[codex(), claude(true, false)]), Some(CLAUDE));
        assert_eq!(first_can_run(&[gemini(), codex(), claude(false, false)]), Some(CODEX));
        assert_eq!(first_can_run(&[gemini(), claude(true, true)]), Some(GEMINI));
        assert_eq!(first_can_run(&[claude(false, false)]), None);
        assert_eq!(gallery_ai(&[claude(false, false)]), CLAUDE);
    }

    #[test]
    fn gallery_reason_is_one_plain_line() {
        assert_eq!(gallery_reason(&[claude(true, false), codex()], CLAUDE), "because Claude is signed in");
        assert_eq!(gallery_reason(&[claude(false, false), codex()], CODEX), "because this board only has Codex");
        assert_eq!(gallery_reason(&[claude(true, true), codex(), gemini()], CODEX), "because Claude is at its usage limit");
        assert_eq!(gallery_reason(&[claude(false, false), codex(), gemini()], CODEX), "because Claude isn't signed in");
    }

    #[test]
    fn an_empty_huddle_setting_means_the_first_ai_that_can_run() {
        let ais = [claude(false, false), codex()];
        assert_eq!(huddle_ai(None, &ais), CODEX);
        let p: Map<String, Value> = serde_json::from_value(json!({ "huddleProvider": "" })).unwrap();
        assert_eq!(huddle_ai(Some(&p), &ais), CODEX);
        let p: Map<String, Value> = serde_json::from_value(json!({ "huddleProvider": "gemini" })).unwrap();
        assert_eq!(huddle_ai(Some(&p), &ais), GEMINI);
        assert_eq!(huddle_ai(None, &[claude(true, false), codex()]), CLAUDE);
    }

    #[test]
    fn stand_in_is_the_board_pick_or_the_next_ai_that_can_run() {
        let ais = [claude(true, false), codex(), gemini()];
        assert_eq!(stand_in(None, &ais, CLAUDE), Some(CODEX));
        let p: Map<String, Value> = serde_json::from_value(json!({ "huddleProvider": "gemini" })).unwrap();
        assert_eq!(stand_in(Some(&p), &ais, CLAUDE), Some(GEMINI));
        assert_eq!(stand_in(None, &[claude(true, false)], CLAUDE), None);
        assert_eq!(stand_in_text(CODEX, Some(CLAUDE)), "When Codex can't run, uses Claude in huddles.");
    }

    #[test]
    fn closest_effort_keeps_each_ais_names() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(closest_effort(Some("max"), &s(&["low", "medium", "high", "xhigh"])), Some("xhigh".into()));
        assert_eq!(closest_effort(Some("ultra"), &s(&EFFORTS)), Some("max".into()));
        assert_eq!(closest_effort(Some("none"), &s(&EFFORTS)), Some("low".into()));
        assert_eq!(closest_effort(Some("xhigh"), &s(&CODEX_EFFORTS)), Some("xhigh".into()));
        // A tie goes to the lower level.
        assert_eq!(closest_effort(Some("medium"), &s(&["low", "high"])), Some("low".into()));
        assert_eq!(closest_effort(None, &s(&EFFORTS)), None);
        assert_eq!(closest_effort(Some("high"), &[]), None);
    }

    #[test]
    fn switching_ai_takes_its_default_model_and_the_closest_effort() {
        assert_eq!(switch_ai(Some(&codex()), Some("max")), (Some("gpt-6.1-sol".into()), Some("xhigh".into())));
        assert_eq!(switch_ai(Some(&gemini()), Some("xhigh")), (Some("gemini-4-hydrogen".into()), Some("high".into())));
        // Claude marks no default here: the model is left to Claude, the effort from its five.
        assert_eq!(switch_ai(Some(&claude(true, false)), Some("xhigh")), (None, Some("xhigh".into())));
        assert_eq!(switch_ai(Some(&codex()), None), (Some("gpt-6.1-sol".into()), None));
        assert_eq!(switch_ai(None, Some("high")), (None, None));
    }

    #[test]
    fn a_choice_the_ai_would_refuse_is_an_error() {
        let c = codex();
        assert!(check_choice(Some(&c), CODEX, Some("gpt-6.1-sol"), Some("xhigh")).is_ok());
        assert!(check_choice(Some(&c), CODEX, None, Some("high")).is_ok());
        assert!(check_choice(Some(&c), CODEX, None, None).is_ok());
        assert!(check_choice(Some(&c), CODEX, Some("opus"), None).unwrap_err().contains("Codex has no model \"opus\""));
        assert!(check_choice(Some(&c), CODEX, Some("gpt-6.1-mini"), Some("high")).unwrap_err().contains("offers the efforts low, medium"));
        let cl = claude(true, false);
        assert!(check_choice(Some(&cl), CLAUDE, Some("sonnet"), Some("max")).is_ok());
        assert!(check_choice(Some(&cl), CLAUDE, Some("gpt-6.1-sol"), None).is_err());
        assert!(check_choice(Some(&cl), CLAUDE, None, Some("ultra")).is_err());
        // A full Claude id (old teammates, the board's model setting) is a Claude model too.
        assert!(check_choice(Some(&cl), CLAUDE, Some("claude-opus-4-1"), Some("high")).is_ok());
        assert!(check_choice(Some(&c), CODEX, Some("claude-opus-4-1"), None).is_err());
        assert!(check_choice(None, "openai", None, None).unwrap_err().contains("is not an AI"));
        // An AI that listed no models takes only its default model.
        let g = ai(GROK, false, false, Vec::new());
        assert!(check_choice(Some(&g), GROK, Some("grok-4.7"), None).unwrap_err().contains("hasn't listed its models"));
        assert!(check_choice(Some(&g), GROK, None, Some("low")).is_ok());
    }
}
