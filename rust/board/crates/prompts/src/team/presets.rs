//! Huddle role presets, "teammates" in the UI (`src/huddle/huddle-presets.ts`): the built-ins (`builtins.json`,
//! written by Bun's fixture test), the user's global ones in `<home>/huddle-presets.json` and a board's own in
//! `profiles/<slug>/huddle-presets.json`, merged built-in, then global, then board. Plain helpers; files are in
//! `store.rs`.

use serde_json::Value;

use super::jsv::{self, Obj};
use super::layers;
use crate::prompts::js;
use crate::provider::PROVIDER_IDS;
use crate::provider::choice::{AiInfo, ai_id};
use ckanban_core::claude_accounts::Accounts;

/// Who added a teammate by itself (`addedBy`): an automatic review, or a squad that named a teammate the board lacked.
/// Missing or null: the user did.
pub const ADDED_BY: [&str; 2] = ["review", "squad"];

/// The coordinator's preset: the host ticket's own session.
pub const MAIN_PRESET: &str = "main";

/// Why a teammate can't take `name`: it is an AI's own name, which `@codex` (etc.) in a ticket chat already means
/// (the chat guest asks that AI itself). None: the name is free of that rule.
pub fn ai_name_taken(name: &str) -> Option<String> {
    let ai = crate::provider::choice::ai_id(name)?;
    let shown = crate::provider::provider_name(ai);
    Some(format!("\"{name}\" is {shown}'s own name: @{name} in a ticket chat asks {shown} itself. Pick another name for this teammate, such as \"{name}-helper\"."))
}
/// Preset names that would clash with special handles.
const RESERVED_NAMES: [&str; 4] = ["you", "all", "system", "current"];
const MAX_NAME: usize = 24;
pub const MAX_PROMPT: usize = 8000;

/// `BUILTIN_PRESETS`.
pub fn builtins() -> &'static [Obj] {
    &super::builtins().presets
}

pub fn is_builtin(name: &str) -> bool {
    layers::find(builtins(), name).is_some()
}

/// `presetName`: "QA Lead" -> "qa-lead" (lowercase letters, digits and dashes, at most 24).
pub fn preset_name(s: &str) -> String {
    let lower = s.to_lowercase();
    let mut out = String::new();
    let mut gap = false;
    for c in lower.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap {
                out.push('-');
                gap = false;
            }
            out.push(c);
        } else {
            gap = true;
        }
    }
    if gap {
        out.push('-');
    }
    let trimmed = out.trim_matches('-');
    trimmed.chars().take(MAX_NAME).collect()
}

/// "fixer-lead" -> "Fixer lead": the first word capitalised, dashes as spaces.
pub fn label_of(name: &str) -> String {
    name.split('-')
        .enumerate()
        .map(|(i, w)| {
            if i > 0 {
                return w.to_string();
            }
            let mut c = w.chars();
            match c.next() {
                Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// `text(k)` of the input checkers: missing or null is None, a string is trimmed, anything else is an error.
pub(crate) fn text_field(m: &Obj, k: &str, max: Option<usize>) -> Result<Option<String>, String> {
    match m.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            if let Some(max) = max
                && js::len16(s) > max
            {
                return Err(format!("{k} is too long (max {max} characters)"));
            }
            Ok(Some(js::trim(s).to_string()))
        }
        Some(_) => Err(format!("{k} must be text")),
    }
}

/// `flag(k)`: missing is None, a boolean is itself, anything else (null too) is an error.
fn flag(m: &Obj, k: &str) -> Result<Option<bool>, String> {
    match m.get(k) {
        None => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(format!("{k} must be true or false")),
    }
}

fn some_text(s: Option<String>) -> Option<String> {
    s.filter(|s| !s.is_empty())
}

fn base_str<'a>(base: Option<&'a Obj>, k: &str) -> Option<&'a str> {
    base.and_then(|b| b.get(k)).and_then(Value::as_str)
}

/// `presetFromInput`: a preset to save, filled in from `input` over `base` (the preset it overrides or edits); the
/// error is the readable message Bun throws. Checks run in Bun's order, so the first problem named is the same.
pub fn preset_from_input(input: Option<&Value>, base: Option<&Obj>) -> Result<Obj, String> {
    let m = jsv::obj_like(input).filter(|_| jsv::truthy(input)).ok_or("preset must be an object")?;
    let name = preset_name(jsv::str_of(m.get("name")).unwrap_or(""));
    if name.is_empty() {
        return Err("name is required (letters, digits and dashes)".into());
    }
    if RESERVED_NAMES.contains(&name.as_str()) {
        return Err(format!("\"{name}\" is reserved; pick another name"));
    }
    let prompt = some_text(text_field(&m, "prompt", None)?).or_else(|| base_str(base, "prompt").filter(|s| !s.is_empty()).map(String::from));
    let Some(prompt) = prompt else { return Err("prompt is required: what this role does in the huddle".into()) };
    if js::len16(&prompt) > MAX_PROMPT {
        return Err(format!("prompt is too long (max {MAX_PROMPT} characters)"));
    }
    let base_lead = jsv::truthy(base.and_then(|b| b.get("lead")));
    let lead = match flag(&m, "lead")? {
        Some(b) => b,
        None => match base.and_then(|b| b.get("lead")) {
            Some(Value::Null) | None => false,
            Some(v) => jsv::truthy(Some(v)),
        },
    };
    // A lead watches every message unless a mode is given: a new lead, or one just made a lead, starts in monitor mode.
    let mode = if jsv::nullish(m.get("mode")) {
        if lead && !base_lead {
            Value::from("monitor")
        } else {
            jsv::or(base.and_then(|b| b.get("mode")), None).cloned().unwrap_or_else(|| Value::from("tagged"))
        }
    } else {
        m["mode"].clone()
    };
    if mode != "tagged" && mode != "monitor" {
        return Err("mode must be tagged or monitor".into());
    }
    let asked = jsv::or(jsv::or(m.get("workspace"), base.and_then(|b| b.get("workspace"))), None).cloned().unwrap_or_else(|| Value::from("shared"));
    if asked != "shared" && asked != "own" {
        return Err("workspace must be shared or own".into());
    }
    let can_edit = match flag(&m, "canEdit")? {
        Some(b) => b,
        None => {
            let from_base = if m.contains_key("workspace") { None } else { base.and_then(|b| b.get("canEdit")).filter(|v| !v.is_null()) };
            match from_base {
                Some(v) => jsv::truthy(Some(v)),
                None => asked == "own",
            }
        }
    };
    // One that changes files always works in its own copy of the folder.
    let workspace = if can_edit && name != MAIN_PRESET { Value::from("own") } else { asked };
    // Omitted: keep the base's; null or "": none (the AI's default, or the board's AI).
    let kept = |k: &str| -> Result<Value, String> {
        if m.contains_key(k) {
            Ok(some_text(text_field(&m, k, None)?).map(Value::from).unwrap_or(Value::Null))
        } else {
            Ok(jsv::or(base.and_then(|b| b.get(k)), None).cloned().unwrap_or(Value::Null))
        }
    };
    let provider = kept("provider")?;
    if let Some(p) = provider.as_str()
        && ai_id(p).is_none()
    {
        return Err(format!("provider must be one of {}", PROVIDER_IDS.join(", ")));
    }
    let model = kept("model")?;
    let effort = kept("effort")?;
    let gallery = kept("gallery")?.as_str().map(preset_name).filter(|g| !g.is_empty()).map(Value::from).unwrap_or(Value::Null);
    let provider_picked = match flag(&m, "providerPicked")? {
        Some(b) => b,
        None => jsv::is_true(base.and_then(|b| b.get("providerPicked"))),
    };
    let added_by = kept("addedBy")?;
    if let Some(a) = added_by.as_str()
        && !ADDED_BY.contains(&a)
    {
        return Err(format!("addedBy must be one of {}, or null", ADDED_BY.join(", ")));
    }
    let added_at = if added_by.is_null() { Value::Null } else { kept("addedAt")? };
    // A twin (the same teammate on another AI, added from a huddle seat): the name of the teammate it copies.
    let twin_of = kept("twinOf")?.as_str().map(preset_name).filter(|t| !t.is_empty());
    // The Claude account its runs use (an id from `claude-accounts.json`); none: any with usage left. Checked against
    // the accounts on save (`ai::settle_account`).
    let account = kept("account")?.as_str().map(str::to_string).filter(|a| !a.is_empty());
    let mut out = Obj::new();
    out.insert("name".into(), Value::from(name));
    out.insert("prompt".into(), Value::from(prompt));
    out.insert("provider".into(), provider);
    out.insert("model".into(), model);
    out.insert("effort".into(), effort);
    out.insert("providerPicked".into(), Value::Bool(provider_picked));
    out.insert("gallery".into(), gallery);
    out.insert("mode".into(), mode);
    out.insert("workspace".into(), workspace);
    out.insert("lead".into(), Value::Bool(lead));
    out.insert("canEdit".into(), Value::Bool(can_edit));
    out.insert("addedBy".into(), added_by);
    out.insert("addedAt".into(), added_at);
    // Only twins carry it, so other teammates' files stay as they were.
    if let Some(t) = twin_of {
        out.insert("twinOf".into(), Value::from(t));
    }
    // Only a teammate with an account picked carries it, so other teammates' files stay as they were.
    if let Some(a) = account {
        out.insert("account".into(), Value::from(a));
    }
    Ok(out)
}

/// The name an input saves under (`presetName(typeof input?.name === "string" ? input.name : "")`).
pub fn input_name(input: Option<&Value>) -> String {
    preset_name(jsv::str_of(jsv::field(input, "name")).unwrap_or(""))
}

/// `savePreset`: one level's presets after saving `input` (replaces its preset of that name, or adds a new one).
/// `lower`: the presets under this level, which an edit starts from. `ais`: the AIs as the board sees them now: the
/// teammate's AI, model and effort are settled and checked against them (`ai::settle`), so a choice its AI would
/// refuse is never saved.
/// `accounts`: the Claude accounts, for the teammate's `account` (`ai::settle_account`).
pub fn save_preset(list: &[Obj], input: Option<&Value>, lower: &[Obj], ais: &[AiInfo], accounts: &Accounts) -> Result<(Vec<Obj>, Obj), String> {
    let name = input_name(input);
    if let Some(e) = ai_name_taken(&name) {
        return Err(e);
    }
    let base = layers::find(list, &name).or_else(|| layers::find(lower, &name));
    let mut preset = preset_from_input(input, base)?;
    let given = jsv::obj_like(input).unwrap_or_default();
    super::ai::settle(&mut preset, base, &given, ais)?;
    super::ai::settle_account(&mut preset, &given, accounts)?;
    mark_gallery_prompt(&mut preset);
    Ok((layers::with_item(list, preset.clone()), preset))
}

/// The prompt of the gallery entry a teammate was made from (`gallery`), as this version of the board has it.
fn gallery_prompt(p: &Obj) -> Option<&'static str> {
    let g = p.get("gallery").and_then(Value::as_str)?;
    super::gallery::entry(g)?.get("prompt").and_then(Value::as_str)
}

/// A teammate saved with its gallery entry's prompt word for word keeps following that prompt (`galleryPrompt`:
/// its fingerprint); one with words of the user's own doesn't.
fn mark_gallery_prompt(p: &mut Obj) {
    let prompt = p.get("prompt").and_then(Value::as_str).unwrap_or("");
    if gallery_prompt(p) == Some(prompt) {
        let h = prompt_hash(prompt);
        p.insert("galleryPrompt".into(), Value::from(h));
    } else {
        p.remove("galleryPrompt");
    }
}

/// On read: a teammate still on its gallery prompt (`galleryPrompt` matches its prompt) gets the gallery's prompt as
/// this version has it, so a fix to a built-in prompt reaches teammates added from it before.
fn follow_gallery_prompt(p: &mut Obj, stored: &str) {
    let prompt = p.get("prompt").and_then(Value::as_str).unwrap_or("");
    if stored != prompt_hash(prompt) {
        return;
    }
    let live = gallery_prompt(p).unwrap_or(prompt).to_string();
    p.insert("galleryPrompt".into(), Value::from(prompt_hash(&live)));
    p.insert("prompt".into(), Value::from(live));
}

/// `deletePreset`: one level's presets after deleting `name`; `reset`: a lower level has it, so it falls back to that.
pub fn delete_preset(list: &[Obj], name: &str, lower: &[Obj]) -> Result<(Vec<Obj>, bool), String> {
    let n = preset_name(name);
    if layers::find(list, &n).is_none() {
        if is_builtin(&n) {
            return Err(format!("\"{n}\" is a built-in teammate; it can only be changed (save_huddle_preset), not deleted"));
        }
        return Err(format!("no teammate \"{name}\" at this level"));
    }
    let out = list.iter().filter(|p| p.get("name").and_then(Value::as_str) != Some(n.as_str())).cloned().collect();
    Ok((out, layers::find(lower, &n).is_some()))
}

/// `cleanPresets`: only the well-formed entries of a hand-edited or old `huddle-presets.json`, first of each name.
/// Old files load too: a field this board no longer reads (`role`) is dropped, and an AI or marker it doesn't know is
/// read as none, so the teammate itself stays.
pub fn clean_presets(v: Option<&Value>) -> Vec<Obj> {
    let Some(Value::Array(items)) = v else { return Vec::new() };
    let mut out: Vec<Obj> = Vec::new();
    for x in items {
        let mut x = x.clone();
        if let Some(o) = x.as_object_mut() {
            if !o.get("provider").and_then(Value::as_str).is_some_and(|p| ai_id(p).is_some()) {
                o.remove("provider");
            }
            if !o.get("addedBy").and_then(Value::as_str).is_some_and(|a| ADDED_BY.contains(&a)) {
                o.remove("addedBy");
            }
            for k in ["model", "effort", "gallery", "addedAt", "twinOf", "account"] {
                if o.get(k).is_some_and(|v| !v.is_string()) {
                    o.remove(k);
                }
            }
            if o.get("providerPicked").is_some_and(|v| !v.is_boolean()) {
                o.remove("providerPicked");
            }
        }
        if let Ok(mut p) = preset_from_input(Some(&x), None)
            && layers::find(&out, p["name"].as_str().unwrap_or("")).is_none()
        {
            // When the user last saved it (`Team::save_preset` stamps it): a squad seat that names a gallery entry is
            // filled by the teammate made from it that was edited last.
            if let Some(at) = x.get("updatedAt").and_then(Value::as_str).filter(|a| !a.is_empty()) {
                p.insert("updatedAt".into(), Value::from(at));
            }
            if let Some(h) = x.get("galleryPrompt").and_then(Value::as_str) {
                follow_gallery_prompt(&mut p, h);
            }
            out.push(p);
        }
    }
    out
}

/// A short, stable fingerprint of a prompt (FNV-1a, 64 bits, hex): `galleryPrompt` keeps the one of the gallery
/// prompt a teammate was saved with, so it follows later versions of that prompt until the user edits it.
pub fn prompt_hash(prompt: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in prompt.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// `mergePresets`.
pub fn merge_presets(global: &[Obj], board: &[Obj]) -> Vec<Obj> {
    layers::merge_layers(builtins(), global, board)
}

/// `presetSourceText`: "built-in", "built-in, changed on this board", "all boards", "this board only"...
pub fn source_text(p: &Obj) -> String {
    let source = p.get("source").and_then(Value::as_str);
    let base = p.get("base");
    let kind = if jsv::truthy(p.get("builtin")) {
        "built-in"
    } else if base.and_then(Value::as_str) == Some("global") || source == Some("global") {
        "all boards"
    } else {
        "this board only"
    };
    // A teammate with a built-in's name is the user's own (built-ins are gallery entries): nothing to say it changed.
    let base = base.filter(|b| !(b.as_str() == Some("builtin") && !jsv::truthy(p.get("builtin"))));
    if source == Some("board") && jsv::truthy(base) {
        return format!("{kind}, changed on this board");
    }
    if source == Some("global") && jsv::truthy(base) {
        return format!("{kind}, changed for all boards");
    }
    kind.to_string()
}

/// `presetLine`: one line per preset, for list_huddle_presets and tool descriptions.
pub fn preset_line(p: &Obj) -> String {
    let name = jsv::js_string(p.get("name"));
    let access = if name == MAIN_PRESET {
        "changes files in the ticket's folder"
    } else if jsv::truthy(p.get("canEdit")) {
        "changes files in its own copy, hands them in"
    } else if p.get("workspace").and_then(Value::as_str) == Some("own") {
        "own copy, reads only"
    } else {
        "reads only"
    };
    let mut tags: Vec<String> = Vec::new();
    if jsv::truthy(p.get("mode")) {
        tags.push(jsv::js_string(p.get("mode")));
    }
    tags.push(access.into());
    if jsv::truthy(p.get("lead")) {
        tags.push("lead".into());
    }
    if let Some(ai) = p.get("provider").and_then(Value::as_str).filter(|_| name != MAIN_PRESET) {
        tags.push(crate::provider::provider_name(ai).to_string());
    }
    if jsv::truthy(p.get("model")) {
        tags.push(format!("model {}", jsv::js_string(p.get("model"))));
    }
    if jsv::truthy(p.get("effort")) {
        tags.push(format!("effort {}", jsv::js_string(p.get("effort"))));
    }
    if let Some(a) = p.get("account").and_then(Value::as_str).filter(|a| !a.is_empty() && name != MAIN_PRESET) {
        tags.push(format!("Claude account {a}"));
    }
    if let Some(g) = p.get("gallery").and_then(Value::as_str).filter(|g| !g.is_empty() && name != MAIN_PRESET) {
        tags.push(format!("from the gallery's {g}"));
    }
    let main = if name == MAIN_PRESET { " [the coordinator, @main; not for rosters]" } else { "" };
    let prompt = jsv::js_string(p.get("prompt"));
    format!("- {name}: {} ({}; {}){main}\n  {prompt}", first_sentence(&prompt), tags.join(", "), source_text(p))
}

/// What a list shows under a teammate's @handle: its prompt's first sentence (at most 140 characters).
pub fn first_sentence(prompt: &str) -> String {
    let t = js::trim(prompt);
    let mut end = t.len();
    for (i, c) in t.char_indices() {
        if c == '\n' {
            end = i;
            break;
        }
        if matches!(c, '.' | '!' | '?') && t[i + c.len_utf8()..].chars().next().is_none_or(char::is_whitespace) {
            end = i + c.len_utf8();
            break;
        }
    }
    let first = js::trim(&t[..end]);
    match first.char_indices().nth(140) {
        Some((i, _)) => format!("{}…", first[..i].trim_end()),
        None => first.to_string(),
    }
}

#[cfg(test)]
mod guest_name_tests {
    use super::*;

    #[test]
    fn a_teammate_cant_take_an_ais_name() {
        let input = serde_json::json!({ "name": "Codex", "prompt": "x" });
        let e = save_preset(&[], Some(&input), &[], &[], &Accounts::default()).unwrap_err();
        assert!(e.contains("\"codex\" is Codex's own name: @codex in a ticket chat asks Codex itself"), "{e}");
        for n in ["gemini", "grok", "claude"] {
            assert!(ai_name_taken(n).is_some(), "{n}");
        }
        assert!(ai_name_taken("reviewer").is_none());
        assert!(ai_name_taken("codex-helper").is_none());
    }
}
