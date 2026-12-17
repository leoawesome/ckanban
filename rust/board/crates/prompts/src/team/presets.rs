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

/// What an AI's own teammate (`aiOf`) is told until the user writes words of their own. It adds nothing to a run
/// (`own_prompt`): the run's other instructions already say what to do.
pub const AI_PROMPT: &str = "Works your tickets and answers in their chats.";

/// The longest plain name (`label`) and one-line description (`does`).
pub const MAX_LABEL: usize = 40;
pub const MAX_DOES: usize = 140;

/// The AI this teammate belongs to (`aiOf`: `@claude`, `@codex`..., also after a rename), if it is an AI's own.
pub fn ai_of(p: &Obj) -> Option<&'static str> {
    p.get("aiOf").and_then(Value::as_str).and_then(ai_id)
}

/// The plain name of the AI's own teammate `name` among `rows`, with its AI; None when `name` is no AI's own.
pub(super) fn ai_label(rows: &[Obj], name: &str) -> Option<(&'static str, String)> {
    let r = rows.iter().find(|r| r.get("name").and_then(Value::as_str) == Some(name))?;
    Some((ai_of(r)?, r.get("label").and_then(Value::as_str)?.to_string()))
}

/// The teammate's own instructions for a run; None for an AI's own teammate that still has the built-in words.
pub fn own_prompt(p: &Obj) -> Option<&str> {
    let text = p.get("prompt").and_then(Value::as_str).map(js::trim).filter(|s| !s.is_empty())?;
    (ai_of(p).is_none() || text != AI_PROMPT).then_some(text)
}

/// The AI whose own teammate `p` would be by its name alone (`fit_ai_of`), when it isn't that already (`was`: the row it
/// is made from). The board makes those itself; the older lists leave them out, so a save there can't make one.
pub(super) fn would_become(p: &Obj, was: Option<&Obj>) -> Option<&'static str> {
    let named = p.get("name").and_then(Value::as_str).and_then(ai_id)?;
    let runs_on = p.get("provider").and_then(Value::as_str).and_then(ai_id);
    (runs_on == Some(named) && was.and_then(ai_of).is_none()).then_some(named)
}

/// The names a teammate had before, each with when it was renamed (`renamedFrom`), oldest first.
pub fn renamed_from(p: &Obj) -> impl Iterator<Item = (&str, &str)> {
    let list = p.get("renamedFrom").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    list.iter().filter_map(|x| Some((x.get("name")?.as_str()?, x.get("at")?.as_str()?)))
}

/// The most old names kept.
const MAX_RENAMED: usize = 20;

/// Notes that the teammate was called `old` until `at`. Its name now is no old one.
pub(super) fn note_rename(p: &mut Obj, old: &str, new: &str, at: &str) {
    let mut list: Vec<(String, String)> = renamed_from(p).filter(|(n, _)| *n != new).map(|(n, a)| (n.to_string(), a.to_string())).collect();
    list.push((old.to_string(), at.to_string()));
    put_renamed(p, &list);
}

fn put_renamed(p: &mut Obj, list: &[(String, String)]) {
    let list: Vec<Value> = list.iter().skip(list.len().saturating_sub(MAX_RENAMED)).map(|(n, at)| serde_json::json!({ "name": n, "at": at })).collect();
    if !list.is_empty() {
        p.insert("renamedFrom".into(), Value::Array(list));
    }
}

/// Adds the old names of `from` to `p`'s own.
pub(super) fn add_renamed(p: &mut Obj, from: &Obj) {
    let mut list: Vec<(String, String)> = renamed_from(from).chain(renamed_from(p)).map(|(n, a)| (n.to_string(), a.to_string())).collect();
    list.sort_by(|a, b| a.1.cmp(&b.1));
    list.dedup();
    put_renamed(p, &list);
}

/// The old names of a row as it is in the file, put on the row read from it (or saved over it).
fn keep_renamed(p: &mut Obj, from: &Obj) {
    let list: Vec<(String, String)> = renamed_from(from).map(|(n, a)| (n.to_string(), a.to_string())).collect();
    put_renamed(p, &list);
}

/// `aiOf` follows the AI the teammate runs on: it goes when the teammate moves to another AI, and one named after the
/// AI it runs on is that AI's own, unless another teammate already is (`taken`: that AI's was renamed, and this is a
/// new one under the old name).
fn fit_ai_of(p: &mut Obj, taken: impl Fn(&str) -> bool) {
    let runs_on = p.get("provider").and_then(Value::as_str).and_then(ai_id);
    let named = p.get("name").and_then(Value::as_str).and_then(ai_id);
    let of = ai_of(p).filter(|a| Some(*a) == runs_on).or_else(|| named.filter(|n| Some(*n) == runs_on && !taken(n)));
    match of {
        Some(a) => {
            p.insert("aiOf".into(), Value::from(a));
        }
        None => {
            p.shift_remove("aiOf");
        }
    }
}

/// Preset names that would clash with special handles.
const RESERVED_NAMES: [&str; 4] = ["you", "all", "system", "current"];
const MAX_NAME: usize = 24;
pub const MAX_PROMPT: usize = 8000;

/// `BUILTIN_PRESETS`.
pub fn builtins() -> &'static [Obj] {
    &super::builtins().presets
}

/// Handles with a meaning of their own, which no teammate can have.
pub fn is_reserved(name: &str) -> bool {
    name == MAIN_PRESET || RESERVED_NAMES.contains(&name)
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
    // Left by the old "twin" reviewers. Nothing reads it any more; it is kept as stored so no save drops it.
    let twin_of = kept("twinOf")?.as_str().map(preset_name).filter(|t| !t.is_empty());
    // The Claude account its runs use (an id from `claude-accounts.json`); none: any with usage left. Checked against
    // the accounts on save (`ai::settle_account`).
    let account = kept("account")?.as_str().map(str::to_string).filter(|a| !a.is_empty());
    let label = some_text(kept("label")?.as_str().map(|l| js::trim(l).to_string())).filter(|l| *l != name);
    let does = some_text(kept("does")?.as_str().map(|d| d.split_whitespace().collect::<Vec<_>>().join(" ")));
    for (k, v, max) in [("label", &label, MAX_LABEL), ("does", &does, MAX_DOES)] {
        if v.as_deref().is_some_and(|v| js::len16(v) > max) {
            return Err(format!("{k} is too long (max {max} characters)"));
        }
    }
    let ai_of = kept("aiOf")?.as_str().and_then(ai_id);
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
    if let Some(t) = twin_of {
        out.insert("twinOf".into(), Value::from(t));
    }
    // Only a teammate with an account picked carries it, so other teammates' files stay as they were.
    if let Some(a) = account {
        out.insert("account".into(), Value::from(a));
    }
    // The plain name, the one line for lists and whose own teammate it is: only when set, for the same reason.
    for (k, v) in [("label", label), ("does", does), ("aiOf", ai_of.map(str::to_string))] {
        if let Some(v) = v {
            out.insert(k.into(), Value::from(v));
        }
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
    let base = layers::find(list, &name).or_else(|| layers::find(lower, &name));
    let mut preset = preset_from_input(input, base)?;
    let given = jsv::obj_like(input).unwrap_or_default();
    super::ai::settle(&mut preset, base, &given, ais)?;
    super::ai::settle_account(&mut preset, &given, accounts)?;
    // Only the board says whose own teammate one is: it comes from the saved row or the name, never from the input.
    match base.and_then(ai_of) {
        Some(a) => preset.insert("aiOf".into(), Value::from(a)),
        None => preset.shift_remove("aiOf"),
    };
    if let Some(b) = base {
        keep_renamed(&mut preset, b);
    }
    let others: Vec<&'static str> = list.iter().chain(lower).filter(|p| p.get("name").and_then(Value::as_str) != Some(name.as_str())).filter_map(ai_of).collect();
    fit_ai_of(&mut preset, |a| others.contains(&a));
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
            for k in ["model", "effort", "gallery", "addedAt", "twinOf", "account", "label", "does", "aiOf"] {
                if o.get(k).is_some_and(|v| !v.is_string()) {
                    o.remove(k);
                }
            }
            if o.get("providerPicked").is_some_and(|v| !v.is_boolean()) {
                o.remove("providerPicked");
            }
            // Too long (edited by hand): the teammate stays, without it.
            for (k, max) in [("label", MAX_LABEL), ("does", MAX_DOES)] {
                if o.get(k).and_then(Value::as_str).is_some_and(|v| js::len16(v) > max) {
                    o.remove(k);
                }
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
            if let Some(o) = x.as_object() {
                keep_renamed(&mut p, o);
            }
            if let Some(h) = x.get("galleryPrompt").and_then(Value::as_str) {
                follow_gallery_prompt(&mut p, h);
            }
            let claimed = |a: &str| items.iter().any(|o| o.get("aiOf").and_then(Value::as_str) == Some(a));
            fit_ai_of(&mut p, claimed);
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

/// `mergePresets`. A board's own version of an AI's teammate is that AI's only own one there, also under another name
/// than the one for all boards.
pub fn merge_presets(global: &[Obj], board: &[Obj]) -> Vec<Obj> {
    let hidden = |g: &&Obj| ai_of(g).is_some_and(|a| board.iter().any(|b| ai_of(b) == Some(a) && b.get("name") != g.get("name")));
    let shown: Vec<Obj> = global.iter().filter(|g| !hidden(g)).cloned().collect();
    layers::merge_layers(builtins(), &shown, board)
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
mod ai_teammate_tests {
    use super::*;
    use serde_json::json;

    fn saved(list: &[Obj], v: Value) -> (Vec<Obj>, Obj) {
        let mut ais = crate::provider::choice::offline_ais();
        ais.iter_mut().for_each(|a| a.ready = true);
        save_preset(list, Some(&v), &[], &ais, &Accounts::default()).unwrap()
    }

    #[test]
    fn an_ai_s_name_is_allowed_and_marks_its_own_teammate() {
        let (list, p) = saved(&[], json!({ "name": "Codex", "prompt": "x", "provider": "codex", "label": " Hoot ", "does": "Builds  things" }));
        assert_eq!((&p["name"], &p["aiOf"], &p["label"], &p["does"]), (&json!("codex"), &json!("codex"), &json!("Hoot"), &json!("Builds things")));
        // Moved to another AI: no longer Codex's own.
        let (list, p) = saved(&list, json!({ "name": "codex", "provider": "claude" }));
        assert!(p.get("aiOf").is_none());
        assert_eq!(p["label"], "Hoot");
        // Back again: Codex's own once more.
        let (_, p) = saved(&list, json!({ "name": "codex", "provider": "codex" }));
        assert_eq!(p["aiOf"], "codex");
        // An input can't claim it.
        let (_, p) = saved(&[], json!({ "name": "nova", "prompt": "x", "provider": "codex", "aiOf": "codex" }));
        assert!(p.get("aiOf").is_none());
    }

    #[test]
    fn a_renamed_ai_teammate_stays_its_own_and_a_plain_one_keeps_its_fields() {
        let file = json!([{ "name": "nova", "prompt": AI_PROMPT, "provider": "codex", "aiOf": "codex" }, { "name": "qa", "prompt": "x", "provider": "claude" }]);
        let list = clean_presets(Some(&file));
        assert_eq!(ai_of(&list[0]), Some("codex"));
        assert_eq!((own_prompt(&list[0]), own_prompt(&list[1])), (None, Some("x")));
        for k in ["label", "does", "aiOf"] {
            assert!(!list[1].contains_key(k), "{k}");
        }
        // A new teammate under the old name is not that AI's own.
        let again = json!([file[0], { "name": "codex", "prompt": "x", "provider": "codex" }]);
        assert!(clean_presets(Some(&again))[1].get("aiOf").is_none());
        let long = json!([{ "name": "qa", "prompt": "x", "label": "y".repeat(200) }]);
        assert!(clean_presets(Some(&long))[0].get("label").is_none());
    }
}
