//! Who a quick chat is with, and which Claude account its next reply uses.
//!
//! - A chat is with an AI's own teammate, or with another teammate of the board. Its face id (`Talk::face`) is
//!   `claude`, `codex`, `gemini`, `grok` or `teammate:<handle>`: the list, its filter and the floating faces use it.
//! - Saved on the chat: `teammate` (with `teammateAt`, so a rename is followed, and `teammateLabel`, its plain name)
//!   for another teammate, and `ai`, the AI it runs on (none: Claude). Chats made when each Claude account had its own
//!   face have `ai` `claude:<account id>`: they are Claude's like the rest, and their files stay as they are. An older
//!   version still reads every chat.
//! - A chat whose teammate was deleted is listed with, and carries on with, the AI it ran on; `gone` is the name it had.
//! - The account of a Claude reply is picked when the message is sent (`pick_account`) and never taken from `ai`: the
//!   one its teammate is pinned to, else the one new runs use, else the next with usage left. With "Switch by itself"
//!   off only the one new runs use counts, as at a ticket's desk.

use std::path::Path;

use ckanban_core::claude_accounts::{self as accounts, Accounts};
use ckanban_core::floating_ais::{OTHER_AIS, claude_account, is_claude, teammate_id, teammate_of};
use serde_json::{Map, Value, json};

use crate::provider::{CLAUDE, provider_name};
use crate::team::people::label;
use crate::team::presets::{MAIN_PRESET, ai_of};
use crate::team::who::Who;

/// Who a chat is with.
#[derive(Clone, Debug, PartialEq)]
pub struct Talk {
    /// The face it shows under.
    pub face: String,
    /// The AI its replies run on.
    pub ai: &'static str,
    /// The teammate's row as saved; None: the board has no teammate for that AI yet.
    pub row: Option<Map<String, Value>>,
    /// Its plain name ("Claude", "QA lead").
    pub name: String,
    /// The deleted teammate the chat was with.
    pub gone: Option<String>,
}

fn text<'a>(m: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

/// The AI of a saved `ai` (none, or one this version doesn't know: Claude).
fn ai_kind(ai: Option<&str>) -> &'static str {
    OTHER_AIS.iter().find(|k| Some(**k) == ai).copied().unwrap_or(CLAUDE)
}

/// The AI a teammate's row runs on (`runs_on` settles an old row without one before a run).
fn row_ai(row: &Map<String, Value>) -> &'static str {
    ai_kind(text(row, "provider"))
}

fn of_ai(ai: &'static str, who: Option<&Who>) -> Talk {
    let row = who.and_then(|w| w.of_ai(ai)).cloned();
    let name = row.as_ref().map_or_else(|| provider_name(ai).to_string(), label);
    Talk { face: ai.into(), ai, row, name, gone: None }
}

/// The teammate chat `c` is with, followed through renames; None: it is with an AI's own, or its teammate is gone.
fn mate<'a>(c: &Map<String, Value>, who: Option<&'a Who>) -> Option<&'a Map<String, Value>> {
    let since = text(c, "teammateAt").or_else(|| text(c, "createdAt")).unwrap_or("");
    who?.named(text(c, "teammate")?, since)
}

/// The face chat `c` shows under. Reads nothing: asked for every chat of a list.
pub fn face_of(c: &Map<String, Value>, who: Option<&Who>) -> String {
    match mate(c, who) {
        Some(r) => ai_of(r).map_or_else(|| teammate_id(text(r, "name").unwrap_or("")), str::to_string),
        None => ai_kind(text(c, "ai")).to_string(),
    }
}

/// The face an asked id means now: any Claude account's is Claude's, and a renamed teammate's its new one.
pub fn face_now(id: &str, who: Option<&Who>) -> String {
    if is_claude(id) {
        return CLAUDE.into();
    }
    let row = teammate_of(id).and_then(|n| who?.named(n, ""));
    row.and_then(|r| text(r, "name")).map_or_else(|| id.to_string(), teammate_id)
}

/// The plain name of the deleted teammate chat `c` was with.
pub fn gone_of(c: &Map<String, Value>, who: Option<&Who>) -> Option<String> {
    let name = text(c, "teammate").filter(|_| mate(c, who).is_none())?;
    Some(text(c, "teammateLabel").unwrap_or(name).to_string())
}

/// Who chat `c` is with.
pub fn talk(c: &Map<String, Value>, who: Option<&Who>) -> Talk {
    let Some(row) = mate(c, who) else {
        return Talk { gone: gone_of(c, who), ..of_ai(ai_kind(text(c, "ai")), who) };
    };
    Talk { face: face_of(c, who), ai: row_ai(row), row: Some(row.clone()), name: label(row), gone: None }
}

/// What a chat with `id` saves (`ai`, `teammate`, `teammateAt`, `teammateLabel`; the ones missing are dropped). None:
/// the board doesn't know that id now.
pub fn fields_for(id: &str, who: Option<&Who>, list: &Accounts, now: &str) -> Option<Map<String, Value>> {
    let mut out = Map::new();
    if id == CLAUDE || claude_account(id).is_some_and(|a| list.get(a).is_some()) {
        return Some(out);
    }
    if OTHER_AIS.contains(&id) {
        out.insert("ai".into(), json!(id));
        return Some(out);
    }
    let row = teammate_of(id).and_then(|n| who?.named(n, "")).filter(|r| text(r, "name") != Some(MAIN_PRESET))?;
    let ai = row_ai(row);
    if ai != CLAUDE {
        out.insert("ai".into(), json!(ai));
    }
    if ai_of(row).is_none() {
        out.insert("teammate".into(), json!(text(row, "name")));
        out.insert("teammateAt".into(), json!(now));
        out.insert("teammateLabel".into(), json!(label(row)));
    }
    Some(out)
}

/// The fields `fields_for` sets.
pub const TALK_FIELDS: [&str; 4] = ["ai", "teammate", "teammateAt", "teammateLabel"];

/// "Claude B".
pub fn claude_name(list: &Accounts, id: &str) -> String {
    format!("Claude account {}", list.get(id).map_or_else(|| id.to_uppercase(), |a| a.name.clone()))
}

/// Why a reply can't start now, as the 409 answer's body: `error` in plain words, `code` (`account-out` or
/// `account-signed-out`), `ai` (the chat's face), `until` (when the first account is back, ISO, or null) and `offer`
/// (always null: another account is used without asking; older pages read it).
pub fn block(face: &str, code: &str, error: String, until: Option<f64>) -> Value {
    json!({ "error": error, "code": code, "ai": face, "until": until.map(ckanban_core::time::iso), "offer": null })
}

/// "Momo is resting: Codex is out of usage until 17:00."
pub fn resting(name: &str, what: &str, until: Option<f64>, clock: &dyn Fn(f64) -> String) -> String {
    let till = until.map(|u| format!(" until {}", clock(u))).unwrap_or_default();
    format!("{name} is resting: {what} out of usage{till}.")
}

/// The Claude account a reply of `talk` starts on now, or why it can't (`block`). `signed_in`: what the board last saw
/// for an account. `clock`: a time as the user reads it ("17:00"). Blocking (a few small files).
pub fn pick_account(talk: &Talk, list: &Accounts, root: &Path, now: f64, signed_in: &dyn Fn(&str) -> bool, clock: &dyn Fn(f64) -> String) -> Result<String, Value> {
    // A pin to an account that was removed is no pin, as for a ticket's run.
    let pin = talk.row.as_ref().and_then(|r| text(r, "account")).filter(|a| list.get(a).is_some());
    let several = list.list.len() > 1;
    let mine: Vec<&str> = match pin {
        Some(a) => vec![a],
        None if list.auto => {
            let at = list.list.iter().position(|a| a.id == list.active).unwrap_or(0);
            list.list.iter().cycle().skip(at).take(list.list.len()).map(|a| a.id.as_str()).collect()
        }
        None => vec![list.active.as_str()],
    };
    let usable = |a: &str| !list.is_out(root, a, now) && signed_in(a);
    if let Some(a) = mine.iter().find(|a| usable(a)) {
        return Ok(a.to_string());
    }
    let reset = |a: &str| list.out.get(a).copied().filter(|r| *r > now).into_iter().chain(accounts::full_until(root, a, now)).reduce(f64::max);
    let out: Vec<&str> = mine.iter().copied().filter(|a| signed_in(a)).collect();
    let until = out.iter().filter_map(|a| reset(a)).reduce(f64::min);
    let (code, mut error) = if out.is_empty() {
        let what = if mine.len() == 1 && several { claude_name(list, mine[0]) } else { "Claude".into() };
        let error = if what == "Claude" && talk.face == CLAUDE { format!("{} is signed out.", talk.name) } else { format!("{} can't answer now: {what} is signed out.", talk.name) };
        ("account-signed-out", error)
    } else {
        let what = match out.len() {
            _ if !several => if talk.face == CLAUDE { "it is" } else { "Claude is" }.to_string(),
            1 => format!("{} is", claude_name(list, out[0])),
            _ => "every Claude account is".to_string(),
        };
        ("account-out", resting(&talk.name, &what, until, clock))
    };
    // Another account could answer, but this chat may not use it: say why.
    if list.list.iter().any(|a| usable(&a.id)) {
        error.push_str(&match pin {
            Some(_) => format!(" {} works on that account only.", talk.name),
            None => " \"Switch by itself\" is off, so pick another account in the usage panel to carry on now.".to_string(),
        });
    }
    Err(block(&talk.face, code, error, until))
}

/// The line the chat shows where its Claude account changed. `back`: when the one before resets (None: it is not out).
pub fn swap_line(list: &Accounts, from: &str, to: &str, back: Option<f64>, clock: &dyn Fn(f64) -> String) -> String {
    let to = claude_name(list, to);
    match back {
        Some(at) => format!("{} is out of usage until {}. The chat goes on with {to}.", claude_name(list, from), clock(at)),
        None => format!("The chat goes on with {to}."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn o(v: Value) -> Map<String, Value> {
        v.as_object().cloned().unwrap()
    }

    fn list(auto: bool) -> Accounts {
        Accounts::from_json(&json!({ "accounts": [{ "id": "default", "name": "A" }, { "id": "b", "name": "B" }, { "id": "c", "name": "C" }], "active": "b", "auto": auto }))
    }

    fn who() -> Who {
        let rows = vec![
            o(json!({ "name": "claude", "label": "Momo", "provider": "claude", "aiOf": "claude", "source": "global" })),
            o(json!({ "name": "rex", "label": "Rex", "provider": "claude", "account": "c", "source": "global", "renamedFrom": [{ "name": "qa", "at": "2026-12-10T00:00:00.000Z" }] })),
            o(json!({ "name": "dev", "provider": "codex", "source": "board" })),
        ];
        Who::new(rows, None, None)
    }

    #[test]
    fn every_claude_chat_is_claudes_and_another_teammates_follow_a_rename() {
        let w = who();
        for ai in [json!({}), json!({ "ai": "claude:default" }), json!({ "ai": "claude:b" }), json!({ "ai": "claude:gone" }), json!({ "ai": "claude" })] {
            assert_eq!(face_of(&o(ai.clone()), Some(&w)), "claude", "{ai}");
        }
        assert_eq!(face_of(&o(json!({ "ai": "grok" })), Some(&w)), "grok");
        let t = talk(&o(json!({ "teammate": "qa", "teammateAt": "2026-12-01T00:00:00.000Z" })), Some(&w));
        assert_eq!((t.face.as_str(), t.ai, t.name.as_str(), t.gone), ("teammate:rex", "claude", "Rex", None));
        assert_eq!(talk(&o(json!({ "teammate": "dev" })), Some(&w)).ai, "codex");
        assert_eq!((face_now("claude:b", Some(&w)), face_now("teammate:qa", Some(&w)), face_now("codex", None)), ("claude".into(), "teammate:rex".into(), "codex".into()));
    }

    #[test]
    fn a_deleted_teammates_chat_is_its_ais() {
        let w = who();
        let t = talk(&o(json!({ "teammate": "old", "teammateLabel": "Old one", "ai": "codex" })), Some(&w));
        assert_eq!((t.face.as_str(), t.ai, t.gone.as_deref()), ("codex", "codex", Some("Old one")));
        let t = talk(&o(json!({ "teammate": "old" })), Some(&w));
        assert_eq!((t.face.as_str(), t.name.as_str(), t.gone.as_deref()), ("claude", "Momo", Some("old")));
    }

    #[test]
    fn a_new_chat_saves_what_an_older_version_can_read() {
        let (w, l) = (who(), list(true));
        let f = |id: &str| fields_for(id, Some(&w), &l, "now").map(Value::Object);
        assert_eq!(f("claude"), Some(json!({})));
        assert_eq!(f("claude:b"), Some(json!({})), "an older page's id: the account isn't saved");
        assert_eq!(f("codex"), Some(json!({ "ai": "codex" })));
        assert_eq!(f("teammate:dev"), Some(json!({ "ai": "codex", "teammate": "dev", "teammateAt": "now", "teammateLabel": "Dev" })));
        assert_eq!(f("teammate:claude"), Some(json!({})), "an AI's own teammate is that AI");
        for bad in ["claude:z", "claude:../b", "openai", "", "teammate:nobody", "teammate:main"] {
            assert_eq!(f(bad), None, "{bad}");
        }
    }

    fn clock(_: f64) -> String {
        "17:00".into()
    }

    #[test]
    fn the_account_is_the_one_in_use_then_the_next_with_usage_left() {
        let d = tempfile::tempdir().unwrap();
        let now = 1_000_000.0;
        let t = talk(&Map::new(), Some(&who()));
        let pick = |l: &Accounts, out: &[&str], gone: &[&str]| {
            let mut l = l.clone();
            for (i, a) in out.iter().enumerate() {
                l.out.insert(a.to_string(), now + 3_600_000.0 * (i as f64 + 1.0));
            }
            pick_account(&t, &l, d.path(), now, &|a| !gone.contains(&a), &clock)
        };
        assert_eq!(pick(&list(true), &[], &[]).unwrap(), "b");
        assert_eq!(pick(&list(true), &["b"], &[]).unwrap(), "c");
        assert_eq!(pick(&list(true), &["b"], &["c"]).unwrap(), "default");
        // All out: the first one back.
        let v = pick(&list(true), &["c", "b", "default"], &[]).unwrap_err();
        assert_eq!(v, json!({ "error": "Momo is resting: every Claude account is out of usage until 17:00.", "code": "account-out", "ai": "claude", "until": ckanban_core::time::iso(now + 3_600_000.0), "offer": null }));
        let v = pick(&list(true), &["b"], &["c", "default"]).unwrap_err();
        assert_eq!(v["error"], "Momo is resting: Claude account B is out of usage until 17:00.");
        let v = pick(&list(true), &[], &["b", "c", "default"]).unwrap_err();
        assert_eq!((v["code"].as_str(), v["error"].as_str()), (Some("account-signed-out"), Some("Momo is signed out.")));
        // Switch by itself off: only the one in use.
        assert_eq!(pick(&list(false), &[], &[]).unwrap(), "b");
        let v = pick(&list(false), &["b"], &[]).unwrap_err();
        assert_eq!(v["error"], "Momo is resting: Claude account B is out of usage until 17:00. \"Switch by itself\" is off, so pick another account in the usage panel to carry on now.");
        // One account only: no letter.
        let v = pick(&Accounts::default(), &["default"], &[]).unwrap_err();
        assert_eq!(v["error"], "Momo is resting: it is out of usage until 17:00.");
    }

    #[test]
    fn a_pinned_teammate_stays_on_its_account() {
        let d = tempfile::tempdir().unwrap();
        let now = 1_000_000.0;
        let t = talk(&o(json!({ "teammate": "rex" })), Some(&who()));
        let mut l = list(true);
        let pick = |t: &Talk, l: &Accounts| pick_account(t, l, d.path(), now, &|_| true, &clock);
        assert_eq!(pick(&t, &l).unwrap(), "c");
        l.out.insert("c".into(), now + 1.0);
        assert_eq!(pick(&t, &l).unwrap_err()["error"], "Rex is resting: Claude account C is out of usage until 17:00. Rex works on that account only.");
        // Its account was removed: any.
        l.list.retain(|a| a.id != "c");
        assert_eq!(pick(&t, &l).unwrap(), "b");
    }

    #[test]
    fn the_swap_line_names_both_accounts() {
        assert_eq!(swap_line(&list(true), "default", "b", Some(1.0), &clock), "Claude account A is out of usage until 17:00. The chat goes on with Claude account B.");
        assert_eq!(swap_line(&list(true), "b", "default", None, &clock), "The chat goes on with Claude account A.");
    }
}
