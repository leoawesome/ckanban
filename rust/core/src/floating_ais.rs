//! The floating AI chats the user wants (`floating-ais.json` at the data folder's root): the same on every board,
//! browser and phone. Only the user's changes are saved, so an AI or Claude account that is new on this Mac floats by
//! default with no step:
//! - `off`: ids of the AIs the user switched off;
//! - `order`: ids in the user's order (AIs not in it go after, in the default order).
//!
//! An AI id is `claude:<account id>` (one per Claude account, `claude_accounts`), `codex`, `gemini` or `grok`. Ids of
//! AIs that aren't on this Mac now stay in the file (an AI that comes back keeps its choice); the list leaves them out.
//! A small fixed-size file (at most `MAX_IDS` ids in each list), read whole.

use std::path::Path;

use serde_json::{Value, json};

use crate::datafile::{self, formats};

pub const FILE: &str = "floating-ais.json";
/// At most this many ids in each list (a few Claude accounts and three other AIs need far fewer).
pub const MAX_IDS: usize = 64;
/// The AIs other than Claude, in the default order.
pub const OTHER_AIS: [&str; 3] = ["codex", "gemini", "grok"];
/// The prefix of a Claude account's AI id.
pub const CLAUDE_PREFIX: &str = "claude:";

/// The AI id of Claude account `account`.
pub fn claude_id(account: &str) -> String {
    format!("{CLAUDE_PREFIX}{account}")
}

/// The account of a Claude AI id (`claude:b` -> `b`), when it is one in the shape account ids have.
pub fn claude_account(id: &str) -> Option<&str> {
    let a = id.strip_prefix(CLAUDE_PREFIX)?;
    (!a.is_empty() && a.len() <= 32 && a.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')).then_some(a)
}

/// An id in the shape of an AI id (the account need not be on the list).
pub fn valid_id(id: &str) -> bool {
    OTHER_AIS.contains(&id) || claude_account(id).is_some()
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Choice {
    pub off: Vec<String>,
    pub order: Vec<String>,
}

/// A saved list: well-formed ids only, once each, at most `MAX_IDS`.
fn clean(v: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for id in v.and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
        if valid_id(id) && !out.iter().any(|x| x == id) && out.len() < MAX_IDS {
            out.push(id.to_string());
        }
    }
    out
}

/// A list sent in a PUT: None when left out (or null); Err when it isn't a list of AI ids.
fn sent(body: &Value, key: &str) -> Result<Option<Vec<String>>, String> {
    let v = match body.get(key) {
        None | Some(Value::Null) => return Ok(None),
        Some(v) => v,
    };
    let Some(list) = v.as_array() else { return Err(format!("{key} must be a list of AI ids")) };
    if list.len() > MAX_IDS {
        return Err(format!("{key} can hold at most {MAX_IDS} ids"));
    }
    let mut out: Vec<String> = Vec::new();
    for x in list {
        let Some(id) = x.as_str().filter(|id| valid_id(id)) else {
            return Err(format!("{key} has an unknown AI id: {}", serde_json::to_string(x).unwrap_or_default()));
        };
        if !out.iter().any(|o| o == id) {
            out.push(id.to_string());
        }
    }
    Ok(Some(out))
}

impl Choice {
    pub fn from_json(v: &Value) -> Choice {
        Choice { off: clean(v.get("off")), order: clean(v.get("order")) }
    }

    pub fn to_json(&self) -> Value {
        json!({ "off": self.off, "order": self.order })
    }

    /// The saved choice; none saved (or unreadable): every AI floats, in the default order.
    pub fn load(root: &Path) -> Choice {
        datafile::read_json(&root.join(FILE)).ok().flatten().map(|v| Choice::from_json(&v)).unwrap_or_default()
    }

    /// Pretty, final newline, atomic. Blocking, short.
    pub fn save(&self, root: &Path) -> std::io::Result<()> {
        datafile::write_json(&root.join(FILE), &self.to_json(), formats::FLOATING_AIS)
    }

    /// The choice after a PUT `{off?, order?}` (a list left out stays as it is). `listed`: the AIs on this Mac now.
    /// Ids of AIs not listed now keep their saved choice: they stay off when they were, and stay in the order after
    /// the ids sent.
    pub fn merged(&self, body: &Value, listed: &[String]) -> Result<Choice, String> {
        if !body.is_object() {
            return Err("send {\"off\": [...], \"order\": [...]}".into());
        }
        let off = match sent(body, "off")? {
            None => self.off.clone(),
            Some(mut off) => {
                let kept: Vec<String> = self.off.iter().filter(|id| !listed.contains(id) && !off.contains(id)).cloned().collect();
                off.extend(kept);
                off.truncate(MAX_IDS);
                off
            }
        };
        let order = match sent(body, "order")? {
            None => self.order.clone(),
            Some(mut order) => {
                let kept: Vec<String> = self.order.iter().filter(|id| !order.contains(id)).cloned().collect();
                order.extend(kept);
                order.truncate(MAX_IDS);
                order
            }
        };
        Ok(Choice { off, order })
    }

    /// The AIs on this Mac (`ais`: each with an `id`, in the default order) in the user's order, each with `floating`.
    pub fn arrange(&self, ais: Vec<Value>) -> Vec<Value> {
        let n = self.order.len();
        let mut keyed: Vec<(usize, usize, Value)> = ais
            .into_iter()
            .enumerate()
            .map(|(i, mut a)| {
                let id = a.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                let at = self.order.iter().position(|x| *x == id).unwrap_or(n);
                a["floating"] = json!(!self.off.contains(&id));
                (at, i, a)
            })
            .collect();
        keyed.sort_by_key(|(at, i, _)| (*at, *i));
        keyed.into_iter().map(|(_, _, a)| a).collect()
    }
}

static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// A PUT of the user's choice (`Choice::merged`), saved: one at a time in this process, so two saves never lose one.
/// Err((400, why)) for bad input, Err((500, why)) when it can't be saved. Blocking, short.
pub fn put(root: &Path, body: &Value, listed: &[String]) -> Result<Choice, (u16, String)> {
    let _g = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let next = Choice::load(root).merged(body, listed).map_err(|e| (400, e))?;
    next.save(root).map_err(|e| (500, format!("Could not save the floating AIs: {e}")))?;
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(v: &[Value]) -> Vec<String> {
        v.iter().map(|a| format!("{}{}", a["id"].as_str().unwrap(), if a["floating"] == json!(false) { "-" } else { "" })).collect()
    }

    fn ai(id: &str) -> Value {
        json!({ "id": id })
    }

    #[test]
    fn ids_have_one_shape() {
        for ok in ["claude:default", "claude:b", "codex", "gemini", "grok", "claude:a-1_x"] {
            assert!(valid_id(ok), "{ok}");
        }
        for bad in ["claude", "claude:", "claude:../x", "claude:a/b", "claude:B c", "openai", "Codex", "", &format!("claude:{}", "a".repeat(33))] {
            assert!(!valid_id(bad), "{bad}");
        }
        assert_eq!(claude_account("claude:b"), Some("b"));
        assert_eq!(claude_account("codex"), None);
    }

    #[test]
    fn nothing_saved_floats_everything_in_the_default_order() {
        let c = Choice::default();
        assert_eq!(ids(&c.arrange(vec![ai("claude:default"), ai("claude:b"), ai("codex")])), ["claude:default", "claude:b", "codex"]);
    }

    #[test]
    fn saved_order_first_then_new_ones_in_the_default_order() {
        let c = Choice { off: vec!["codex".into(), "claude:gone".into()], order: vec!["grok".into(), "claude:gone".into(), "claude:b".into()] };
        let got = c.arrange(vec![ai("claude:default"), ai("claude:b"), ai("claude:c"), ai("codex"), ai("grok")]);
        assert_eq!(ids(&got), ["grok", "claude:b", "claude:default", "claude:c", "codex-"]);
    }

    #[test]
    fn reading_drops_bad_ids_and_repeats() {
        let c = Choice::from_json(&json!({ "off": ["codex", "codex", "x", 3, "claude:../a"], "order": "grok", "more": 1 }));
        assert_eq!(c, Choice { off: vec!["codex".into()], order: vec![] });
    }

    #[test]
    fn a_put_keeps_the_choice_of_ais_not_here_now() {
        let saved = Choice { off: vec!["claude:c".into(), "gemini".into()], order: vec!["claude:c".into(), "codex".into()] };
        let listed: Vec<String> = ["claude:default", "codex", "gemini"].map(String::from).to_vec();
        let next = saved.merged(&json!({ "off": ["codex"], "order": ["gemini", "codex"] }), &listed).unwrap();
        // gemini is back on (it is listed and not in off); claude:c isn't here now and stays off, after the ids sent.
        assert_eq!(next.off, ["codex", "claude:c"]);
        assert_eq!(next.order, ["gemini", "codex", "claude:c"]);
        // A list left out stays.
        let next2 = next.merged(&json!({ "off": [] }), &listed).unwrap();
        assert_eq!(next2.off, ["claude:c"]);
        assert_eq!(next2.order, next.order);
    }

    #[test]
    fn a_put_with_bad_input_is_refused() {
        let c = Choice::default();
        for body in [json!([]), json!("x"), json!({ "off": "codex" }), json!({ "off": ["openai"] }), json!({ "order": [1] }), json!({ "off": ["claude:../../etc"] })] {
            assert!(c.merged(&body, &[]).is_err(), "{body}");
        }
        let many: Vec<String> = (0..=MAX_IDS).map(|i| format!("claude:a{i}")).collect();
        assert!(c.merged(&json!({ "order": many }), &[]).is_err());
    }

    #[test]
    fn saved_pretty_with_a_final_newline() {
        let d = std::env::temp_dir().join(format!("ckrs-floating-{}", crate::atomic::new_id()));
        let c = Choice { off: vec!["grok".into()], order: vec!["codex".into()] };
        c.save(&d).unwrap();
        assert_eq!(std::fs::read_to_string(d.join(FILE)).unwrap(), "{\n  \"off\": [\n    \"grok\"\n  ],\n  \"order\": [\n    \"codex\"\n  ]\n}\n");
        assert_eq!(Choice::load(&d), c);
        assert_eq!(Choice::load(&d.join("none")), Choice::default());
        let _ = std::fs::remove_dir_all(&d);
    }
}
