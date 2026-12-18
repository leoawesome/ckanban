//! Who runs a schedule's tickets ("Runs on"): a teammate (its prompt, AI, model and effort), or an AI with a model,
//! an effort and, for Claude, an account. Stored on the schedule as `teammate`, `provider`, `effort` and `account`
//! next to the old `model`; each one missing means today's behaviour (board's AI, Claude on either account), and a
//! schedule that never set them keeps its file as it was (`strip_unset`).
//!
//! - `teammate` set: provider, model and effort are null; each fire takes the teammate's AI, model, effort and Claude
//!   account as they are then, and the run gets the teammate's prompt as its instructions. The schedule's own
//!   `account` wins over the teammate's (used only while the teammate runs on Claude). A teammate that no longer exists: the schedule doesn't
//!   fire ("Didn't run: @x no longer exists") and its list row says `teammateGone`.
//! - `account` (a Claude account id from `claude-accounts.json`, "default" is A): every run of its tickets on that
//!   account, never switched (`accountPin` on the ticket). Only with Claude.
//! - A pinned account or another AI that can't run when the schedule fires: the ticket is made and waits for it
//!   (`waitsForAi`, `runloop::ai_wait`); the History line says which and why.

use serde_json::Value;

use super::files::Obj;
use super::js_str;
use crate::provider::choice::{self, AiInfo};
use crate::provider::{CLAUDE, provider_name};
use crate::runs::js;
use crate::team::who::Who;
use ckanban_core::claude_accounts::Accounts;

/// The new fields, in the order they are written after `model`.
pub const FIELDS: [&str; 4] = ["teammate", "provider", "effort", "account"];

/// A schedule's "Runs on" after a save.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RunsOn {
    pub teammate: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub account: Option<String>,
}

/// A text field of the input over the base: null or empty is None.
fn field(input: &Obj, base: Option<&Obj>, k: &str) -> Option<String> {
    let v = match input.get(k) {
        Some(v) => v.clone(),
        None => base.and_then(|b| b.get(k)).cloned().unwrap_or(Value::Null),
    };
    if v.is_null() {
        return None;
    }
    let s = js::trim(&js_str(&v)).to_string();
    (!s.is_empty()).then_some(s)
}

/// A teammate's handle without its "@".
pub fn handle(s: &str) -> String {
    s.trim().trim_start_matches('@').to_string()
}

/// The accounts in words for an error: "default (A), b (B)".
fn accounts_text(a: &Accounts) -> String {
    a.list.iter().map(|x| format!("{} ({})", x.id, x.name)).collect::<Vec<_>>().join(", ")
}

/// Checks the "Runs on" fields of `input` over `base`. `model`: the schedule's model as the old check left it.
/// `teammates`: the names of the board's teammates. A field only refuses when the input sets it (or one it depends
/// on), so an old schedule whose teammate went away can still be edited.
pub fn check(input: &Obj, base: Option<&Obj>, model: Option<String>, ais: &[AiInfo], accounts: &Accounts, teammates: &[String]) -> Result<RunsOn, String> {
    let touched = |k: &str| input.contains_key(k);
    if let Some(tm) = field(input, base, "teammate").map(|t| handle(&t)).filter(|t| !t.is_empty()) {
        if touched("teammate") && !teammates.iter().any(|n| *n == tm) {
            return Err(format!("There is no teammate @{tm} on this board. Pick one from the Team tab, or leave teammate empty to pick an AI."));
        }
        // An account of the schedule's own wins over the teammate's ("Only A" runs a teammate pinned to B on A).
        let account = field(input, base, "account");
        if let Some(a) = account.as_deref().filter(|_| touched("account"))
            && accounts.get(a).is_none()
        {
            return Err(format!("There is no Claude account \"{a}\". Use {}, or leave account empty for either account.", accounts_text(accounts)));
        }
        return Ok(RunsOn { teammate: Some(tm), account, ..Default::default() });
    }
    let provider = field(input, base, "provider").map(|p| p.to_lowercase());
    let ai = match provider.as_deref() {
        Some(p) => choice::ai_id(p).ok_or_else(|| choice::check_choice(None, p, None, None).err().unwrap_or_default())?,
        None => CLAUDE,
    };
    let info = ais.iter().find(|i| i.id == ai);
    let mut model = model;
    let mut effort = field(input, base, "effort");
    // A new AI picked without a model or effort: the old ones go when the new AI doesn't offer them.
    if touched("provider") && !touched("model") && model.as_deref().is_some_and(|m| !info.is_some_and(|i| i.knows_model(m))) {
        model = None;
    }
    if touched("provider") && !touched("effort") && effort.as_deref().is_some_and(|e| !info.is_some_and(|i| i.efforts(model.as_deref()).iter().any(|x| x == e))) {
        effort = None;
    }
    let account = field(input, base, "account");
    // A form that sends "claude" for a schedule saved before these fields existed, with its model, effort and account
    // as they were: nothing was picked, so the schedule keeps running as before (unset = the board's AI).
    let mut provider = provider;
    if provider.as_deref() == Some(CLAUDE)
        && let Some(b) = base
        && field(b, None, "provider").is_none()
        && field(b, None, "teammate").is_none()
        && model == field(b, None, "model")
        && effort == field(b, None, "effort")
        && account == field(b, None, "account")
    {
        provider = None;
    }
    if let Some(a) = &account {
        if ai != CLAUDE {
            return Err(format!("An account can only be picked for Claude: leave account empty for {}.", provider_name(ai)));
        }
        if accounts.get(a).is_none() {
            return Err(format!("There is no Claude account \"{a}\". Use {}, or leave account empty for either account.", accounts_text(accounts)));
        }
    }
    if touched("provider") || touched("model") || touched("effort") {
        // Claude also takes a model it doesn't list (an old schedule's full id, `sonnet[1m]`): the old model check
        // covered those.
        let m = if ai == CLAUDE { model.as_deref().filter(|m| info.is_some_and(|i| i.knows_model(m))) } else { model.as_deref() };
        choice::check_choice(info, ai, m, effort.as_deref())?;
    }
    Ok(RunsOn { teammate: None, provider: provider.map(|_| ai.to_string()), model, effort, account })
}

/// Writes the fields onto a schedule (model always, as before; the new ones only when set, so an old schedule's file
/// keeps its bytes).
pub fn put(out: &mut Obj, r: &RunsOn) {
    out.insert("model".into(), r.model.clone().map(Value::from).unwrap_or(Value::Null));
    for (k, v) in [("teammate", &r.teammate), ("provider", &r.provider), ("effort", &r.effort), ("account", &r.account)] {
        out.insert(k.into(), v.clone().map(Value::from).unwrap_or(Value::Null));
    }
}

/// Drops the new fields that are unset: missing means unset.
pub fn strip_unset(s: &mut Obj) {
    for k in FIELDS {
        if s.get(k).is_some_and(Value::is_null) {
            // Keeps the other keys' order (a plain remove would move the last key into its place).
            s.shift_remove(k);
        }
    }
}

/// The teammate named `name` among `teammates` (as `Team::teammates` gives them).
pub fn find<'a>(teammates: &'a [Obj], name: &str) -> Option<&'a Obj> {
    teammates.iter().find(|p| p.get("name").and_then(Value::as_str) == Some(name))
}

/// Whose job a schedule is: its teammate, else the teammate of the AI it names (an account alone names Claude), else the
/// default, who takes it along. `named`: it says so itself. None: that teammate is gone, or the board has none yet.
pub struct Worker {
    pub name: String,
    pub named: bool,
}

pub fn worker(s: &Obj, who: &Who) -> Option<Worker> {
    let text = |k: &str| s.get(k).and_then(Value::as_str).filter(|v| !v.is_empty());
    let name = |p: &Obj| p.get("name").and_then(Value::as_str).unwrap_or("").to_string();
    if let Some(t) = text("teammate") {
        return who.get(t).map(|p| Worker { name: name(p), named: true });
    }
    match text("provider").and_then(choice::ai_id).or_else(|| text("account").map(|_| CLAUDE)) {
        Some(ai) => who.of_ai(ai).map(|p| Worker { name: name(p), named: true }),
        None => who.starter().map(str::to_owned).or_else(|| who.default().map(name)).map(|name| Worker { name, named: false }),
    }
}

/// What a hand-over of a schedule changes: who runs it. Its own account stays.
pub const WORKER_FIELDS: [&str; 4] = ["teammate", "provider", "model", "effort"];

pub fn worker_fields(s: &Obj) -> Value {
    Value::Object(WORKER_FIELDS.iter().map(|k| (k.to_string(), s.get(*k).cloned().unwrap_or(Value::Null))).collect())
}

/// A teammate's Claude account (`account`), when it runs on Claude and picked one.
pub fn teammate_account(p: &Obj) -> Option<String> {
    let (ai, _, _) = teammate_ai(p);
    (ai == CLAUDE).then(|| p.get("account").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)).flatten()
}

/// A settled teammate's AI, model and effort.
pub fn teammate_ai(p: &Obj) -> (String, Option<String>, Option<String>) {
    let s = |k: &str| p.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    (s("provider").unwrap_or_else(|| CLAUDE.to_string()), s("model"), s("effort"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn o(v: Value) -> Obj {
        v.as_object().cloned().unwrap()
    }

    fn ais() -> Vec<AiInfo> {
        let codex = AiInfo::from_json(&json!({
            "id": "codex", "ready": true, "atLimit": false,
            "models": [{ "id": "gpt-6.1-sol", "label": "GPT-6.1 Sol", "efforts": ["low", "medium", "high"], "default": true, "defaultEffort": "medium" }]
        }))
        .unwrap();
        let mut list = choice::offline_ais();
        list[1] = codex;
        list
    }

    #[test]
    fn a_schedule_is_its_teammate_s_else_its_ai_s_else_the_default_s() {
        let rows = vec![o(json!({ "name": "hoot", "provider": "codex", "aiOf": "codex" })), o(json!({ "name": "claude", "provider": "claude", "aiOf": "claude" })), o(json!({ "name": "owl", "provider": "claude" }))];
        let who = Who::new(rows, Some(&o(json!({ "default": "owl" }))), None);
        let w = |v: Value| worker(&o(v), &who).map(|w| (w.name, w.named));
        assert_eq!(w(json!({ "teammate": "owl", "provider": "codex" })), Some(("owl".into(), true)));
        assert_eq!(w(json!({ "provider": "codex" })), Some(("hoot".into(), true)));
        assert_eq!(w(json!({ "account": "b" })), Some(("claude".into(), true)), "an account alone names Claude");
        assert_eq!(w(json!({ "model": "opus" })), Some(("owl".into(), false)));
        assert_eq!(w(json!({ "teammate": "gone", "provider": "codex" })), None, "nobody else takes it by itself");
        assert_eq!(w(json!({ "provider": "gemini" })), None);
        assert_eq!(worker_fields(&o(json!({ "teammate": "owl", "account": "b" }))), json!({ "teammate": "owl", "provider": null, "model": null, "effort": null }));
    }

    fn two_accounts() -> Accounts {
        Accounts::from_json(&json!({ "accounts": [{ "id": "default", "name": "A" }, { "id": "b", "name": "B" }] }))
    }

    fn team() -> Vec<String> {
        vec!["designer".into()]
    }

    #[test]
    fn a_teammate_nulls_the_ai_fields_but_keeps_the_account() {
        let r = check(&o(json!({ "teammate": "@designer", "provider": "codex", "account": "b" })), None, Some("opus".into()), &ais(), &two_accounts(), &team()).unwrap();
        assert_eq!(r, RunsOn { teammate: Some("designer".into()), account: Some("b".into()), ..Default::default() });
        let e = check(&o(json!({ "teammate": "designer", "account": "z" })), None, None, &ais(), &two_accounts(), &team()).unwrap_err();
        assert!(e.starts_with("There is no Claude account \"z\""), "{e}");
        let r = check(&o(json!({ "teammate": "designer" })), None, None, &ais(), &two_accounts(), &team()).unwrap();
        assert_eq!(r.account, None);
    }

    #[test]
    fn refuses_an_unknown_teammate_but_keeps_an_old_gone_one_on_other_edits() {
        let e = check(&o(json!({ "teammate": "ghost" })), None, None, &ais(), &two_accounts(), &team()).unwrap_err();
        assert_eq!(e, "There is no teammate @ghost on this board. Pick one from the Team tab, or leave teammate empty to pick an AI.");
        let base = o(json!({ "teammate": "ghost" }));
        let r = check(&o(json!({ "name": "x" })), Some(&base), None, &ais(), &two_accounts(), &team()).unwrap();
        assert_eq!(r.teammate.as_deref(), Some("ghost"));
    }

    #[test]
    fn refuses_unknown_accounts_and_an_account_on_another_ai() {
        let e = check(&o(json!({ "account": "z" })), None, None, &ais(), &two_accounts(), &team()).unwrap_err();
        assert_eq!(e, "There is no Claude account \"z\". Use default (A), b (B), or leave account empty for either account.");
        let e = check(&o(json!({ "provider": "codex", "account": "b" })), None, None, &ais(), &two_accounts(), &team()).unwrap_err();
        assert_eq!(e, "An account can only be picked for Claude: leave account empty for Codex.");
        let r = check(&o(json!({ "provider": "claude", "account": "b" })), None, None, &ais(), &two_accounts(), &team()).unwrap();
        assert_eq!((r.provider.as_deref(), r.account.as_deref()), (Some("claude"), Some("b")));
    }

    #[test]
    fn refuses_a_model_or_effort_the_ai_does_not_offer() {
        let e = check(&o(json!({ "provider": "codex", "model": "gpt-9" })), None, Some("gpt-9".into()), &ais(), &two_accounts(), &team()).unwrap_err();
        assert!(e.starts_with("Codex has no model \"gpt-9\""), "{e}");
        let e = check(&o(json!({ "provider": "codex", "model": "gpt-6.1-sol", "effort": "max" })), None, Some("gpt-6.1-sol".into()), &ais(), &two_accounts(), &team()).unwrap_err();
        assert!(e.contains("\"max\" isn't one of them"), "{e}");
        let e = check(&o(json!({ "provider": "nope" })), None, None, &ais(), &two_accounts(), &team()).unwrap_err();
        assert!(e.starts_with("\"nope\" is not an AI"), "{e}");
        let r = check(&o(json!({ "provider": "codex", "model": "gpt-6.1-sol", "effort": "high" })), None, Some("gpt-6.1-sol".into()), &ais(), &two_accounts(), &team()).unwrap();
        assert_eq!((r.provider.as_deref(), r.model.as_deref(), r.effort.as_deref()), (Some("codex"), Some("gpt-6.1-sol"), Some("high")));
        // Claude keeps taking an old full model id, and checks its effort.
        let r = check(&o(json!({ "model": "claude-opus-4-1", "effort": "high" })), None, Some("claude-opus-4-1".into()), &ais(), &two_accounts(), &team()).unwrap();
        assert_eq!(r.model.as_deref(), Some("claude-opus-4-1"));
        assert!(check(&o(json!({ "effort": "ultra" })), None, None, &ais(), &two_accounts(), &team()).is_err());
    }

    #[test]
    fn switching_ai_drops_a_model_the_new_ai_does_not_know() {
        let base = o(json!({ "model": "opus", "effort": "max" }));
        let r = check(&o(json!({ "provider": "codex" })), Some(&base), Some("opus".into()), &ais(), &two_accounts(), &team()).unwrap();
        assert_eq!((r.model, r.effort), (None, None));
    }

    #[test]
    fn a_form_sending_claude_for_an_old_schedule_keeps_it_unset() {
        let base = o(json!({ "model": "sonnet" }));
        let full = o(json!({ "teammate": null, "provider": "claude", "model": "sonnet", "effort": null, "account": null }));
        let r = check(&full, Some(&base), Some("sonnet".into()), &ais(), &two_accounts(), &team()).unwrap();
        assert_eq!(r.provider, None);
        // A real pick (another model, an account) is kept.
        let picked = o(json!({ "provider": "claude", "model": "opus" }));
        assert_eq!(check(&picked, Some(&base), Some("opus".into()), &ais(), &two_accounts(), &team()).unwrap().provider.as_deref(), Some("claude"));
        let new = o(json!({ "provider": "claude" }));
        assert_eq!(check(&new, None, None, &ais(), &two_accounts(), &team()).unwrap().provider.as_deref(), Some("claude"));
    }

    #[test]
    fn unset_fields_leave_without_moving_the_others() {
        let mut s = o(json!({ "id": "a", "model": null, "teammate": null, "provider": null, "effort": null, "account": null, "partOf": null, "browsers": null }));
        strip_unset(&mut s);
        assert_eq!(s.keys().collect::<Vec<_>>(), vec!["id", "model", "partOf", "browsers"]);
    }

    #[test]
    fn an_old_schedule_keeps_its_fields_unset() {
        let r = check(&o(json!({ "name": "x" })), None, Some("sonnet".into()), &ais(), &two_accounts(), &team()).unwrap();
        let mut s = o(json!({ "id": "a" }));
        put(&mut s, &r);
        strip_unset(&mut s);
        assert_eq!(Value::Object(s), json!({ "id": "a", "model": "sonnet" }));
    }
}
