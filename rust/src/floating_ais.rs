//! `GET`/`PUT /api/floating-ais?profile=<board>`: who can float as a chat on that board, with the user's choice
//! (`ckanban_core::floating_ais`, `floating-ais.json`: one choice for every board). Permanent IDs only on upgraded boards.
//! The pre-ID list remains available for explicit registry rollback.
//! Availability comes from the kept provider probe and the board’s sign-in checks.

#[cfg(test)]
use std::path::Path;
use std::sync::Arc;

use ckanban_board::provider::catalog::Catalog;
use ckanban_board::provider::{CLAUDE, provider_name};
use ckanban_board::team::people::{does, label};
use ckanban_board::team::presets::{MAIN_PRESET, ai_of};
use ckanban_board::team::who::Who;
use ckanban_board::team::{Team, ai_rows::runs_on};
use ckanban_core::floating_ais::{Choice, Here, OTHER_AIS, teammate_id};
use serde_json::{Map, Value, json};

/// Who can float, in the default order and without the user's choice.
#[derive(Default)]
pub struct Faces {
    pub list: Vec<Value>,
    pub here: Here,
    who: Option<Arc<Who>>,
}

fn text<'a>(m: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// The list from what the board keeps. `kept`: the AIs' probe. Blocking (small files).
fn faces(team: &Team, slug: Option<&str>, kept: &[Value], login: Option<bool>) -> Faces {
    let board = slug.filter(|s| team.has_board(s));
    let roster = ckanban_board::quickchat::ai::roster(team, board);
    let personal = roster.personal;
    let who = board.map(|_| roster);
    let entry = |ai: &str| kept.iter().find(|e| e.get("id").and_then(Value::as_str) == Some(ai));
    let installed = |ai: &str| entry(ai).is_some_and(|e| e.get("installed") == Some(&Value::Bool(true)));
    let one = |id: String, ai: &str, row: Option<&Map<String, Value>>| {
        let work = team.work(ai);
        let signed_in = if ai == CLAUDE { json!(login) } else { entry(ai).and_then(|e| e.get("signedIn")).cloned().unwrap_or(Value::Null) };
        json!({
            "id": id,
            "kind": ai,
            "teammate": row.and_then(|r| text(r, "name")),
            "name": row.map_or_else(|| provider_name(ai).to_string(), label),
            "does": row.map(does),
            "installed": installed(ai),
            "signedIn": signed_in,
            "canWork": work.can,
            "restsTill": work.rests_till,
            "why": work.why,
        })
    };
    let ais = std::iter::once(CLAUDE).chain(OTHER_AIS).filter(|ai| installed(ai));
    let mut list: Vec<Value> = ais.filter(|_| !personal).map(|ai| one(ai.to_string(), ai, who.as_ref().and_then(|w| w.of_ai(ai)))).collect();
    if let Some(w) = &who {
        let infos = team.ais();
        let mut rows: Vec<_> = w.rows.iter().filter(|r| ai_of(r).is_none() && text(r, "name").is_some_and(|n| n != MAIN_PRESET)).map(|r| runs_on(r, &infos)).collect();
        rows.sort_by(|a, b| text(a, "name").cmp(&text(b, "name")));
        list.extend(rows.iter().map(|r| one(teammate_id(text(r, "name").unwrap_or("")), text(r, "provider").unwrap_or(CLAUDE), Some(r))));
    }
    let listed = list.iter().filter_map(|a| a.get("id").and_then(Value::as_str)).map(str::to_string).collect();
    Faces { list, here: Here { listed, personal }, who }
}

/// `faces` for board `slug` (None: empty on ID-based boards). Waits only for the board's first probe after a start.
pub async fn of_board(catalog: &Arc<Catalog>, team: &Arc<Team>, slug: Option<String>) -> Faces {
    let kept = match catalog.kept() {
        Some(k) => k,
        None => catalog.probed().await.unwrap_or_default(),
    };
    let t = team.clone();
    let login = catalog.claude_login().and_then(|l| l.signed_in());
    tokio::task::spawn_blocking(move || faces(&t, slug.as_deref(), &kept, login)).await.unwrap_or_default()
}

impl Faces {
    /// The name a saved teammate has now, when it was renamed since.
    pub fn renamed(&self, name: &str) -> Option<String> {
        self.who.as_ref()?.named(name, "").and_then(|r| text(r, "name")).filter(|n| *n != name).map(str::to_string)
    }

    /// Project the old defaults once. An explicit position for a saved bot means
    /// the chooser already saved it, even when the entire on list was cleared.
    pub fn choice(&self, mut choice: Choice) -> Choice {
        let Some(w) = self.who.as_ref().filter(|w| w.personal) else {
            return choice.renamed(|n| self.renamed(n));
        };
        for face in &self.here.listed {
            if choice.order.contains(face) {
                continue;
            }
            // Only immutable upgrade links can inherit an older software choice.
            let origin = w.origins.iter().find(|(_, id)| Some(id.as_str()) == ckanban_core::floating_ais::teammate_of(face)).map(|(ai, _)| ai);
            let at = origin.and_then(|ai| choice.order.iter().position(|x| x == ai || (ai == CLAUDE && ckanban_core::floating_ais::is_claude(x))));
            if !choice.off.contains(face) && !origin.is_some_and(|ai| choice.off.contains(ai)) && !choice.on.contains(face) {
                choice.on.push(face.clone());
            }
            choice.order.insert(at.unwrap_or(choice.order.len()), face.clone());
        }
        choice
    }

    /// The answer: `{ais}` in the user's order, each with `floating`.
    pub fn answer(self, choice: Choice) -> Value {
        let choice = self.choice(choice);
        json!({ "ais": choice.arrange(self.list) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(std::path::PathBuf);
    impl Dir {
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn team(rows: Value, accounts: Value) -> (Dir, Team) {
        let d = Dir(std::env::temp_dir().join(format!("ck-faces-{}", std::process::id())));
        let b = d.path().join("profiles/kb");
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(b.join("profile.json"), json!({ "slug": "kb", "name": "KB", "path": d.path() }).to_string()).unwrap();
        std::fs::write(d.path().join("huddle-presets.json"), rows.to_string()).unwrap();
        std::fs::write(d.path().join("teammates-moved.json"), json!({ "at": "x" }).to_string()).unwrap();
        std::fs::write(d.path().join("claude-accounts.json"), accounts.to_string()).unwrap();
        let t = Team::new(d.path());
        (d, t)
    }

    #[test]
    fn one_claude_for_every_account_then_the_other_teammates_off() {
        let (_d, t) = team(
            json!([
                { "name": "claude", "prompt": "x", "label": "Momo", "provider": "claude", "aiOf": "claude" },
                { "name": "rex", "prompt": "Reviews code.", "provider": "claude", "account": "b", "renamedFrom": [{ "name": "qa", "at": "2026-12-10T00:00:00.000Z" }] },
            ]),
            json!({ "accounts": [{ "id": "default", "name": "A" }, { "id": "b", "name": "B" }], "active": "default" }),
        );
        let kept = [json!({ "id": "claude", "installed": true }), json!({ "id": "codex", "installed": true, "signedIn": false }), json!({ "id": "gemini", "installed": false })];
        let login = Some(true);
        assert!(faces(&t, Some("kb"), &kept, login).list.is_empty(), "no software faces while waiting for the registry");
        let registry = _d.path().join("bots-v1/active");
        std::fs::create_dir_all(&registry).unwrap();
        std::fs::write(registry.join("index.json"), json!({"version":1,"revision":1,"enabled":false,"upgraded":false,"bots":[]}).to_string()).unwrap();
        let f = faces(&t, Some("kb"), &kept, login);
        assert_eq!(f.here.listed, ["claude", "codex", "teammate:rex"]);
        // An older version's file: A off, B on, and Codex first. A teammate switched on before it was renamed.
        let old = Choice::from_json(&json!({ "off": ["claude:default"], "on": ["teammate:qa"], "order": ["codex", "claude:b"] }));
        let v = f.answer(old);
        let short: Vec<Value> = v["ais"].as_array().unwrap().iter().map(|a| json!([a["id"], a["kind"], a["name"], a["account"], a["letter"], a["signedIn"], a["floating"]])).collect();
        assert_eq!(short, [
            json!(["codex", "codex", "Codex", null, null, false, true]),
            json!(["claude", "claude", "Momo", null, null, true, true]),
            json!(["teammate:rex", "claude", "Rex", null, null, true, true]),
        ]);
        // No board: the AIs alone.
        assert_eq!(faces(&t, None, &kept, login).here.listed, ["claude", "codex"]);
    }

    #[test]
    fn only_never_listed_teammates_float_by_default() {
        let mut w = Who::new(vec![], None, None);
        w.personal = true;
        let ids = ["teammate:editor", "teammate:reviewer", "teammate:grok"];
        let faces = Faces { who: Some(Arc::new(w)), here: Here { personal: true, listed: ids.map(String::from).to_vec() }, list: ids.map(|id| json!({"id": id})).to_vec() };
        let old = Choice::from_json(&json!({"order":["teammate:reviewer","teammate:editor"],"off":[]}));
        let choice = faces.choice(old);
        assert_eq!(choice.on, ["teammate:grok"]);
        let empty = choice.merged(&json!({"on":[]}), &faces.here).unwrap();
        assert_eq!(faces.answer(empty)["ais"], json!([
            {"id":"teammate:reviewer","floating":false},
            {"id":"teammate:editor","floating":false},
            {"id":"teammate:grok","floating":false}
        ]));
    }
}
