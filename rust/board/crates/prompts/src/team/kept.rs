//! `teammates-kept.json`: what an older version of the board drops from a teammate's row when it saves the teammates
//! (`aiOf`, `label`, `does`, `renamedFrom`), kept beside them, so going back to an older version and forward again
//! doesn't lose whose own teammate one is. Older versions never touch this file.
//!
//! Every save of a `huddle-presets.json` by this version writes it (under the team's lock); it is put back at start,
//! before anything reads the teammates. A row that has a field keeps its own.

use std::path::Path;

use ckanban_core::datafile::{formats, write_json};
use serde_json::{Map, Value};

use super::ai_rows::{read_list_strict, read_object_strict};
use super::store::{Team, WRITES};

pub const KEPT_FILE: &str = "teammates-kept.json";
const FIELDS: [&str; 4] = ["aiOf", "label", "does", "renamedFrom"];

fn text<'a>(r: &'a Value, k: &str) -> &'a str {
    r.get(k).and_then(Value::as_str).unwrap_or("")
}

/// The fields of each row worth keeping, by its handle, with the AI it ran on.
fn of_list(list: &[Value]) -> Map<String, Value> {
    let mut out = Map::new();
    for r in list {
        let mut m: Map<String, Value> = FIELDS.iter().filter_map(|k| Some((k.to_string(), r.get(*k).filter(|v| !v.is_null())?.clone()))).collect();
        if m.is_empty() || text(r, "name").is_empty() {
            continue;
        }
        m.insert("provider".into(), r.get("provider").cloned().unwrap_or(Value::Null));
        out.entry(text(r, "name").to_string()).or_insert(Value::Object(m));
    }
    out
}

/// Puts back what the rows of one list lost. True: something did.
fn put_back(list: &mut [Value], kept: &Map<String, Value>) -> bool {
    let mut changed = false;
    for i in 0..list.len() {
        let Some(k) = kept.get(text(&list[i], "name")).and_then(Value::as_object) else { continue };
        // Moved to another AI meanwhile: it isn't the old one's own any more. Nor when another is that now.
        let same = k.get("provider").unwrap_or(&Value::Null) == list[i].get("provider").unwrap_or(&Value::Null);
        let own = k.get("aiOf").and_then(Value::as_str).filter(|a| same && !list.iter().any(|r| text(r, "aiOf") == *a));
        let mut add: Vec<(&str, Value)> = own.map(|a| ("aiOf", Value::from(a))).into_iter().collect();
        add.extend(FIELDS[1..].iter().filter_map(|f| Some((*f, k.get(*f)?.clone()))));
        let Some(r) = list[i].as_object_mut() else { continue };
        for (f, v) in add {
            if r.get(f).is_none_or(Value::is_null) {
                r.insert(f.into(), v);
                changed = true;
            }
        }
    }
    changed
}

impl Team {
    /// After a save of the teammates file `file`, which now holds `list`. A failure is only logged: the teammates
    /// themselves are saved. Called under `WRITES`.
    pub(super) fn keep_rows(&self, file: &Path, list: &[Value]) {
        let root = &self.data_dir().root;
        let Some(key) = file.strip_prefix(root).ok().and_then(Path::to_str) else { return };
        let path = root.join(KEPT_FILE);
        let before = read_object_strict(&path).ok().flatten().unwrap_or_default();
        let mut all = before.clone();
        let rows = of_list(list);
        if rows.is_empty() { all.shift_remove(key) } else { all.insert(key.into(), Value::Object(rows)) };
        // Boards that are gone.
        all.retain(|k, _| root.join(k).exists());
        // One order however the boards were saved, so the same teammates give the same file.
        all.sort_keys();
        if all != before
            && let Err(e) = write_json(&path, &Value::Object(all), formats::PROFILE)
        {
            eprintln!("[team] {}: {e}", path.display());
        }
    }

    /// At start, before anything reads the teammates: puts back what an older version left out, and keeps what is there
    /// now. A file that can't be read is left alone. Blocking.
    pub fn restore_kept(&self) {
        let _w = WRITES.lock();
        let root = self.data_dir().root.clone();
        let kept = read_object_strict(&root.join(KEPT_FILE)).ok().flatten().unwrap_or_default();
        for board in std::iter::once(None).chain(self.boards().into_iter().map(Some)) {
            let file = self.level_file(board.as_deref(), "huddle-presets.json");
            let Ok(mut list) = read_list_strict(&file) else { continue };
            let key = file.strip_prefix(&root).ok().and_then(Path::to_str).unwrap_or_default().to_string();
            if kept.get(&key).and_then(Value::as_object).is_some_and(|k| put_back(&mut list, k)) {
                match write_json(&file, &Value::Array(list.clone()), formats::HUDDLE_PRESETS) {
                    Ok(()) => eprintln!("[team] {}: put back what an older version of the board had left out", file.display()),
                    Err(e) => {
                        eprintln!("[team] {}: {e}", file.display());
                        continue;
                    }
                }
            }
            if !list.is_empty() {
                self.keep_rows(&file, &list);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_row_gets_back_only_what_it_lost() {
        let now = json!([
            { "name": "hoot", "provider": "codex", "aiOf": "codex", "label": "Codex", "does": "Works", "renamedFrom": [{ "name": "codex", "at": "x" }] },
            { "name": "momo", "provider": "claude", "aiOf": "claude", "label": "Momo" },
            { "name": "gem", "provider": "gemini", "aiOf": "gemini", "label": "Gem" },
            { "name": "qa", "provider": "claude" },
        ]);
        let kept = of_list(now.as_array().unwrap());
        assert!(!kept.contains_key("qa"));
        // An older version saved them, the user moved momo to Codex there and gave gem's name to nobody.
        let mut old = vec![json!({ "name": "hoot", "provider": "codex" }), json!({ "name": "momo", "provider": "codex" }), json!({ "name": "qa", "provider": "claude" })];
        assert!(put_back(&mut old, &kept));
        assert_eq!(old[0], now[0].clone());
        assert_eq!(old[1], json!({ "name": "momo", "provider": "codex", "label": "Momo" }));
        assert_eq!(old[2], json!({ "name": "qa", "provider": "claude" }));
        assert!(!put_back(&mut old, &kept), "nothing left to put back");
        // Somebody else is Codex's own by now.
        let mut other = vec![json!({ "name": "hoot", "provider": "codex" }), json!({ "name": "codex", "provider": "codex", "aiOf": "codex" })];
        put_back(&mut other, &kept);
        assert_eq!(other[0].get("aiOf"), None);
    }
}
