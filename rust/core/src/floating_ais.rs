//! App-wide floating chats. In the permanent-ID registry, order records which
//! teammates the chooser has seen. Listed IDs float only when in on. A new
//! teammate starts off (`startsOff` in the registry); the first one and those from
//! before that rule float until the user saves a choice. Keep old agent keys for rollback.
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
    pub personal: bool,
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

    /// Never use a lossy projection as the basis for another write.
    pub fn load(root: &Path) -> std::io::Result<Choice> {
        let Some(raw) = datafile::read_settings(&root.join(FILE))? else { return Ok(Self::default()) };
        let choice = Self::from_json(&raw);
        let mut canonical = choice.to_json();
        if raw.get("on").is_some() && choice.on.is_empty() { canonical["on"] = json!([]); }
        if raw != canonical {
            return Err(std::io::Error::other("Invalid floating choices"));
        }
        Ok(choice)
    }

    /// Pretty, final newline, atomic. Blocking, short.
    pub fn save(&self, root: &Path) -> std::io::Result<()> {
        datafile::write_json(&root.join(FILE), &self.to_json(), formats::FLOATING_AIS)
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

    // The caller projects defaults before merging, under the same write lock.
    fn merge_teammates(&self, body: &Value, here: &Here) -> Result<Choice, String> {
        let read = |key| {
            let ids = sent(body, key)?;
            if ids.iter().flatten().any(|id| teammate_of(id).is_none() || !here.listed.contains(id)) {
                return Err("Choose a teammate on this board".to_string());
            }
            Ok(ids)
        };
        let mut next = self.clone();
        if let Some(mut order) = read("order")? {
            // Reorder only the visible slots. Hidden teammates keep their place.
            for id in self.order.iter().filter(|id| here.listed.contains(id)) {
                push_new(&mut order, id);
            }
            for (slot, id) in next.order.iter_mut().filter(|id| here.listed.contains(id)).zip(order) {
                *slot = id;
            }
        }
        if let Some(on) = read("on")? {
            next.on.retain(|id| !here.listed.contains(id));
            next.on.extend(on);
            next.off.retain(|id| !here.listed.contains(id));
        }
        if let Some(off) = read("off")? {
            next.on.retain(|id| !off.contains(id));
        }
        if next.order.len() > MAX_IDS || next.on.len() > MAX_IDS {
            return Err(format!("Floating choices can hold at most {MAX_IDS} ids"));
        }
        Ok(next)
    }

    /// The choice after a PUT `{off?, on?, order?}` (a list left out stays as it is). Ids not listed now keep their
    /// saved choice: they stay off or on as they were, and stay in the order after the ids sent.
    pub fn merged(&self, body: &Value, here: &Here) -> Result<Choice, String> {
        if !body.is_object() {
            return Err("send {\"off\": [...], \"on\": [...], \"order\": [...]}".into());
        }
        if here.personal { return self.merge_teammates(body, here); }
        let was_off = self.off.iter().any(|x| x == CLAUDE);
        let claude_listed = here.listed.iter().any(|x| x == CLAUDE);
        let (mut off, claude_off) = match sent(body, "off")? {
            None => (self.off.clone(), was_off),
            Some(sent) => {
                let claude_off = if claude_listed { sent.iter().any(|x| x == CLAUDE) } else { was_off };
                let mut off: Vec<String> = sent.iter().filter(|id| !is_claude(id) && teammate_of(id).is_none()).cloned().collect();
                for id in self.off.iter().filter(|id| !here.listed.contains(id) && !is_claude(id)) {
                    push_new(&mut off, id);
                }
                (off, claude_off)
            }
        };
        off.retain(|x| !is_claude(x));
        if claude_off {
            off.insert(0, CLAUDE.to_string());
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
                    push_new(&mut order, CLAUDE);
                }
                if !order.iter().any(|x| x == CLAUDE) {
                    order.push(CLAUDE.to_string());
                }
                order
            }
        };
        order.retain(|x| claude_account(x).is_none());
        off.truncate(MAX_IDS);
        let mut on = on;
        on.truncate(MAX_IDS);
        order.truncate(MAX_IDS);
        Ok(Choice { off, on, order })
    }

    /// The faces (`ais`: each with an `id`, in the default order) in the user's order, each with `floating`.
    pub fn arrange(&self, ais: Vec<Value>) -> Vec<Value> {
        let n = self.order.len();
        let mut keyed: Vec<(usize, usize, Value)> = ais
            .into_iter()
            .enumerate()
            .map(|(i, mut a)| {
                let id = a.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                let floating = if id == CLAUDE {
                    !self.off.iter().any(|x| x == CLAUDE)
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
/// `project` resolves legacy identities before merging even a partial save. Err((400, why)) for bad input, Err((500, why)) when it can't be saved. Blocking,
/// short.
pub fn put(root: &Path, body: &Value, here: &Here, project: impl FnOnce(Choice) -> Choice) -> Result<Choice, (u16, String)> {
    let _g = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let current = project(Choice::load(root).map_err(|_| (500, "Could not read floating-ais.json".to_string()))?);
    let next = current.merged(body, here).map_err(|e| (400, e))?;
    if here.personal {
        // Compare only the visible slots. A change to another board's hidden
        // choices is already preserved by merging into the locked file.
        let visible: Vec<_> = current.order.iter().filter(|id| here.listed.contains(id))
            .map(|id| json!([id, current.on.contains(id)])).collect();
        if body.get("expected") != Some(&Value::Array(visible)) {
            return Err((409, "Floating chats changed. Check the updated list and try again.".into()));
        }
    }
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
        Here { listed: v(listed), personal: false }
    }

    /// The list as shown, a "-" after each one that is off.
    fn shown(c: &Choice, ids: &[&str]) -> Vec<String> {
        let ais = ids.iter().map(|id| json!({ "id": id })).collect();
        c.arrange(ais).iter().map(|a| format!("{}{}", a["id"].as_str().unwrap(), if a["floating"] == json!(false) { "-" } else { "" })).collect()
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
    fn saves_one_claude_and_ignores_old_pins() {
        let c = Choice::from_json(&json!({"order":[B,A], "off":[B]}));
        let next = c.merged(&json!({}), &here(&["claude"])).unwrap();
        assert_eq!(next.order, ["claude"]);
        assert!(next.off.is_empty());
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
        // gemini is back on and qa off (both listed); grok, the other board's teammate keep theirs.
        assert_eq!(next.off, ["codex", "grok"]);
        assert_eq!(next.on, ["teammate:other-board"]);
        assert_eq!(next.order, ["gemini", "codex", "claude", "teammate:other-board"]);
        // A list left out stays.
        let next2 = next.merged(&json!({ "off": [] }), &listed).unwrap();
        assert_eq!(next2.off, ["grok"]);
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
        assert_eq!(Choice::load(&d).unwrap(), c);
        let c = Choice { on: v(&["teammate:qa"]), ..c };
        c.save(&d).unwrap();
        assert_eq!(Choice::load(&d).unwrap(), c);
        assert_eq!(Choice::load(&d.join("none")).unwrap(), Choice::default());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn saving_visible_teammates_keeps_hidden_slots_and_choices() {
        let here = Here { personal: true, listed: v(&["teammate:a","teammate:b"]) };
        let original = Choice::from_json(&json!({
            "order":["teammate:a","teammate:hidden","teammate:b"],
            "on":["teammate:hidden","teammate:b"]
        }));
        let moved = original.merged(&json!({"order":["teammate:b","teammate:a"]}), &here).unwrap();
        assert_eq!(moved.order, ["teammate:b","teammate:hidden","teammate:a"]);
        assert_eq!(moved.on, original.on);
        assert_eq!(moved.merged(&json!({"on":[]}), &here).unwrap().on, ["teammate:hidden"]);
        for bad in ["claude","teammate:hidden","teammate:unknown"] {
            assert!(original.merged(&json!({"on":[bad]}), &here).is_err());
        }
    }
}
