//! Who a quick chat is with.
//!
//! - A chat is with an AI's own teammate, or with another teammate of the board. Its face id (`Talk::face`) is
//!   `claude`, `codex`, `gemini`, `grok` or `teammate:<handle>`: the list, its filter and the floating faces use it.
//! - Saved on the chat: `teammate` (with `teammateAt`, so a rename is followed, and `teammateLabel`, its plain name)
//!   for another teammate, and `ai`, the AI it runs on (none: Claude). Chats made when each Claude account had its own
//!   face have `ai` `claude:<account id>`: they are Claude's like the rest, and their files stay as they are. An older
//!   version still reads every chat.
//! - A chat whose teammate was deleted is listed with, and carries on with, the AI it ran on; `gone` is the name it had.


use ckanban_core::floating_ais::{OTHER_AIS, is_claude, teammate_id, teammate_of};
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
fn mate<'a>(c: &'a Map<String, Value>, who: Option<&'a Who>) -> Option<&'a Map<String, Value>> {
    let since = text(c, "teammateAt").or_else(|| text(c, "createdAt")).unwrap_or("");
    c.get("botSeat").and_then(Value::as_object).or_else(|| who?.named(text(c, "teammate")?, since))
}

/// The face chat `c` shows under. Reads nothing: asked for every chat of a list.
pub fn face_of(c: &Map<String, Value>, who: Option<&Who>) -> String {
    // Project only the history filter. talk() still uses the saved seat or archived execution settings.
    if let Some(w) = who.filter(|w| w.personal) {
        let origin = if let Some(row) = mate(c, who) {
            let Some(ai) = ai_of(row) else { return teammate_id(text(row, "name").unwrap_or("")) };
            ai
        } else if let Some(name) = text(c, "teammate") {
            return teammate_id(name);
        } else {
            let id = text(c, "ai").unwrap_or(CLAUDE);
            if is_claude(id) { CLAUDE } else { id }
        };
        return w.origins.get(origin).map_or_else(|| origin.to_owned(), |id| teammate_id(id));
    }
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
pub fn fields_for(id: &str, who: Option<&Who>, now: &str) -> Option<Map<String, Value>> {
    let mut out = Map::new();
    if let Some(w) = who.filter(|w| w.personal) {
        let row = w.choice(teammate_of(id)?)?;
        let n = text(row, "name")?;
        out.insert("botSeat".into(), json!(row));
        out.insert("ai".into(), json!(row_ai(row)));
        out.insert("teammate".into(), json!(n));
        out.insert("teammateAt".into(), json!(now));
        out.insert("teammateLabel".into(), json!(label(row)));
        return Some(out);
    }
    if id == CLAUDE {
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
pub const TALK_FIELDS: [&str; 5] = ["botSeat", "ai", "teammate", "teammateAt", "teammateLabel"];

/// A blocked reply with the optional time its AI can run again.
pub fn block(face: &str, code: &str, error: String, until: Option<f64>) -> Value {
    json!({ "error": error, "code": code, "ai": face, "until": until.map(ckanban_core::time::iso), "offer": null })
}

/// "Momo is resting: Codex is out of usage until 17:00."
pub fn resting(name: &str, what: &str, until: Option<f64>, clock: &dyn Fn(f64) -> String) -> String {
    let till = until.map(|u| format!(" until {}", clock(u))).unwrap_or_default();
    format!("{name} is resting: {what} out of usage{till}.")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn o(v: Value) -> Map<String, Value> {
        v.as_object().cloned().unwrap()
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
    fn original_face_does_not_switch_execution_or_capture_a_namesake() {
        let mut w = who();
        w.personal = true;
        w.archive = std::mem::take(&mut w.rows);
        w.origins.insert("claude".into(), "original".into());
        w.rows.push(o(json!({"name":"original","provider":"codex"})));
        w.rows.push(o(json!({"name":"other","handle":"rex","provider":"claude"})));
        for chat in [json!({}), json!({"ai":"claude:b"}), json!({"teammate":"claude"})] {
            let c = o(chat);
            assert_eq!(face_of(&c, Some(&w)), "teammate:original");
            let t = talk(&c, Some(&w));
            assert_eq!(t.ai, CLAUDE);
            assert_eq!(t.name, "Momo");
        }
        assert_eq!(face_of(&o(json!({"teammate":"rex"})), Some(&w)), "teammate:rex");
        assert!(fields_for("claude", Some(&w), "now").is_none());
        assert_eq!(fields_for("teammate:original", Some(&w), "now").unwrap()["ai"], "codex");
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
        let w = who();
        let f = |id: &str| fields_for(id, Some(&w), "now").map(Value::Object);
        assert_eq!(f("claude"), Some(json!({})));
        assert_eq!(f("claude:b"), None);
        assert_eq!(f("codex"), Some(json!({ "ai": "codex" })));
        assert_eq!(f("teammate:dev"), Some(json!({ "ai": "codex", "teammate": "dev", "teammateAt": "now", "teammateLabel": "Dev" })));
        assert_eq!(f("teammate:claude"), Some(json!({})), "an AI's own teammate is that AI");
        for bad in ["claude:z", "claude:../b", "openai", "", "teammate:nobody", "teammate:main"] {
            assert_eq!(f(bad), None, "{bad}");
        }
    }

}
