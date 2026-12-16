//! A quick chat's AI (`ai` on the chat, the floating AI chats): `claude:<account id>` (one per Claude account,
//! `ckanban_core::claude_accounts`), `codex`, `gemini` or `grok`. A chat with no `ai` (every chat made before it)
//! counts as the first Claude account in the list, which is always A (`claude:default`), so listing needs no file read.
//! Front desk chats keep their own rule (the board's front desk pick, `service::chat_ai`) whatever `ai` says.
//!
//! A Claude chat runs on its own account (`RunSetup::account`), never the one new runs use. Before a reply starts on
//! an account that is out of usage or signed out, the chat refuses with plain words and an offer of another account
//! (`blocked`), so the page can show "Continue on A".

use std::path::Path;

use ckanban_core::claude_accounts::{self as accounts, Accounts};
use ckanban_core::floating_ais::{OTHER_AIS, claude_account, claude_id};
use serde_json::{Map, Value, json};

use crate::provider::CLAUDE;

#[derive(Clone, Debug, PartialEq)]
pub enum ChatAi {
    /// A Claude account (its id).
    Claude(String),
    /// Codex, Gemini or Grok.
    Other(&'static str),
}

impl ChatAi {
    /// The provider id its runs use.
    pub fn provider(&self) -> &'static str {
        match self {
            ChatAi::Claude(_) => CLAUDE,
            ChatAi::Other(k) => k,
        }
    }
}

/// The AI id of a chat with no `ai`: the first Claude account (A is always first).
pub fn default_id() -> String {
    claude_id(accounts::DEFAULT_ID)
}

/// The AI id a chat counts as, for listing and running.
pub fn chat_ai_id(c: &Map<String, Value>) -> String {
    c.get("ai").and_then(Value::as_str).filter(|s| !s.is_empty()).map_or_else(default_id, str::to_string)
}

/// An AI id the board knows now: one of the other AIs, or a Claude account on the list. None for anything else.
pub fn parse(id: &str, list: &Accounts) -> Option<ChatAi> {
    if let Some(k) = OTHER_AIS.iter().find(|k| **k == id) {
        return Some(ChatAi::Other(k));
    }
    let a = claude_account(id)?;
    list.get(a).map(|a| ChatAi::Claude(a.id.clone()))
}

/// "Claude B".
pub fn claude_name(list: &Accounts, id: &str) -> String {
    format!("Claude {}", list.get(id).map_or_else(|| id.to_uppercase(), |a| a.name.clone()))
}

/// Why a Claude chat on account `id` can't start a reply now, as the 409 answer's body: `error` in plain words, `code`
/// (`account-out`, `account-signed-out`, `account-gone`), `ai`, `until` (when it resets, ISO, for `account-out`) and
/// `offer`: another account with usage left that is signed in (`{ai, account, letter, name}`), or null. None: it can
/// run. `signed_in`: what the board last saw for an account. `clock`: a time as the user reads it ("17:00").
/// Blocking (a few small files).
pub fn blocked(list: &Accounts, root: &Path, id: &str, now: f64, signed_in: &dyn Fn(&str) -> bool, clock: &dyn Fn(f64) -> String) -> Option<Value> {
    let ai = claude_id(id);
    let (code, error, until) = if list.get(id).is_none() {
        ("account-gone", format!("Claude {} isn't on this Mac anymore.", id.to_uppercase()), None)
    } else if list.is_out(root, id, now) {
        let until = list.out.get(id).copied().filter(|r| *r > now).into_iter().chain(accounts::full_until(root, id, now)).reduce(f64::max);
        let name = claude_name(list, id);
        let error = match until {
            Some(u) => format!("{name} is out of usage until {}.", clock(u)),
            None => format!("{name} is out of usage."),
        };
        ("account-out", error, until)
    } else if !signed_in(id) {
        ("account-signed-out", format!("{} is signed out.", claude_name(list, id)), None)
    } else {
        return None;
    };
    // The account new runs use first, then the list's order.
    let offer = std::iter::once(list.active.as_str())
        .chain(list.list.iter().map(|a| a.id.as_str()))
        .filter(|a| *a != id)
        .find(|a| list.get(a).is_some() && !list.is_out(root, a, now) && signed_in(a))
        .and_then(|a| list.get(a))
        .map(|a| json!({ "ai": claude_id(&a.id), "account": a.id, "letter": a.name, "name": format!("Claude {}", a.name) }));
    Some(json!({
        "error": error,
        "code": code,
        "ai": ai,
        "until": until.map(|u| Value::String(ckanban_core::time::iso(u))).unwrap_or(Value::Null),
        "offer": offer.unwrap_or(Value::Null),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list() -> Accounts {
        Accounts::from_json(&json!({ "accounts": [{ "id": "default", "name": "A" }, { "id": "b", "name": "B" }, { "id": "c", "name": "C" }], "active": "c" }))
    }

    #[test]
    fn ids_parse_against_the_list() {
        let l = list();
        assert_eq!(parse("claude:b", &l), Some(ChatAi::Claude("b".into())));
        assert_eq!(parse("claude:default", &l), Some(ChatAi::Claude("default".into())));
        assert_eq!(parse("codex", &l), Some(ChatAi::Other("codex")));
        for bad in ["claude:z", "claude", "claude:../b", "openai", "", "Claude:b"] {
            assert_eq!(parse(bad, &l), None, "{bad}");
        }
        assert_eq!(chat_ai_id(&Map::new()), "claude:default");
        assert_eq!(chat_ai_id(json!({ "ai": "grok" }).as_object().unwrap()), "grok");
    }

    #[test]
    fn an_account_out_or_signed_out_is_refused_with_an_offer() {
        let d = tempfile::tempdir().unwrap();
        let now = 1_000_000.0;
        let mut l = list();
        l.out.insert("b".into(), now + 3_600_000.0);
        let clock = |_: f64| "17:00".to_string();
        let yes = |_: &str| true;
        let v = blocked(&l, d.path(), "b", now, &yes, &clock).unwrap();
        assert_eq!(v["error"], "Claude B is out of usage until 17:00.");
        assert_eq!(v["code"], "account-out");
        assert_eq!(v["ai"], "claude:b");
        // The account new runs use (C) is offered first.
        assert_eq!(v["offer"], json!({ "ai": "claude:c", "account": "c", "letter": "C", "name": "Claude C" }));
        assert!(v["until"].is_string());
        // C signed out: A is offered.
        let not_c = |a: &str| a != "c";
        let v = blocked(&l, d.path(), "b", now, &not_c, &clock).unwrap();
        assert_eq!(v["offer"]["ai"], "claude:default");
        let v = blocked(&l, d.path(), "c", now, &not_c, &clock).unwrap();
        assert_eq!((v["code"].as_str(), v["error"].as_str()), (Some("account-signed-out"), Some("Claude C is signed out.")));
        assert_eq!(v["offer"]["ai"], "claude:default", "B is out, so A");
        // Nothing left: no offer.
        let no = |_: &str| false;
        assert_eq!(blocked(&l, d.path(), "default", now, &no, &clock).unwrap()["offer"], Value::Null);
        assert!(blocked(&l, d.path(), "default", now, &yes, &clock).is_none());
        assert_eq!(blocked(&l, d.path(), "z", now, &yes, &clock).unwrap()["code"], "account-gone");
    }
}
