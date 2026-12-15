//! A teammate's AI, model and effort (`provider`, `model`, `effort`), settled on save and read: the rules are in
//! `provider::choice` (base crate); here they meet the teammate's fields.
//!
//! - On save (`settle`): a teammate with no AI gets the gallery's (Claude when it can run, else the first AI that can);
//!   one switched to another AI without a model named gets that AI's default model and the closest effort it offers; a
//!   model or effort its AI would refuse is an error. `@main` is the host ticket's own session and keeps none of this.
//! - On read (`resolve`): an old teammate with no AI is Claude when its model is a Claude one and Claude can run,
//!   otherwise it follows the gallery rule; nothing is written back.

use serde_json::Value;

use super::jsv::Obj;
use super::presets::MAIN_PRESET;
use crate::provider::CLAUDE;
use crate::provider::choice::{self, AiInfo};

/// Where the board's AI states come from: the run loop's readiness (`RunLoop::ai_infos`) in the server. Blocking.
pub trait AiSource: Send + Sync {
    fn ais(&self) -> Vec<AiInfo>;
}

fn text<'a>(p: &'a Obj, k: &str) -> Option<&'a str> {
    p.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn set(p: &mut Obj, k: &str, v: Option<String>) {
    p.insert(k.into(), v.map(Value::from).unwrap_or(Value::Null));
}

/// A Claude model name: one of Claude's aliases or a full `claude-…` id.
pub fn is_claude_model(m: &str) -> bool {
    let m = m.to_lowercase();
    crate::provider::catalog::claude_model_choices(None).iter().any(|c| c.id == m) || m.starts_with("claude-")
}

/// The AI a teammate with none runs on: Claude when its model is a Claude one and Claude can run, else the gallery's.
fn ai_for_unset(p: &Obj, ais: &[AiInfo]) -> &'static str {
    if text(p, "model").is_some_and(is_claude_model) && choice::can_run(ais, CLAUDE) {
        return CLAUDE;
    }
    choice::gallery_ai(ais)
}

/// Keeps the model and effort when `ai` takes them; otherwise the model becomes its default and the effort the closest
/// one it offers. `keep_model` / `keep_effort`: the user named them in this save (checked later, never replaced).
fn fit(p: &mut Obj, ai: &'static str, ais: &[AiInfo], keep_model: bool, keep_effort: bool) {
    let info = ais.iter().find(|a| a.id == ai);
    let model = text(p, "model").map(str::to_string);
    let effort = text(p, "effort").map(str::to_string);
    let model_ok = model.as_deref().is_none_or(|m| info.is_some_and(|i| i.knows_model(m)));
    let model = if keep_model || model_ok { model } else { choice::switch_ai(info, None).0 };
    let offered = info.map(|i| i.efforts(model.as_deref())).unwrap_or_default();
    let effort_ok = effort.as_deref().is_none_or(|e| offered.iter().any(|o| o == e));
    let effort = if keep_effort || effort_ok { effort } else { choice::closest_effort(effort.as_deref(), &offered) };
    set(p, "model", model);
    set(p, "effort", effort);
}

/// Settles a teammate about to be saved (`preset`, built from `given` over `base`) and checks it: the error is the
/// plain message the save answers with.
pub fn settle(preset: &mut Obj, base: Option<&Obj>, given: &Obj, ais: &[AiInfo]) -> Result<(), String> {
    if preset.get("name").and_then(Value::as_str) == Some(MAIN_PRESET) {
        return Ok(());
    }
    let has = |k: &str| given.contains_key(k);
    // The AI it had: the stored one, or for an old teammate with none the one it was shown with (`resolve`), so a
    // save that echoes the shown AI doesn't count as picked by hand.
    let base_ai = base.and_then(|b| text(b, "provider").or_else(|| Some(ai_for_unset(b, ais))));
    let ai = match text(preset, "provider").and_then(choice::ai_id) {
        Some(ai) => {
            // Picked by hand when this save names another AI than the one it had, unless it says otherwise.
            // A new teammate from a gallery entry counts against the AI the gallery gives new ones, so adding one
            // (under any name) with its AI left as shown stays a gallery default.
            let from_gallery = text(preset, "gallery").is_some();
            let had = base_ai.or_else(|| (base.is_none() && from_gallery).then(|| choice::gallery_ai(ais)));
            if has("provider") && !has("providerPicked") && had != Some(ai) {
                preset.insert("providerPicked".into(), Value::Bool(true));
            }
            ai
        }
        None => {
            preset.insert("providerPicked".into(), Value::Bool(false));
            ai_for_unset(preset, ais)
        }
    };
    preset.insert("provider".into(), Value::from(ai));
    let info = ais.iter().find(|a| a.id == ai);
    // While its AI lists no models (signed out, not probed yet) a save that keeps the AI can't judge the stored model:
    // keep it as it is, and check only a model this save changes.
    let blind = base_ai == Some(ai) && info.is_none_or(|i| i.models.is_empty());
    if !blind {
        fit(preset, ai, ais, has("model"), has("effort"));
    }
    let model = text(preset, "model");
    let unchanged = blind && model == base.and_then(|b| text(b, "model"));
    choice::check_choice(info, ai, if unchanged { None } else { model }, text(preset, "effort"))
}

/// An old teammate read with no AI, settled for showing and running (nothing is written). One with an AI is left as
/// it is, also when that AI can't run now (the huddle says so then).
pub fn resolve(p: &mut Obj, ais: &[AiInfo]) {
    if p.get("name").and_then(Value::as_str) == Some(MAIN_PRESET) || text(p, "provider").and_then(choice::ai_id).is_some() {
        return;
    }
    let ai = ai_for_unset(p, ais);
    p.insert("provider".into(), Value::from(ai));
    p.insert("providerPicked".into(), Value::Bool(false));
    fit(p, ai, ais, false, false);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{CODEX, ModelChoice};
    use serde_json::json;

    fn obj(v: Value) -> Obj {
        v.as_object().cloned().unwrap()
    }

    fn ais(claude_ok: bool) -> Vec<AiInfo> {
        let mut list = choice::offline_ais();
        list[0].ready = claude_ok;
        list[1] = AiInfo {
            id: CODEX,
            ready: true,
            why: None,
            at_limit: false,
            reset_at: None,
            models: vec![ModelChoice { id: "gpt-6.1-sol".into(), label: "GPT".into(), efforts: vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()], default: true, default_effort: Some("medium".into()) }],
        };
        list
    }

    #[test]
    fn an_old_claude_teammate_stays_claude_only_when_claude_can_run() {
        let mut p = obj(json!({ "name": "old", "prompt": "x", "model": "sonnet", "effort": "max" }));
        resolve(&mut p, &ais(true));
        assert_eq!((p["provider"].clone(), p["model"].clone(), p["effort"].clone()), (json!("claude"), json!("sonnet"), json!("max")));
        let mut p = obj(json!({ "name": "old", "prompt": "x", "model": "sonnet", "effort": "max" }));
        resolve(&mut p, &ais(false));
        assert_eq!((p["provider"].clone(), p["model"].clone(), p["effort"].clone()), (json!("codex"), json!("gpt-6.1-sol"), json!("xhigh")));
        assert_eq!(p["providerPicked"], false);
    }

    #[test]
    fn switching_ai_on_save_resets_the_model_and_keeps_the_closest_effort() {
        let base = obj(json!({ "name": "t", "prompt": "x", "provider": "claude", "model": "opus", "effort": "max" }));
        let given = obj(json!({ "name": "t", "provider": "codex" }));
        let mut p = obj(json!({ "name": "t", "prompt": "x", "provider": "codex", "model": "opus", "effort": "max" }));
        settle(&mut p, Some(&base), &given, &ais(true)).unwrap();
        assert_eq!((p["model"].clone(), p["effort"].clone(), p["providerPicked"].clone()), (json!("gpt-6.1-sol"), json!("xhigh"), json!(true)));
    }

    #[test]
    fn a_model_the_ai_would_refuse_is_never_saved() {
        let given = obj(json!({ "name": "t", "provider": "codex", "model": "opus" }));
        let mut p = obj(json!({ "name": "t", "prompt": "x", "provider": "codex", "model": "opus" }));
        let e = settle(&mut p, None, &given, &ais(true)).unwrap_err();
        assert!(e.contains("Codex has no model \"opus\""), "{e}");
        let given = obj(json!({ "name": "t", "provider": "claude", "effort": "ultra" }));
        let mut p = obj(json!({ "name": "t", "prompt": "x", "provider": "claude", "effort": "ultra" }));
        assert!(settle(&mut p, None, &given, &ais(true)).unwrap_err().contains("\"ultra\" isn't one of them"));
    }

    #[test]
    fn an_old_teammate_keeps_its_full_claude_model_id() {
        let mut p = obj(json!({ "name": "old", "prompt": "x", "provider": null, "model": "claude-opus-4-1", "effort": "high" }));
        resolve(&mut p, &ais(true));
        assert_eq!((p["provider"].clone(), p["model"].clone()), (json!("claude"), json!("claude-opus-4-1")));
        let base = obj(json!({ "name": "old", "prompt": "x", "provider": "claude", "model": "claude-opus-4-1", "effort": "high" }));
        let given = obj(json!({ "name": "old", "prompt": "y", "provider": "claude", "model": "claude-opus-4-1" }));
        let mut p = obj(json!({ "name": "old", "prompt": "y", "provider": "claude", "model": "claude-opus-4-1", "effort": "high" }));
        settle(&mut p, Some(&base), &given, &ais(true)).unwrap();
        assert_eq!(p["model"], json!("claude-opus-4-1"));
    }

    #[test]
    fn a_prompt_only_save_keeps_the_model_while_its_ai_lists_none() {
        let mut list = ais(true);
        list[1].models.clear();
        list[1].ready = false;
        let base = obj(json!({ "name": "cx", "prompt": "x", "provider": "codex", "model": "gpt-6.1-mini", "effort": "low" }));
        let given = obj(json!({ "name": "cx", "prompt": "y" }));
        let mut p = obj(json!({ "name": "cx", "prompt": "y", "provider": "codex", "model": "gpt-6.1-mini", "effort": "low" }));
        settle(&mut p, Some(&base), &given, &list).unwrap();
        assert_eq!((p["model"].clone(), p["effort"].clone()), (json!("gpt-6.1-mini"), json!("low")));
        // Naming the same model and AI again (an echo of what is saved) is not refused either.
        let given = obj(json!({ "name": "cx", "prompt": "y", "provider": "codex", "model": "gpt-6.1-mini", "effort": "low" }));
        let mut p = obj(json!({ "name": "cx", "prompt": "y", "provider": "codex", "model": "gpt-6.1-mini", "effort": "low" }));
        settle(&mut p, Some(&base), &given, &list).unwrap();
        assert_eq!(p["model"], json!("gpt-6.1-mini"));
        // A new model it can't check yet is still refused.
        let given = obj(json!({ "name": "cx", "model": "gpt-7" }));
        let mut p = obj(json!({ "name": "cx", "prompt": "x", "provider": "codex", "model": "gpt-7", "effort": "low" }));
        assert!(settle(&mut p, Some(&base), &given, &list).unwrap_err().contains("hasn't listed its models"));
    }

    #[test]
    fn echoing_the_shown_ai_of_an_old_teammate_is_not_a_hand_pick() {
        let base = obj(json!({ "name": "old", "prompt": "x", "model": "sonnet" }));
        let given = obj(json!({ "name": "old", "prompt": "y", "provider": "claude" }));
        let mut p = obj(json!({ "name": "old", "prompt": "y", "provider": "claude", "model": "sonnet" }));
        settle(&mut p, Some(&base), &given, &ais(true)).unwrap();
        assert_ne!(p.get("providerPicked"), Some(&json!(true)));
    }

    #[test]
    fn a_new_teammate_on_the_default_ai_is_not_a_hand_pick() {
        // Added from the gallery under another name, its AI left as the gallery gave it.
        let given = obj(json!({ "name": "pixel", "prompt": "x", "provider": "codex", "model": null, "effort": null, "gallery": "designer" }));
        let mut p = given.clone();
        settle(&mut p, None, &given, &ais(false)).unwrap();
        assert_ne!(p.get("providerPicked"), Some(&json!(true)));
        // Another AI than the default is still a hand pick.
        let given = obj(json!({ "name": "pixel", "prompt": "x", "provider": "codex", "gallery": "designer" }));
        let mut p = given.clone();
        settle(&mut p, None, &given, &ais(true)).unwrap();
        assert_eq!(p["providerPicked"], json!(true));
    }

    #[test]
    fn a_new_teammate_with_no_ai_gets_the_gallery_one() {
        let given = obj(json!({ "name": "t", "prompt": "x" }));
        let mut p = obj(json!({ "name": "t", "prompt": "x", "provider": null, "model": null, "effort": null }));
        settle(&mut p, None, &given, &ais(false)).unwrap();
        assert_eq!((p["provider"].clone(), p["providerPicked"].clone()), (json!("codex"), json!(false)));
        let mut m = obj(json!({ "name": "main", "prompt": "x", "provider": null }));
        settle(&mut m, None, &given, &ais(false)).unwrap();
        assert_eq!(m["provider"], Value::Null);
    }
}
