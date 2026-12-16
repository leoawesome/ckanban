//! `GET`/`PUT /api/floating-ais`: every AI on this Mac that can float as a chat (each Claude account, Codex, Gemini,
//! Grok) with the user's choice (`ckanban_core::floating_ais`, `floating-ais.json`), app wide. Only installed AIs are
//! listed. Nothing is probed on a request: whether each AI is installed and signed in comes from `/api/providers`' kept
//! probe (`Catalog`), each Claude account's sign-in from the board's background check (`ClaudeLogin`), and the
//! accounts from the small `claude-accounts.json`.

use std::path::Path;
use std::sync::Arc;

use ckanban_board::provider::catalog::Catalog;
use ckanban_board::provider::{CLAUDE, provider_name};
use ckanban_core::claude_accounts::Accounts;
use ckanban_core::floating_ais::{Choice, OTHER_AIS, claude_id};
use serde_json::{Value, json};

/// The AIs on this Mac in the default order (Claude accounts in their list order, then codex, gemini, grok), without
/// the user's choice. Waits only for the board's first probe after a start.
pub async fn on_this_mac(catalog: &Arc<Catalog>, root: &Path) -> Vec<Value> {
    let kept = match catalog.kept() {
        Some(k) => k,
        None => catalog.probed().await.unwrap_or_default(),
    };
    let entry = |id: &str| kept.iter().find(|e| e.get("id").and_then(Value::as_str) == Some(id)).cloned();
    let installed = |e: &Option<Value>| e.as_ref().is_some_and(|e| e.get("installed") == Some(&Value::Bool(true)));
    let mut out = Vec::new();
    if installed(&entry(CLAUDE)) {
        let r = root.to_path_buf();
        let list = tokio::task::spawn_blocking(move || Accounts::load(&r)).await.unwrap_or_default();
        let login = catalog.claude_login();
        for a in &list.list {
            let signed_in = login.and_then(|l| l.account_signed_in(&a.id));
            out.push(json!({
                "id": claude_id(&a.id), "kind": CLAUDE, "name": format!("Claude {}", a.name), "account": a.id, "letter": a.name,
                "installed": true, "signedIn": signed_in,
            }));
        }
    }
    for id in OTHER_AIS {
        let e = entry(id);
        if !installed(&e) {
            continue;
        }
        let signed_in = e.as_ref().and_then(|e| e.get("signedIn")).cloned().unwrap_or(Value::Null);
        out.push(json!({ "id": id, "kind": id, "name": provider_name(id), "account": null, "letter": null, "installed": true, "signedIn": signed_in }));
    }
    out
}

/// The answer: `{ais}` in the user's order, each with `floating`.
pub fn answer(ais: Vec<Value>, choice: &Choice) -> Value {
    json!({ "ais": choice.arrange(ais) })
}

/// The ids of `ais`.
pub fn ids(ais: &[Value]) -> Vec<String> {
    ais.iter().filter_map(|a| a.get("id").and_then(Value::as_str)).map(str::to_string).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_answer_is_in_the_users_order() {
        let ais = vec![json!({ "id": "claude:default" }), json!({ "id": "codex" })];
        let c = Choice { off: vec!["claude:default".into()], order: vec!["codex".into()] };
        assert_eq!(answer(ais.clone(), &c), json!({ "ais": [{ "id": "codex", "floating": true }, { "id": "claude:default", "floating": false }] }));
        assert_eq!(ids(&ais), ["claude:default", "codex"]);
    }
}
