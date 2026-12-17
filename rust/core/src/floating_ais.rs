//! The floating chats the user wants (`floating-ais.json` at the data folder's root): the same on every board, browser
//! and phone. Only the user's changes are saved:
//! - `off`: ids of the AIs the user switched off (an AI that is new on this Mac floats by default, with no step);
//! - `on`: ids of the other teammates the user switched on (they are off at first);
//! - `order`: ids in the user's order (the ones not in it go after, in the default order).
//!
//! An id is `claude` (one face for every Claude account), `codex`, `gemini` or `grok` (each worn by that AI's own
//! teammate), or `teammate:<handle>`. Ids the board doesn't know now stay in the file (an AI, a teammate or a newer
//! version's id that comes back keeps its choice); the list leaves them out.
//!
//! Older versions had one face per Claude account (`claude:<account id>`), and read only those and the other AIs from
//! `off` and `order`. So both stay readable for them, and their files for this one:
//! - A file with no `claude` in `order` was last saved by an older version: Claude sits where the first of its faces
//!   was and is off only when the face of every account on this Mac was.
//! - A save writes `claude` (an older version skips it) and the accounts' ids next to it. One account's face that was
//!   off stays off for an older version while Claude is on.
//!
//! A small file (at most `MAX_IDS` ids in each list), read whole.

use std::path::Path;

use serde_json::{Value, json};

use crate::datafile::{self, formats};

pub const FILE: &str = "floating-ais.json";
/// At most this many ids in each list: a few AIs and accounts, and the teammates of every board.
pub const MAX_IDS: usize = 200;
/// The id of Claude's one face.
pub const CLAUDE: &str = "claude";
/// The AIs other than Claude, in the default order.
pub const OTHER_AIS: [&str; 3] = ["codex", "gemini", "grok"];
/// The prefix of a Claude account's id (an older version's face; a chat's saved `ai`).
pub const CLAUDE_PREFIX: &str = "claude:";
/// The prefix of a teammate's id.
pub const TEAMMATE_PREFIX: &str = "teammate:";

/// The id of Claude account `account`.
pub fn claude_id(account: &str) -> String {
    format!("{CLAUDE_PREFIX}{account}")
}

/// The id of teammate `name`.
pub fn teammate_id(name: &str) -> String {
    format!("{TEAMMATE_PREFIX}{name}")
}

/// The account of a Claude account's id (`claude:b` -> `b`), when it is one in the shape account ids have.
pub fn claude_account(id: &str) -> Option<&str> {
    let a = id.strip_prefix(CLAUDE_PREFIX)?;
    (!a.is_empty() && a.len() <= 32 && a.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')).then_some(a)
}

/// The handle of a teammate's id (`teammate:qa-lead` -> `qa-lead`), when it is in the shape handles have.
pub fn teammate_of(id: &str) -> Option<&str> {
    let n = id.strip_prefix(TEAMMATE_PREFIX)?;
    (!n.is_empty() && n.len() <= 64 && n.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')).then_some(n)
}

/// Claude's face, or an older version's face of one of its accounts.
pub fn is_claude(id: &str) -> bool {
    id == CLAUDE || claude_account(id).is_some()
}

/// An id a save may send (the account or teammate need not be known).
pub fn valid_id(id: &str) -> bool {
    is_claude(id) || OTHER_AIS.contains(&id) || teammate_of(id).is_some()
}

/// An id worth keeping when reading: also a newer version's, which this one doesn't know.
fn keepable(id: &str) -> bool {
    !id.is_empty() && id.len() <= 80 && id.chars().all(|c| c.is_ascii_alphanumeric() || ":-_@".contains(c))
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Choice {
    pub off: Vec<String>,
    pub on: Vec<String>,
    pub order: Vec<String>,
}

fn push_new(out: &mut Vec<String>, id: &str) {
    if !out.iter().any(|x| x == id) {
        out.push(id.to_string());
    }
}

/// A saved list: well-formed ids only, once each, at most `MAX_IDS`.
fn clean(v: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for id in v.and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
        if keepable(id) && out.len() < MAX_IDS {
            push_new(&mut out, id);
        }
    }
    out
}

/// A list sent in a PUT: None when left out (or null); Err when it isn't a list of ids.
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
        push_new(&mut out, id);
    }
    Ok(Some(out))
}

/// What is on this Mac (and the board asked about) now.
#[derive(Clone, Debug, Default)]
pub struct Here {
    /// The ids the answer lists.
    pub listed: Vec<String>,
    /// The ids older versions gave Claude's accounts, in the accounts' order.
    pub accounts: Vec<String>,
}

impl Choice {
    pub fn from_json(v: &Value) -> Choice {
        Choice { off: clean(v.get("off")), on: clean(v.get("on")), order: clean(v.get("order")) }
    }

    /// `on` only when there is one: without it the file is as older versions write it.
    pub fn to_json(&self) -> Value {
        let mut v = json!({ "off": self.off, "order": self.order });
        if !self.on.is_empty() {
            v["on"] = json!(self.on);
        }
        v
    }

    /// The saved choice; none saved (or unreadable): every AI floats, in the default order.
    pub fn load(root: &Path) -> Choice {
        datafile::read_json(&root.join(FILE)).ok().flatten().map(|v| Choice::from_json(&v)).unwrap_or_default()
    }

    /// Pretty, final newline, atomic. Blocking, short.
    pub fn save(&self, root: &Path) -> std::io::Result<()> {
        datafile::write_json(&root.join(FILE), &self.to_json(), formats::FLOATING_AIS)
    }

    /// Claude is off: as this version saved it, else (an older version's file) every account's face is off.
    fn claude_off(&self, accounts: &[String]) -> bool {
        if self.order.iter().any(|x| x == CLAUDE) {
            return self.off.iter().any(|x| x == CLAUDE);
        }
        !accounts.is_empty() && accounts.iter().all(|a| self.off.contains(a))
    }

    /// Where `id` is in the saved order; Claude where the first of its faces is.
    fn place(&self, id: &str) -> Option<usize> {
        self.order.iter().position(|x| if id == CLAUDE { is_claude(x) } else { x == id })
    }

    /// The choice with every teammate under its name now (`now`: the new name of one that was renamed).
    pub fn renamed(mut self, now: impl Fn(&str) -> Option<String>) -> Choice {
        for list in [&mut self.on, &mut self.order] {
            let mut out = Vec::with_capacity(list.len());
            for id in list.iter() {
                match teammate_of(id).and_then(&now) {
                    Some(n) => push_new(&mut out, &teammate_id(&n)),
                    None => push_new(&mut out, id),
                }
            }
            *list = out;
        }
        self
    }

    /// The choice after a PUT `{off?, on?, order?}` (a list left out stays as it is). Ids not listed now keep their
    /// saved choice: they stay off or on as they were, and stay in the order after the ids sent.
    pub fn merged(&self, body: &Value, here: &Here) -> Result<Choice, String> {
        if !body.is_object() {
            return Err("send {\"off\": [...], \"on\": [...], \"order\": [...]}".into());
        }
        let was_off = self.claude_off(&here.accounts);
        let claude_listed = here.listed.iter().any(|x| x == CLAUDE);
        let (mut off, claude_off) = match sent(body, "off")? {
            None => (self.off.clone(), was_off),
            Some(sent) => {
                // An older page sends the accounts' ids: off when it names them all.
                let all = || !here.accounts.is_empty() && here.accounts.iter().all(|a| sent.contains(a));
                let claude_off = if claude_listed { sent.iter().any(|x| x == CLAUDE) || all() } else { was_off };
                let mut off: Vec<String> = sent.iter().filter(|id| !is_claude(id) && teammate_of(id).is_none()).cloned().collect();
                for id in self.off.iter().filter(|id| !here.listed.contains(id) && !is_claude(id)) {
                    push_new(&mut off, id);
                }
                // The accounts' own marks, for an older version, unless Claude was just switched on.
                if claude_off || !was_off {
                    for id in self.off.iter().filter(|id| claude_account(id).is_some()) {
                        push_new(&mut off, id);
                    }
                }
                (off, claude_off)
            }
        };
        off.retain(|x| x != CLAUDE);
        if claude_off {
            off.insert(0, CLAUDE.to_string());
            for id in &here.accounts {
                push_new(&mut off, id);
            }
        }
        let on = match sent(body, "on")? {
            None => self.on.clone(),
            Some(sent) => {
                let mut on: Vec<String> = sent.into_iter().filter(|id| teammate_of(id).is_some()).collect();
                for id in self.on.iter().filter(|id| !here.listed.contains(id)) {
                    push_new(&mut on, id);
                }
                on
            }
        };
        let mut order = match sent(body, "order")? {
            // Claude's one place, kept where it shows now.
            None => {
                let mut order = self.order.clone();
                if !order.iter().any(|x| x == CLAUDE) {
                    order.insert(self.place(CLAUDE).unwrap_or(order.len()), CLAUDE.to_string());
                }
                order
            }
            Some(sent) => {
                let mut order: Vec<String> = Vec::new();
                for id in sent.iter().chain(&self.order) {
                    if !is_claude(id) {
                        push_new(&mut order, id);
                        continue;
                    }
                    if order.iter().any(|x| x == CLAUDE) {
                        continue;
                    }
                    // Claude, with its accounts' ids right behind it for an older version.
                    push_new(&mut order, CLAUDE);
                    for a in sent.iter().chain(&self.order).chain(&here.accounts).filter(|x| claude_account(x).is_some()) {
                        push_new(&mut order, a);
                    }
                }
                if !order.iter().any(|x| x == CLAUDE) {
                    order.push(CLAUDE.to_string());
                }
                order
            }
        };
        off.truncate(MAX_IDS);
        let mut on = on;
        on.truncate(MAX_IDS);
        order.truncate(MAX_IDS);
        Ok(Choice { off, on, order })
    }

    /// The faces (`ais`: each with an `id`, in the default order) in the user's order, each with `floating`.
    pub fn arrange(&self, ais: Vec<Value>, accounts: &[String]) -> Vec<Value> {
        let n = self.order.len();
        let mut keyed: Vec<(usize, usize, Value)> = ais
            .into_iter()
            .enumerate()
            .map(|(i, mut a)| {
                let id = a.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                let floating = if id == CLAUDE {
                    !self.claude_off(accounts)
                } else if teammate_of(&id).is_some() {
                    self.on.contains(&id)
                } else {
                    !self.off.contains(&id)
                };
                a["floating"] = json!(floating);
                (self.place(&id).unwrap_or(n), i, a)
            })
            .collect();
        keyed.sort_by_key(|(at, i, _)| (*at, *i));
        keyed.into_iter().map(|(_, _, a)| a).collect()
    }
}

static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// A PUT of the user's choice (`Choice::merged`), saved: one at a time in this process, so two saves never lose one.
/// `now`: as in `Choice::renamed`. Err((400, why)) for bad input, Err((500, why)) when it can't be saved. Blocking,
/// short.
pub fn put(root: &Path, body: &Value, here: &Here, now: impl Fn(&str) -> Option<String>) -> Result<Choice, (u16, String)> {
    let _g = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let next = Choice::load(root).renamed(now).merged(body, here).map_err(|e| (400, e))?;
    next.save(root).map_err(|e| (500, format!("Could not save the floating AIs: {e}")))?;
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "claude:default";
    const B: &str = "claude:b";

    fn v(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }

    fn here(listed: &[&str]) -> Here {
        Here { listed: v(listed), accounts: v(&[A, B]) }
    }

    /// The list as shown, a "-" after each one that is off.
    fn shown(c: &Choice, ids: &[&str]) -> Vec<String> {
        let ais = ids.iter().map(|id| json!({ "id": id })).collect();
        c.arrange(ais, &v(&[A, B])).iter().map(|a| format!("{}{}", a["id"].as_str().unwrap(), if a["floating"] == json!(false) { "-" } else { "" })).collect()
    }

    /// What the version before this one reads of a saved list.
    fn old_reads(list: &[String]) -> Vec<&str> {
        list.iter().map(String::as_str).filter(|id| OTHER_AIS.contains(id) || claude_account(id).is_some()).collect()
    }

    #[test]
    fn ids_have_one_shape() {
        for ok in ["claude", A, B, "codex", "gemini", "grok", "claude:a-1_x", "teammate:qa-lead"] {
            assert!(valid_id(ok), "{ok}");
        }
        for bad in ["claude:", "claude:../x", "claude:a/b", "claude:B c", "openai", "Codex", "", "teammate:", "teammate:../x", "teammate:QA", &format!("claude:{}", "a".repeat(33))] {
            assert!(!valid_id(bad), "{bad}");
        }
        assert_eq!((claude_account(B), claude_account("codex"), claude_account("claude")), (Some("b"), None, None));
    }

    #[test]
    fn nothing_saved_floats_the_ais_and_no_other_teammate() {
        assert_eq!(shown(&Choice::default(), &["claude", "codex", "teammate:qa"]), ["claude", "codex", "teammate:qa-"]);
    }

    #[test]
    fn claude_takes_the_place_of_its_first_face_and_is_off_only_when_both_were() {
        let faces = ["claude", "codex", "grok"];
        for (off, dash) in [(v(&[]), ""), (v(&[A]), ""), (v(&[B]), ""), (v(&[A, B]), "-")] {
            for (order, want) in [
                (v(&[]), ["claude", "codex", "grok"]),
                (v(&["codex", A, "grok", B]), ["codex", "claude", "grok"]),
                (v(&["codex", B, "grok", A]), ["codex", "claude", "grok"]),
                (v(&[B, "grok", "codex", A]), ["claude", "grok", "codex"]),
                (v(&["grok", "codex", A, B]), ["grok", "codex", "claude"]),
                // Only one of the two was ever ordered.
                (v(&["grok", B]), ["grok", "claude", "codex"]),
            ] {
                let c = Choice { off: off.clone(), on: vec![], order: order.clone() };
                let want: Vec<String> = want.iter().map(|id| if *id == "claude" { format!("claude{dash}") } else { id.to_string() }).collect();
                assert_eq!(shown(&c, &faces), want, "off {off:?} order {order:?}");
                // The first save of anything keeps that, also after a new account came and one went.
                let next = c.merged(&json!({ "on": ["teammate:qa"] }), &here(&faces)).unwrap();
                assert_eq!(shown(&next, &faces), want, "saved: off {off:?} order {order:?}");
                let more = v(&["claude:c", A]);
                let claude = next.arrange(vec![json!({ "id": "claude" })], &more);
                assert_eq!(claude[0]["floating"], json!(dash.is_empty()), "other accounts: off {off:?}");
            }
        }
    }

    #[test]
    fn an_older_version_reads_what_this_one_saves() {
        let listed = here(&["claude", "codex", "teammate:qa"]);
        let c = Choice { off: v(&[B]), on: vec![], order: v(&["codex", B, A]) };
        // Claude stays on: B's own face stays off there.
        let next = c.merged(&json!({ "off": ["codex"], "on": ["teammate:qa"], "order": ["teammate:qa", "claude", "codex"] }), &listed).unwrap();
        assert_eq!(next, Choice { off: v(&["codex", B]), on: v(&["teammate:qa"]), order: v(&["teammate:qa", "claude", B, A, "codex"]) });
        assert_eq!((old_reads(&next.off), old_reads(&next.order)), (vec!["codex", B], vec![B, A, "codex"]));
        // Claude off: both faces are off there; on again: both are on.
        let off = next.merged(&json!({ "off": ["claude"] }), &listed).unwrap();
        assert_eq!(old_reads(&off.off), [B, A]);
        assert_eq!(shown(&off, &["claude"]), ["claude-"]);
        let on = off.merged(&json!({ "off": [] }), &listed).unwrap();
        assert!(on.off.is_empty());
        assert_eq!(shown(&on, &["claude"]), ["claude"]);
        // The older version saved over it: only its own ids are left, and they count again.
        let back = Choice { off: v(&[A, B]), on: vec![], order: v(&["codex", A, B]) };
        assert_eq!(shown(&back, &["claude", "codex"]), ["codex", "claude-"]);
    }

    #[test]
    fn a_page_that_still_sends_the_accounts_ids_is_understood() {
        let listed = here(&["claude", "codex"]);
        let c = Choice::default().merged(&json!({ "off": [A, B], "order": ["codex", B, A] }), &listed).unwrap();
        assert_eq!(shown(&c, &["claude", "codex"]), ["codex", "claude-"]);
        let c = c.merged(&json!({ "off": [A] }), &listed).unwrap();
        assert_eq!(shown(&c, &["claude", "codex"]), ["codex", "claude"]);
    }

    #[test]
    fn reading_keeps_ids_it_doesn_t_know_and_drops_bad_ones_and_repeats() {
        let c = Choice::from_json(&json!({ "off": ["codex", "codex", "openai", 3, "claude:../a"], "order": "grok", "more": 1 }));
        assert_eq!(c, Choice { off: v(&["codex", "openai"]), on: vec![], order: vec![] });
        let next = c.merged(&json!({ "off": [], "order": ["codex"] }), &here(&["claude", "codex"])).unwrap();
        assert_eq!(next.off, ["openai"]);
    }

    #[test]
    fn a_put_keeps_the_choice_of_the_ones_not_here_now() {
        let saved = Choice { off: v(&["claude:c", "gemini", "grok"]), on: v(&["teammate:other-board", "teammate:qa"]), order: v(&["claude:c", "codex", "teammate:other-board"]) };
        let listed = here(&["claude", "codex", "gemini", "teammate:qa"]);
        let next = saved.merged(&json!({ "off": ["codex"], "on": [], "order": ["gemini", "codex"] }), &listed).unwrap();
        // gemini is back on and qa off (both listed); grok, the other board's teammate and account C keep theirs.
        assert_eq!(next.off, ["codex", "grok", "claude:c"]);
        assert_eq!(next.on, ["teammate:other-board"]);
        assert_eq!(next.order, ["gemini", "codex", "claude", "claude:c", A, B, "teammate:other-board"]);
        // A list left out stays.
        let next2 = next.merged(&json!({ "off": [] }), &listed).unwrap();
        assert_eq!(next2.off, ["grok", "claude:c"]);
        assert_eq!((&next2.on, &next2.order), (&next.on, &next.order));
    }

    #[test]
    fn a_renamed_teammate_keeps_its_place_and_can_be_switched_off() {
        let now = |n: &str| (n == "qa").then(|| "rex".to_string());
        let c = Choice { off: vec![], on: v(&["teammate:qa"]), order: v(&["teammate:qa", "claude"]) }.renamed(now);
        assert_eq!(shown(&c, &["claude", "teammate:rex"]), ["teammate:rex", "claude"]);
        let off = c.merged(&json!({ "on": [] }), &here(&["claude", "teammate:rex"])).unwrap().renamed(now);
        assert_eq!(shown(&off, &["claude", "teammate:rex"]), ["teammate:rex-", "claude"]);
    }

    #[test]
    fn a_put_with_bad_input_is_refused() {
        let c = Choice::default();
        for body in [json!([]), json!("x"), json!({ "off": "codex" }), json!({ "off": ["openai"] }), json!({ "order": [1] }), json!({ "off": ["claude:../../etc"] }), json!({ "on": ["teammate:../x"] })] {
            assert!(c.merged(&body, &Here::default()).is_err(), "{body}");
        }
        let many: Vec<String> = (0..=MAX_IDS).map(|i| format!("claude:a{i}")).collect();
        assert!(c.merged(&json!({ "order": many }), &Here::default()).is_err());
    }

    #[test]
    fn saved_pretty_with_a_final_newline() {
        let d = std::env::temp_dir().join(format!("ckrs-floating-{}", crate::atomic::new_id()));
        let c = Choice { off: v(&["grok"]), on: vec![], order: v(&["codex"]) };
        c.save(&d).unwrap();
        assert_eq!(std::fs::read_to_string(d.join(FILE)).unwrap(), "{\n  \"off\": [\n    \"grok\"\n  ],\n  \"order\": [\n    \"codex\"\n  ]\n}\n");
        assert_eq!(Choice::load(&d), c);
        let c = Choice { on: v(&["teammate:qa"]), ..c };
        c.save(&d).unwrap();
        assert_eq!(Choice::load(&d), c);
        assert_eq!(Choice::load(&d.join("none")), Choice::default());
        let _ = std::fs::remove_dir_all(&d);
    }
}
