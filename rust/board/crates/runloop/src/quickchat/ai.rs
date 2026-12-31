//! Quick chats belong to a permanent teammate ID. Saved settings describe the
//! original session. Resolve today's profile for every reply. Only an explicit
//! registry rollback uses the pre-ID routing rules below.

use ckanban_core::floating_ais::{OTHER_AIS, is_claude, teammate_id, teammate_of};
use serde_json::{Map, Value, json};

use crate::provider::{CLAUDE, provider_name};
use crate::team::people::label;
use crate::team::presets::{MAIN_PRESET, ai_of};
use crate::team::who::Who;
use std::sync::Arc;

/// A missing or incomplete registry during startup is not an opt-in to
/// pre-ID routing. Only a published, explicitly disabled index enables it.
pub fn roster(team: &crate::team::Team, slug: Option<&str>) -> Arc<Who> {
    let w = slug.map(|slug| team.who(slug)).unwrap_or_default();
    if w.personal || matches!(crate::team::bots::Store::new(&team.data_dir().root).status(), Ok((_, false))) {
        return w;
    }
    let mut empty = Who::new(vec![], None, None);
    empty.personal = true;
    Arc::new(empty)
}

/// Who a chat is with.
#[derive(Clone, Debug, PartialEq)]
pub struct Talk {
    /// The permanent face ID, empty for unlinked history.
    pub face: String,
    /// The AI its replies run on.
    pub ai: &'static str,
    /// The current board profile, absent for an unavailable owner.
    pub row: Option<Map<String, Value>>,
    /// Its plain name ("Claude", "QA lead").
    pub name: String,
    /// The deleted teammate the chat was with.
    pub gone: Option<String>,
}

impl Talk {
    pub(crate) fn missing_owner(&self) -> bool {
        // The rollback format uses bare agent faces for deleted handles.
        self.gone.is_some() && (self.face.is_empty() || self.face.starts_with(ckanban_core::floating_ais::TEAMMATE_PREFIX))
    }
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

/// No matching by handle, label, current provider or board default. Older
/// software-only records have an owner only through an immutable upgrade link.
fn owner<'a>(c: &'a Map<String, Value>, w: &'a Who) -> Option<&'a str> {
    if let Some(id) = text(c, "botId") {
        return Some(id);
    }
    if let Some(saved) = c.get("botSeat").filter(|v| !v.is_null()) {
        let seat = saved.as_object()?;
        let id = text(seat, "botId").or_else(|| text(seat, "name"))?;
        return text(c, "teammate").is_none_or(|n| n == id).then_some(id);
    }
    let origin = if let Some(name) = text(c, "teammate") {
        if w.choice(name).is_some() { return Some(name); }
        let Some(row) = mate(c, Some(w)) else { return Some(name) };
        let Some(ai) = ai_of(row) else { return text(w.owner_row(row)?, "name") };
        ai
    } else {
        // Missing ai historically meant Claude. provider only describes the
        // current session and can change after an agent switch.
        let ai = text(c, "ai").unwrap_or(CLAUDE);
        if is_claude(ai) { CLAUDE } else { ai }
    };
    w.origins.get(origin).map(String::as_str)
}

fn missing_name(c: &Map<String, Value>) -> String {
    text(c, "teammateLabel").or_else(|| text(c, "teammate")).unwrap_or("Unavailable teammate").to_string()
}

/// The face chat `c` shows under. Reads nothing: asked for every chat of a list.
pub fn face_of(c: &Map<String, Value>, who: Option<&Who>) -> String {
    if let Some(w) = who.filter(|w| w.personal) {
        return owner(c, w).map(teammate_id).unwrap_or_default();
    }
    match mate(c, who) {
        Some(r) => ai_of(r).map_or_else(|| teammate_id(text(r, "name").unwrap_or("")), str::to_string),
        None => ai_kind(text(c, "ai")).to_string(),
    }
}

/// The face an asked id means now: any Claude account's is Claude's, and a renamed teammate's its new one.
pub fn face_now(id: &str, who: Option<&Who>) -> String {
    if who.is_some_and(|w| w.personal) { return id.to_owned(); }
    if is_claude(id) {
        return CLAUDE.into();
    }
    let row = teammate_of(id).and_then(|n| who?.named(n, ""));
    row.and_then(|r| text(r, "name")).map_or_else(|| id.to_string(), teammate_id)
}

/// The plain name of the deleted teammate chat `c` was with.
pub fn gone_of(c: &Map<String, Value>, who: Option<&Who>) -> Option<String> {
    if let Some(w) = who.filter(|w| w.personal) {
        let id = owner(c, w);
        return id.and_then(|id| w.choice(id)).is_none().then(|| id.and_then(|id| w.known(id)).map_or_else(|| missing_name(c), label));
    }
    let name = text(c, "teammate").filter(|_| mate(c, who).is_none())?;
    Some(text(c, "teammateLabel").unwrap_or(name).to_string())
}

/// Who chat `c` is with.
pub fn talk(c: &Map<String, Value>, who: Option<&Who>) -> Talk {
    if let Some(w) = who.filter(|w| w.personal) {
        let id = owner(c, w);
        let face = id.map(teammate_id).unwrap_or_default();
        if let Some(row) = id.and_then(|id| w.choice(id))
            && let Some(ai) = text(row, "provider").and_then(crate::provider::choice::ai_id)
        {
            return Talk { face, ai, row: Some(row.clone()), name: label(row), gone: None };
        }
        let name = id.and_then(|id| w.known(id)).map(label).unwrap_or_else(|| missing_name(c));
        return Talk { face, ai: ai_kind(text(c, "ai")), row: None, name: name.clone(), gone: Some(name) };
    }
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
    fn original_face_uses_current_settings_without_capturing_a_namesake() {
        let mut w = who();
        w.personal = true;
        w.archive = std::mem::take(&mut w.rows);
        w.origins.insert("claude".into(), "original".into());
        w.rows.push(o(json!({"name":"original","provider":"codex"})));
        w.rows.push(o(json!({"name":"other","handle":"rex","provider":"claude"})));
        for chat in [json!({}), json!({"provider":"codex"}), json!({"ai":"claude:b"}), json!({"teammate":"claude"})] {
            let c = o(chat);
            assert_eq!(face_of(&c, Some(&w)), "teammate:original");
            let t = talk(&c, Some(&w));
            assert_eq!(t.ai, "codex");
            assert_eq!(t.name, "Original");
        }
        assert_eq!(face_of(&o(json!({"teammate":"rex"})), Some(&w)), "teammate:rex");
        assert!(fields_for("claude", Some(&w), "now").is_none());
        assert_eq!(fields_for("teammate:original", Some(&w), "now").unwrap()["ai"], "codex");
    }

    /// A chat from an older version with a teammate the upgrade gave a permanent ID goes on with that one, never with
    /// another board's of the same name.
    #[test]
    fn an_old_chat_goes_on_with_the_teammate_the_upgrade_brought() {
        let d = tempfile::tempdir().unwrap();
        let save = |f: &str, v: Value| {
            let p = d.path().join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, v.to_string()).unwrap();
        };
        for b in ["blue", "red"] {
            save(&format!("profiles/{b}/profile.json"), json!({ "name": b, "slug": b, "path": "/tmp/x", "createdAt": "2026-11-01T00:00:00.000Z" }));
            save(&format!("profiles/{b}/huddle-presets.json"), json!([{ "name": "eve", "label": b, "prompt": "x", "provider": "claude" }]));
        }
        crate::team::bots::Store::new(d.path()).initialize().unwrap();
        let team = crate::team::Team::new(d.path());
        for b in ["blue", "red"] {
            let w = team.who(b);
            let t = talk(&o(json!({ "teammate": "eve", "teammateAt": "2026-12-01T00:00:00.000Z" })), Some(&w));
            assert!(t.gone.is_none() && t.name.to_lowercase().starts_with(b), "{b}: {t:?}");
            assert_eq!(t.face, teammate_id(t.row.unwrap()["name"].as_str().unwrap()));
        }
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


    #[test]
    fn saved_seat_tracks_current_identity_and_never_runs_a_missing_owner() {
        let mut w = Who::new(vec![], None, None);
        w.personal = true;
        w.rows.push(o(json!({"name":"one","label":"New","provider":"codex"})));
        w.rows.push(o(json!({"name":"two","label":"Old","provider":"claude"})));
        let c = o(json!({"teammate":"one","botSeat":{"name":"one","label":"Old","provider":"claude"}}));
        let t = talk(&c, Some(&w));
        assert_eq!((t.face.as_str(), t.ai, t.name.as_str()), ("teammate:one","codex","New"));
        w.archive.push(w.rows.remove(0));
        for chat in [c, o(json!({"ai":"grok"})), o(json!({"teammate":"gone"}))] {
            let t = talk(&chat, Some(&w));
            assert!(t.gone.is_some() && t.row.is_none());
            assert_ne!(t.face, "teammate:two");
        }
    }
}
