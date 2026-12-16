//! The teammate gallery: every built-in teammate except `main` is an entry the board adds a teammate from (name,
//! prompt and avatar pre-filled; AI, model and effort from what this board can run). Built-ins are no longer teammates
//! of their own: the Team list shows only the teammates the user has (`Team::teammates`).
//!
//! Plain helpers here; `Team::gallery` and `Team::add_from_gallery` read and write the files.

use serde_json::{Map, Value, json};

use super::jsv::Obj;
use super::presets::{self, MAIN_PRESET, first_sentence, preset_name};
use crate::provider::choice::{self, AiInfo};

/// The longest teammate name (`presets::preset_name` cuts there).
const MAX_NAME: usize = 24;

/// The gallery's entries: the built-ins without `main`, in their usual order.
pub fn entries() -> Vec<&'static Obj> {
    presets::builtins().iter().filter(|p| p.get("name").and_then(Value::as_str) != Some(MAIN_PRESET)).collect()
}

/// The entry of `name`, if the gallery has one.
pub fn entry(name: &str) -> Option<&'static Obj> {
    entries().into_iter().find(|p| p.get("name").and_then(Value::as_str) == Some(name))
}

/// Each entry's short plain line for lists (mockup h-final-editor-gallery). Kept here, not in `builtins.json`, so the
/// built-in teammates' own fields stay as they were.
const LINES: [(&str, &str); 13] = [
    ("reviewer", "Finds bugs, risky edges, missing tests"),
    ("qa", "Runs the tests, tries every screen"),
    ("qa-lead", "Runs a test team and sends one summary"),
    ("engineer", "Builds a part of the work, with tests"),
    ("designer", "Makes the screen changes and checks them"),
    ("security", "Looks for holes: sign-in, secrets, input"),
    ("blast-radius", "Finds what else a change can break"),
    ("breaker", "Tries odd inputs and half-done states"),
    ("researcher", "Looks things up and brings back sources"),
    ("ux-critic", "Finds clicks, words and steps to cut"),
    ("visionary", "Proposes bold ideas nobody asked for"),
    ("journey", "Walks every step a real user takes"),
    ("facilitator", "Keeps a study moving and settles debates"),
];

/// The entry's short plain line for lists ("Finds bugs, risky edges, missing tests"), else its prompt's first sentence.
pub fn line(e: &Obj) -> String {
    let name = e.get("name").and_then(Value::as_str).unwrap_or("");
    match LINES.iter().find(|(n, _)| *n == name) {
        Some((_, l)) => l.to_string(),
        None => first_sentence(e.get("prompt").and_then(Value::as_str).unwrap_or("")),
    }
}

/// `base`, or `base-2`, `base-3`... : the first name not in `taken` (cut so the suffix fits in 24 characters).
pub fn free_name(base: &str, taken: &[String]) -> String {
    if !taken.iter().any(|t| t == base) {
        return base.to_string();
    }
    let mut n = 2;
    loop {
        let suffix = format!("-{n}");
        let keep: String = base.chars().take(MAX_NAME - suffix.len()).collect();
        let name = format!("{}{suffix}", keep.trim_end_matches('-'));
        if !taken.iter().any(|t| *t == name) {
            return name;
        }
        n += 1;
    }
}

/// The gallery as a board sees it: each entry with this board's default AI, model and effort, why that AI, who stands
/// in when it can't run, and the teammate the user already made from it (`have`, so the screen opens that one).
/// `teammates`: the user's teammates (`Team::teammates`); `profile`: the board's settings (for `huddleProvider`).
pub fn list(teammates: &[Obj], ais: &[AiInfo], profile: Option<&Map<String, Value>>) -> Value {
    let ai = choice::gallery_ai(ais);
    let info = ais.iter().find(|a| a.id == ai);
    let (model, effort) = choice::default_choice(info);
    let reason = choice::gallery_reason(ais, ai);
    let stand_in = choice::stand_in(profile, ais, ai);
    let stand_in_text = choice::stand_in_text(ai, stand_in);
    let entries: Vec<Value> = entries()
        .into_iter()
        .map(|e| {
            let name = e.get("name").and_then(Value::as_str).unwrap_or("");
            let have = teammates.iter().find(|t| made_from(t) == Some(name));
            let prompt = e.get("prompt").and_then(Value::as_str).unwrap_or("");
            json!({
                "name": name,
                "prompt": prompt,
                "about": line(e),
                "avatar": e.get("avatar").cloned().unwrap_or(Value::Null),
                "mode": e.get("mode").cloned().unwrap_or(Value::Null),
                "workspace": e.get("workspace").cloned().unwrap_or(Value::Null),
                "lead": e.get("lead").cloned().unwrap_or(Value::Bool(false)),
                "canEdit": e.get("canEdit").cloned().unwrap_or(Value::Bool(false)),
                "provider": ai,
                "model": model,
                "effort": effort,
                // A teammate added from the gallery runs on any Claude account with usage left.
                "account": null,
                "reason": reason,
                "standIn": stand_in,
                "standInText": stand_in_text,
                "have": have.map(|t| json!({ "name": t["name"], "scope": t.get("source").cloned().unwrap_or(Value::Null) })),
            })
        })
        .collect();
    json!({
        "default": { "provider": ai, "model": model, "effort": effort, "reason": reason, "standIn": stand_in, "standInText": stand_in_text },
        "ais": ais.iter().map(AiInfo::to_json).collect::<Vec<_>>(),
        "entries": entries,
    })
}

/// The gallery entry a teammate was made from: its `gallery`, else its own name when that is an entry (an old
/// built-in the user changed). A twin (`twinOf`) never counts, whatever its name: it is a copy of a teammate, so it
/// must not fill a gallery entry or a squad's seat.
pub fn made_from(t: &Obj) -> Option<&str> {
    if t.get("twinOf").and_then(Value::as_str).is_some_and(|o| !o.is_empty()) {
        return None;
    }
    let g = t.get("gallery").and_then(Value::as_str).filter(|g| !g.is_empty());
    let n = t.get("name").and_then(Value::as_str);
    g.or_else(|| n.filter(|n| entry(n).is_some()))
}

/// The teammate to save for gallery entry `e` under `name` with this board's default AI (`providerPicked` false).
/// `added_by`: "review" or "squad" when an automatic review or squad adds it (Team shows "Added by a review").
pub fn teammate_input(e: &Obj, name: &str, ais: &[AiInfo], added_by: Option<&str>, now_iso: &str) -> Value {
    let ai = choice::gallery_ai(ais);
    let (model, effort) = choice::default_choice(ais.iter().find(|a| a.id == ai));
    let g = e.get("name").and_then(Value::as_str).map(preset_name).unwrap_or_default();
    json!({
        "name": name,
        "prompt": e.get("prompt").cloned().unwrap_or(Value::Null),
        "mode": e.get("mode").cloned().unwrap_or(Value::Null),
        "workspace": e.get("workspace").cloned().unwrap_or(Value::Null),
        "lead": e.get("lead").cloned().unwrap_or(Value::Bool(false)),
        "canEdit": e.get("canEdit").cloned().unwrap_or(Value::Bool(false)),
        "provider": ai,
        "model": model,
        "effort": effort,
        "providerPicked": false,
        "gallery": g,
        "addedBy": added_by,
        "addedAt": added_by.map(|_| now_iso),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_builtin_but_main_is_in_the_gallery() {
        let names: Vec<&str> = entries().iter().filter_map(|e| e.get("name").and_then(Value::as_str)).collect();
        assert!(!names.contains(&"main"));
        for n in ["reviewer", "qa", "qa-lead", "security", "blast-radius", "designer", "researcher"] {
            assert!(names.contains(&n), "{n} is in the gallery");
        }
        // Every entry has its own default look, and none uses an animal the AIs use.
        for e in entries() {
            let animal = e["avatar"]["animal"].as_str().unwrap();
            assert!(!["fox", "owl", "rabbit", "cat"].contains(&animal), "{animal}");
        }
    }

    #[test]
    fn every_entry_has_a_short_plain_line() {
        let g = list(&[], &[], None);
        for e in g["entries"].as_array().unwrap() {
            let about = e["about"].as_str().unwrap();
            assert!(!about.is_empty() && about.chars().count() <= 48, "{}: {about}", e["name"]);
            assert!(!about.contains("git") && !about.contains('(') && !about.ends_with('.'), "{}: {about}", e["name"]);
        }
        let reviewer = g["entries"].as_array().unwrap().iter().find(|e| e["name"] == "reviewer").unwrap();
        assert_eq!(reviewer["about"], "Finds bugs, risky edges, missing tests");
    }

    #[test]
    fn a_taken_name_gets_a_suffix() {
        let taken = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(free_name("designer", &taken(&[])), "designer");
        assert_eq!(free_name("designer", &taken(&["designer"])), "designer-2");
        assert_eq!(free_name("designer", &taken(&["designer", "designer-2"])), "designer-3");
        let long = "a".repeat(24);
        assert_eq!(free_name(&long, &[long.clone()]).len(), 24);
    }
}
