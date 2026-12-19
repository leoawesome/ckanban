//! Reusable squad cards. Saving a job never creates a teammate.

use std::sync::LazyLock;

use ckanban_core::datafile::{Layout, parse_json, to_text};
use regex::Regex;
use serde_json::Value;

use super::jsv::{self, Obj, clip};
use super::presets::{MAIN_PRESET, preset_name};
use super::templates::template_from_input;
use crate::prompts::js;

pub const SQUAD_WHY_MAX: usize = 400;
/// Most text of the summary file, or of the end of the chat, the "Save as squad…" call reads.
pub const GENERIC_SQUAD_SOURCE_MAX: usize = 16_000;
const FIELD_MAX: usize = 3_000;
/// Names a teammate made from a squad can't take.
const TAKEN: [&str; 5] = ["you", "all", "system", "current", "main"];
const MAIN_HANDLE: &str = "main";
const USER_HANDLE: &str = "you";

/// `GENERIC_SQUAD_SYSTEM`, `GENERIC_SQUAD_TIMEOUT_MS` (no model of its own: the side call uses the board's).
pub fn generic_squad_system() -> &'static str {
    &super::builtins().texts.generic_squad_system
}
pub fn generic_squad_timeout_ms() -> u64 {
    super::builtins().texts.generic_squad_timeout_ms
}

fn trimmed<'a>(e: &'a Obj, k: &str) -> &'a str {
    e.get(k).and_then(Value::as_str).map(js::trim).unwrap_or("")
}

/// `teammateNameFor`: the teammate name a person with no preset is saved as (its handle, else its role).
pub fn teammate_name_for(e: &Obj) -> String {
    let h = trimmed(e, "handle");
    let n = preset_name(if h.is_empty() { trimmed(e, "role") } else { h });
    if !n.is_empty() && TAKEN.contains(&n.as_str()) { format!("{n}-role") } else { n }
}

/// Keep the legacy card field, always empty.
pub fn with_new_teammates(squad: &Obj, why: &str) -> Obj {
    let mut out = Obj::new();
    out.insert("squad".into(), Value::Object(squad.clone()));
    out.insert("why".into(), Value::from(why));
    out.insert("newTeammates".into(), Value::Array(vec![]));
    out
}

/// `squadProposal`: the card from propose_squad's input (the squad's fields plus `why`).
pub fn squad_proposal(input: Option<&Value>, presets: Option<&[String]>) -> Result<Obj, String> {
    let mut fields = jsv::obj_like(input).ok_or("the squad must be an object")?;
    let w = fields.shift_remove("why");
    fields.shift_remove("profile");
    fields.shift_remove("scope");
    let squad = template_from_input(Some(&Value::Object(fields)), None, presets)?;
    let why = jsv::str_of(w.as_ref()).map(js::trim).unwrap_or("");
    if why.is_empty() {
        return Err("why is required: one line on why this squad (what it is good for)".into());
    }
    if js::len16(why) > SQUAD_WHY_MAX {
        return Err(format!("why is too long (max {SQUAD_WHY_MAX} characters)"));
    }
    Ok(with_new_teammates(&squad, why))
}

/// `parseSquadProposal`: None for input that can't be read.
pub fn parse_squad_proposal(input: Option<&Value>) -> Option<Obj> {
    squad_proposal(input, None).ok()
}

/// How saving a squad goes, worked out before anything is written.
#[derive(Clone, Debug)]
pub struct SavePlan {
    /// The reusable rows, with no side effects.
    pub squad: Obj,
    /// Kept empty for older clients.
    pub create: Vec<Obj>,
    /// Older clients used this for automatic name matches.
    pub reused: Vec<String>,
}

/// Compatibility shape for old callers. Resolution is read-only in room::Catalogue.
pub fn squad_save_plan(input: Option<&Value>, presets: &[String], _taken: Option<&[String]>) -> Result<SavePlan, String> {
    let squad = template_from_input(input, None, Some(presets))?;
    Ok(SavePlan { squad, create: vec![], reused: vec![] })
}

/// A participant's own prompt, without its preset's (the preset is kept by name).
fn own_prompt(prompt: &str, preset: &Obj) -> String {
    let p = js::trim(prompt);
    let base = js::trim(preset.get("prompt").and_then(Value::as_str).unwrap_or(""));
    if base.is_empty() {
        return p.to_string();
    }
    if p == base {
        String::new()
    } else if let Some(rest) = p.strip_prefix(base) {
        js::trim(rest).to_string()
    } else {
        p.to_string()
    }
}

/// `squadSetup`: the huddle's setup as a squad (the roster as it was): its helpers only, without @main, @you and
/// invited tickets. `presets`: the board's teammates.
pub fn squad_setup(h: &Value, presets: &[Obj], template: Option<&Obj>) -> Obj {
    let f = |v: &Value, k: &str| jsv::field(Some(v), k).cloned();
    let host = f(h, "host");
    let participants = f(h, "participants").and_then(|p| p.as_array().cloned()).unwrap_or_default();
    let roster: Vec<Value> = participants
        .iter()
        .filter(|p| {
            let handle = jsv::str_of(jsv::field(Some(p), "handle"));
            jsv::str_of(jsv::field(Some(p), "kind")) == Some("agent") && handle != Some(MAIN_HANDLE) && handle != Some(USER_HANDLE)
        })
        .map(|p| {
            let get = |k: &str| jsv::field(Some(p), k);
            if get("botId").is_some() {
                let mut row = Obj::new();
                for k in ["botId", "roleId", "role", "handle", "mode", "workspace", "canEdit", "lead"] {
                    if let Some(v) = get(k) { row.insert(k.into(),v.clone()); }
                }
                if get("roleId").is_none() && jsv::is_text(get("prompt")) {
                    row.insert("prompt".into(),p["prompt"].clone());
                }
                if host.as_ref() == get("handle") { row.insert("host".into(),true.into()); }
                return Value::Object(row);
            }
            let preset = if jsv::truthy(get("preset")) {
                let name = jsv::js_string(get("preset"));
                presets.iter().rev().find(|x| x.get("name").and_then(Value::as_str) == Some(name.as_str()))
            } else {
                None
            };
            let raw = jsv::str_of(get("prompt")).unwrap_or("");
            let prompt = match preset {
                Some(pr) => own_prompt(raw, pr),
                None => js::trim(raw).to_string(),
            };
            let mut e = Obj::new();
            if let Some(v) = get("handle") {
                e.insert("handle".into(), v.clone());
            }
            if let Some(pr) = preset {
                e.insert("preset".into(), pr["name"].clone());
            }
            if (preset.is_none() || get("role") != preset.and_then(|pr| pr.get("role")))
                && let Some(v) = get("role")
            {
                e.insert("role".into(), v.clone());
            }
            if !prompt.is_empty() {
                e.insert("prompt".into(), Value::from(prompt));
            }
            let focus = jsv::str_of(get("focus")).map(js::trim).unwrap_or("");
            if !focus.is_empty() {
                e.insert("focus".into(), Value::from(focus));
            }
            if let Some(v) = get("mode") {
                e.insert("mode".into(), v.clone());
            }
            // No model: a squad names teammates only, each runs on its own AI, model and effort.
            if jsv::truthy(get("lead")) {
                e.insert("lead".into(), Value::Bool(true));
            }
            // `h.host === p.handle`.
            if host.as_ref() == get("handle") {
                e.insert("host".into(), Value::Bool(true));
            }
            if jsv::truthy(get("canEdit")) {
                e.insert("canEdit".into(), Value::Bool(true));
            }
            Value::Object(e)
        })
        .collect();
    let t = |k: &str| template.and_then(|t| t.get(k));
    let or_str = |k: &str, d: &str| jsv::or(t(k), None).cloned().unwrap_or_else(|| Value::from(d));
    let mut out = Obj::new();
    out.insert("name".into(), or_str("name", "new-squad"));
    out.insert("label".into(), or_str("label", "New squad"));
    out.insert("description".into(), or_str("description", ""));
    out.insert("roster".into(), Value::Array(roster));
    out.insert("rounds".into(), jsv::or(t("rounds"), None).cloned().unwrap_or(Value::Null));
    out.insert("maxCostUsd".into(), jsv::or(jsv::or(jsv::field(Some(h), "maxCostUsd"), t("maxCostUsd")), None).cloned().unwrap_or(Value::Null));
    out.insert("report".into(), or_str("report", ""));
    out.insert("hostRules".into(), or_str("hostRules", ""));
    out
}

/// `chatTail`: the end of the chat for the call: the newest messages that fit in `max`, oldest first.
pub fn chat_tail(msgs: &[Value], max: usize) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut len = 0;
    for m in msgs.iter().rev() {
        let g = |k: &str| jsv::field(Some(m), k);
        let who = if jsv::str_of(g("kind")) == Some("system") { "(system)".to_string() } else { format!("@{}", jsv::js_string(g("from"))) };
        let line = format!("[#{}] {who}: {}", jsv::js_string(g("seq")), clip(jsv::str_of(g("text")).unwrap_or(""), 1500));
        let l = js::len16(&line);
        if len + l > max {
            break;
        }
        out.push(line);
        len += l + 1;
    }
    out.reverse();
    out.join("\n")
}

/// The input of the "Save as squad…" prompt (`genericSquadPrompt`).
pub struct GenericInput<'a> {
    pub setup: &'a Obj,
    pub brief: Option<&'a str>,
    pub learnings: &'a [String],
    /// ("summary" or "chat", text).
    pub source: Option<(&'a str, &'a str)>,
}

/// `genericSquadPrompt`: the call's prompt, the huddle's setup and what it learned.
pub fn generic_squad_prompt(i: &GenericInput) -> String {
    let people: Vec<Value> = i
        .setup
        .get("roster")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|e| {
            let mut x = e.as_object().cloned().unwrap_or_default();
            for k in ["prompt", "focus"] {
                if let Some(Value::String(s)) = x.get(k) {
                    let c = clip(s, FIELD_MAX);
                    x.insert(k.into(), Value::from(c));
                }
            }
            Value::Object(x)
        })
        .collect();
    let text_of = |k: &str| i.setup.get(k).and_then(Value::as_str).unwrap_or("");
    let mut setup = Obj::new();
    setup.insert("people".into(), Value::Array(people));
    if let Some(v) = i.setup.get("maxCostUsd") {
        setup.insert("maxCostUsd".into(), v.clone());
    }
    if let Some(v) = i.setup.get("rounds") {
        setup.insert("rounds".into(), v.clone());
    }
    setup.insert("report".into(), Value::from(clip(text_of("report"), FIELD_MAX)));
    setup.insert("hostRules".into(), Value::from(clip(text_of("hostRules"), FIELD_MAX)));
    let brief = i.brief.map(js::trim).filter(|b| !b.is_empty()).map(|b| clip(b, FIELD_MAX)).unwrap_or_else(|| "(none)".into());
    let learnings =
        if i.learnings.is_empty() { "(none)".to_string() } else { i.learnings.iter().map(|l| format!("- {}", clip(l, 500))).collect::<Vec<_>>().join("\n") };
    let (head, src) = match i.source {
        Some(("summary", t)) => ("# The huddle's summary", Some(t)),
        Some((_, t)) => ("# The end of the huddle's chat", Some(t)),
        None => ("# The end of the huddle's chat", None),
    };
    let src = src.map(js::trim).filter(|t| !t.is_empty()).map(|t| clip(t, GENERIC_SQUAD_SOURCE_MAX)).unwrap_or_else(|| "(none)".into());
    [
        "# The huddle's setup".to_string(),
        to_text(&Value::Object(setup), Layout::Indent(2)),
        String::new(),
        "# Pinned brief at the end".into(),
        brief,
        String::new(),
        "# Lessons the huddle's people proposed".into(),
        learnings,
        String::new(),
        head.into(),
        src,
        String::new(),
        "Write the generic squad now, as one JSON object.".into(),
    ]
    .join("\n")
}

static FENCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"```(?:json)?[{}]*((?s:.)*?)```", js::JS_SPACE_CLASS)).expect("fence pattern")
});

/// `parseGenericSquad`: the squad in the call's answer, checked like a saved one. JSON errors are worded by Rust's
/// parser (Bun's are its engine's); the rest is Bun's text.
pub fn parse_generic_squad(text: &str, presets: Option<&[String]>) -> Result<Obj, String> {
    let mut t = js::trim(text).to_string();
    if let Some(c) = FENCE.captures(&t) {
        t = js::trim(&c[1]).to_string();
    }
    let (Some(start), Some(end)) = (t.find('{'), t.rfind('}')) else { return Err("the answer had no JSON object".into()) };
    if end <= start {
        return Err("the answer had no JSON object".into());
    }
    let slice = &t[start..=end];
    let v = match serde_json::from_str::<Value>(slice) {
        Ok(_) => parse_json(slice).unwrap_or(Value::Null),
        Err(e) => return Err(format!("the answer wasn't valid JSON ({e})")),
    };
    template_from_input(Some(&v), None, presets)
}

/// The board's preset names without the coordinator (for messages).
pub fn roster_names(presets: &[String]) -> Vec<String> {
    presets.iter().filter(|n| *n != MAIN_PRESET).cloned().collect()
}
