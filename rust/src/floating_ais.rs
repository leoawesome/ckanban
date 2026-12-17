//! `GET`/`PUT /api/floating-ais?profile=<board>`: who can float as a chat on that board, with the user's choice
//! (`ckanban_core::floating_ais`, `floating-ais.json`: one choice for every board). First the AIs on this Mac, each as
//! its own teammate (one Claude for every account), then the board's other teammates by name, off until switched on.
//! Without a board only the AIs. Nothing is probed on a request: whether each AI is installed and signed in comes from
//! `/api/providers`' kept probe (`Catalog`), each Claude account's sign-in from the board's background check
//! (`ClaudeLogin`), who can work now from memory (`Team::work`), and the accounts and teammates from small files.

use std::path::Path;
use std::sync::Arc;

use ckanban_board::provider::catalog::Catalog;
use ckanban_board::provider::{CLAUDE, provider_name};
use ckanban_board::team::people::{does, label};
use ckanban_board::team::presets::{MAIN_PRESET, ai_of};
use ckanban_board::team::who::Who;
use ckanban_board::team::{Team, ai_rows::runs_on};
use ckanban_core::claude_accounts::Accounts;
use ckanban_core::floating_ais::{Choice, Here, OTHER_AIS, claude_id, teammate_id};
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

/// Whether Claude is signed in on an account this teammate may use: yes on any, no only when none is.
fn claude_signed_in(accounts: &Accounts, pin: Option<&str>, login: &dyn Fn(&str) -> Option<bool>) -> Value {
    let all: Vec<Option<bool>> = accounts.list.iter().filter(|a| pin.is_none_or(|p| a.id == p)).map(|a| login(&a.id)).collect();
    if all.contains(&Some(true)) {
        json!(true)
    } else if all.contains(&None) {
        Value::Null
    } else {
        json!(false)
    }
}

/// The list from what the board keeps. `kept`: the AIs' probe. Blocking (small files).
fn faces(team: &Team, slug: Option<&str>, kept: &[Value], login: &dyn Fn(&str) -> Option<bool>, root: &Path) -> Faces {
    let accounts = Accounts::load(root);
    let who = slug.filter(|s| team.has_board(s)).map(|s| team.who(s));
    let entry = |ai: &str| kept.iter().find(|e| e.get("id").and_then(Value::as_str) == Some(ai));
    let installed = |ai: &str| entry(ai).is_some_and(|e| e.get("installed") == Some(&Value::Bool(true)));
    let one = |id: String, ai: &str, row: Option<&Map<String, Value>>| {
        let pin = row.and_then(|r| text(r, "account")).filter(|a| ai == CLAUDE && accounts.get(a).is_some());
        let work = team.work(ai, pin);
        let signed_in = if ai == CLAUDE { claude_signed_in(&accounts, pin, login) } else { entry(ai).and_then(|e| e.get("signedIn")).cloned().unwrap_or(Value::Null) };
        json!({
            "id": id,
            "kind": ai,
            "teammate": row.and_then(|r| text(r, "name")),
            "name": row.map_or_else(|| provider_name(ai).to_string(), label),
            "does": row.map(does),
            "account": pin,
            "letter": pin.and_then(|a| accounts.get(a)).map(|a| a.name.clone()),
            "installed": installed(ai),
            "signedIn": signed_in,
            "canWork": work.can,
            "restsTill": work.rests_till,
            "why": work.why,
        })
    };
    let ais = std::iter::once(CLAUDE).chain(OTHER_AIS).filter(|ai| installed(ai));
    let mut list: Vec<Value> = ais.map(|ai| one(ai.to_string(), ai, who.as_ref().and_then(|w| w.of_ai(ai)))).collect();
    if let Some(w) = &who {
        let infos = team.ais();
        let mut rows: Vec<_> = w.rows.iter().filter(|r| ai_of(r).is_none() && text(r, "name").is_some_and(|n| n != MAIN_PRESET)).map(|r| runs_on(r, &infos)).collect();
        rows.sort_by(|a, b| text(a, "name").cmp(&text(b, "name")));
        list.extend(rows.iter().map(|r| one(teammate_id(text(r, "name").unwrap_or("")), text(r, "provider").unwrap_or(CLAUDE), Some(r))));
    }
    let listed = list.iter().filter_map(|a| a.get("id").and_then(Value::as_str)).map(str::to_string).collect();
    Faces { list, here: Here { listed, accounts: accounts.list.iter().map(|a| claude_id(&a.id)).collect() }, who }
}

/// `faces` for board `slug` (None: the AIs alone). Waits only for the board's first probe after a start.
pub async fn of_board(catalog: &Arc<Catalog>, team: &Arc<Team>, root: &Path, slug: Option<String>) -> Faces {
    let kept = match catalog.kept() {
        Some(k) => k,
        None => catalog.probed().await.unwrap_or_default(),
    };
    let (c, t, r) = (catalog.clone(), team.clone(), root.to_path_buf());
    let login = move |id: &str| c.claude_login().and_then(|l| l.account_signed_in(id));
    tokio::task::spawn_blocking(move || faces(&t, slug.as_deref(), &kept, &login, &r)).await.unwrap_or_default()
}

impl Faces {
    /// The name a saved teammate has now, when it was renamed since.
    pub fn renamed(&self, name: &str) -> Option<String> {
        self.who.as_ref()?.named(name, "").and_then(|r| text(r, "name")).filter(|n| *n != name).map(str::to_string)
    }

    /// The answer: `{ais}` in the user's order, each with `floating`.
    pub fn answer(self, choice: Choice) -> Value {
        let choice = choice.renamed(|n| self.renamed(n));
        json!({ "ais": choice.arrange(self.list, &self.here.accounts) })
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
        let (d, t) = team(
            json!([
                { "name": "claude", "prompt": "x", "label": "Momo", "provider": "claude", "aiOf": "claude" },
                { "name": "rex", "prompt": "Reviews code.", "provider": "claude", "account": "b", "renamedFrom": [{ "name": "qa", "at": "2026-12-10T00:00:00.000Z" }] },
            ]),
            json!({ "accounts": [{ "id": "default", "name": "A" }, { "id": "b", "name": "B" }], "active": "default" }),
        );
        let kept = [json!({ "id": "claude", "installed": true }), json!({ "id": "codex", "installed": true, "signedIn": false }), json!({ "id": "gemini", "installed": false })];
        let login = |id: &str| Some(id == "b");
        let f = faces(&t, Some("kb"), &kept, &login, d.path());
        assert_eq!(f.here.listed, ["claude", "codex", "teammate:rex"]);
        assert_eq!(f.here.accounts, ["claude:default", "claude:b"]);
        // An older version's file: A off, B on, and Codex first. A teammate switched on before it was renamed.
        let old = Choice::from_json(&json!({ "off": ["claude:default"], "on": ["teammate:qa"], "order": ["codex", "claude:b"] }));
        let v = f.answer(old);
        let short: Vec<Value> = v["ais"].as_array().unwrap().iter().map(|a| json!([a["id"], a["kind"], a["name"], a["account"], a["letter"], a["signedIn"], a["floating"]])).collect();
        assert_eq!(short, [
            json!(["codex", "codex", "Codex", null, null, false, true]),
            json!(["claude", "claude", "Momo", null, null, true, true]),
            json!(["teammate:rex", "claude", "Rex", "b", "B", true, true]),
        ]);
        // No board: the AIs alone.
        assert_eq!(faces(&t, None, &kept, &login, d.path()).here.listed, ["claude", "codex"]);
    }
}
