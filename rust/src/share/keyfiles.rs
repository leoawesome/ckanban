//! Files that hold keys by custom (`.env`): a colleague never opens one, and doesn't get its lines another way: in the
//! Changes tab, in a step that reads, writes or edits it, or in what a command printed of it.
//!
//! A step on such a file loses its text. A command that only names one keeps its words, but every `NAME=value` in it and
//! in what it printed loses the value.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Value, json};

/// In place of what such a file holds.
pub const HIDDEN: &str = "(hidden: this file holds keys)";

pub fn holds_keys(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel).to_lowercase();
    (name == ".env" || name.starts_with(".env.")) && ![".example", ".sample", ".template"].iter().any(|e| name.ends_with(e))
}

static ENV_FILE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(?:^|[^A-Za-z0-9_.\])])(\.env[A-Za-z0-9_.-]*)").unwrap());
/// `NAME=value` up to the end of the line, or of the quotes it opens.
static ENV_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"((?:^|[^A-Za-z0-9_$])[A-Za-z_][A-Za-z0-9_.]*[ \t]*=[ \t]*)(?:"(?:[^"\\]|\\.)*"|'[^']*')?[^\n]*"#).unwrap());
/// A command that writes words out, in a row that shows only its first line.
static WRITES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b(?:echo|printf|tee|cat)\b|<<").unwrap());

/// A text names such a file ("cat .env", "app/.env.local:3:").
fn names_one(text: &str) -> bool {
    text.contains(".env") && ENV_FILE.captures_iter(text).any(|c| holds_keys(c[1].trim_end_matches(['.', '-'])))
        || text.contains(".ENV") && names_one(&text.to_lowercase())
}

fn no_values(text: &str) -> String {
    ENV_LINE.replace_all(text, "$1***").into_owned()
}

/// How a step has to do with such a file.
#[derive(Clone, Copy, PartialEq, PartialOrd)]
pub enum Touch {
    No,
    Names,
    Is,
}

impl Touch {
    fn or(self, o: Touch) -> Touch {
        if o > self { o } else { self }
    }
}

const PATHS: [&str; 10] = ["file_path", "path", "notebook_path", "filePath", "TargetFile", "AbsolutePath", "Path", "file", "relative_path", "old_path"];
/// Say what something is, never what a file holds.
const KINDS: [&str; 8] = ["type", "id", "status", "kind", "subtype", "name", "tool_use_id", "uuid"];

fn touch(v: &Value) -> Touch {
    match v {
        Value::String(s) if names_one(s) => Touch::Names,
        Value::Object(m) => m.iter().fold(Touch::No, |t, (k, x)| {
            t.or(match x {
                Value::String(s) if PATHS.contains(&k.as_str()) && holds_keys(s.trim()) => Touch::Is,
                x => touch(x).or(if names_one(k) { Touch::Names } else { Touch::No }),
            })
        }),
        Value::Array(a) => a.iter().fold(Touch::No, |t, x| t.or(touch(x))),
        _ => Touch::No,
    }
}

fn each_text(v: &mut Value, f: &dyn Fn(&str) -> String) {
    match v {
        Value::String(s) => *s = f(s),
        Value::Array(a) => a.iter_mut().for_each(|x| each_text(x, f)),
        Value::Object(m) => m.iter_mut().filter(|(k, x)| !x.is_string() || (!PATHS.contains(&k.as_str()) && !KINDS.contains(&k.as_str()))).for_each(|(_, x)| each_text(x, f)),
        _ => {}
    }
}

fn hide(v: &mut Value, t: Touch) {
    match t {
        Touch::No => {}
        Touch::Names => each_text(v, &no_values),
        Touch::Is => each_text(v, &|s| if s.is_empty() { String::new() } else { HIDDEN.into() }),
    }
}

/// One step in full, `{input, output}`.
pub fn step(v: &mut Value) {
    let t = v.get("input").map_or(Touch::No, touch).or(v.get("output").map_or(Touch::No, touch));
    for k in ["input", "output"] {
        if let Some(x) = v.get_mut(k) {
            hide(x, t);
        }
    }
}

/// Every step's row in a chat, a helper's or a huddle seat's list (`{kind: "tool", text, ...}`) and what one is at now.
pub fn rows(v: &mut Value) {
    match v {
        Value::Object(m) => {
            let tool = m.get("kind").and_then(Value::as_str) == Some("tool");
            for (k, x) in m.iter_mut() {
                match x {
                    Value::String(s) if tool || matches!(k.as_str(), "current" | "lastActivity" | "activity") => {
                        // A row shows the first line of a command, cut at 120: the file it writes may stand behind that.
                        if names_one(s) || (k == "text" && (s.len() >= 120 || WRITES.is_match(s))) {
                            *s = no_values(s);
                        }
                    }
                    x => rows(x),
                }
            }
            // What it printed, in a row that itself names no file.
            if tool && touch(&Value::Object(m.clone())) != Touch::No {
                m.values_mut().filter(|x| x.is_string()).for_each(|x| each_text(x, &no_values));
            }
        }
        Value::Array(a) => a.iter_mut().for_each(rows),
        _ => {}
    }
}

/// One event of a run on the live stream. `open`: the steps seen on this connection that haven't answered yet; the
/// answer to one it didn't see begin goes without its text.
pub fn event(e: &mut Value, open: &mut HashMap<String, Touch>) {
    let Some(blocks) = e.pointer_mut("/message/content").and_then(Value::as_array_mut) else {
        let t = touch(e);
        hide(e, t);
        return;
    };
    let mut result = Touch::No;
    for b in blocks {
        match b.get("type").and_then(Value::as_str) {
            Some("tool_use") => {
                let t = b.get("input").map_or(Touch::No, touch);
                if let Some(id) = b.get("id").and_then(Value::as_str) {
                    open.insert(id.into(), t);
                }
                if let Some(x) = b.get_mut("input") {
                    hide(x, t);
                }
            }
            Some("tool_result") => {
                let known = b.get("tool_use_id").and_then(Value::as_str).and_then(|id| open.remove(id)).unwrap_or(Touch::Is);
                let t = known.or(b.get("content").map_or(Touch::No, touch));
                result = result.or(t);
                if let Some(x) = b.get_mut("content") {
                    hide(x, t);
                }
            }
            _ => {}
        }
    }
    if let Some(x) = e.get_mut("tool_use_result") {
        let t = result.or(touch(x));
        hide(x, t);
    }
}

/// The Changes tab: the row of such a file stays, its lines don't.
pub fn changes(v: &mut Value) {
    for f in v.get_mut("files").and_then(Value::as_array_mut).into_iter().flatten() {
        if ["path", "oldPath"].iter().any(|k| f.get(*k).and_then(Value::as_str).is_some_and(holds_keys)) {
            f["hunks"] = json!([]);
            f["holdsKeys"] = json!(true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_files_stay_shut() {
        assert!(holds_keys(".env") && holds_keys("a/.ENV.local") && !holds_keys(".env.example") && !holds_keys("env.rs") && !holds_keys(".envrc"));
        assert!(names_one("cat .env") && names_one("'app/.env.local'") && names_one("see .env.") && names_one("X>.ENV"));
        assert!(!names_one("process.env.HOME") && !names_one("cp .env.example x") && !names_one("prod.env") && !names_one(".envrc"));
    }

    #[test]
    fn a_step_on_such_a_file_loses_its_text() {
        let gone = |mut v: Value| {
            step(&mut v);
            assert!(!v.to_string().contains("s3cr"), "{v}");
            v
        };
        let v = gone(json!({ "name": "Write", "input": { "file_path": "/x/.env", "content": "A=s3cr" }, "output": "wrote s3cr" }));
        assert_eq!((v["input"]["file_path"].as_str(), v["output"].as_str()), (Some("/x/.env"), Some(HIDDEN)));
        gone(json!({ "name": "Edit", "input": { "file_path": ".env.local", "edits": [{ "old_string": "s3cr", "new_string": "s3cr2" }] }, "output": null }));
        gone(json!({ "name": "Read", "input": { "file_path": "a/.env" }, "output": "1\u{2192}s3cr" }));
        let v = gone(json!({ "name": "Bash", "input": { "command": "cat .env && ls" }, "output": "A=s3cr x\nexport B = \"s3cr\ns3cr\"\nREADME.md" }));
        assert_eq!(v["output"], "A=***\nexport B = ***\nREADME.md");
        gone(json!({ "name": "Bash", "input": { "command": "git diff" }, "output": "diff --git a/.env b/.env\n+A=s3cr" }));
        gone(json!({ "name": "Bash", "input": { "command": "echo 'A=s3cr' > .env" }, "output": "" }));
        let same = json!({ "name": "Bash", "input": { "command": "PORT=3000 bun start" }, "output": "A=1" });
        let mut v = same.clone();
        step(&mut v);
        assert_eq!(v, same);
    }

    #[test]
    fn rows_and_live_events_too() {
        let mut v = json!({ "entries": [
            { "kind": "tool", "text": "Bash: echo A=s3cr > .env", "output": "ok" }, { "kind": "tool", "text": "Bash: grep -r A", "out": ".env:A=s3cr" },
            { "kind": "agent", "agent": { "steps": [{ "kind": "tool", "text": format!("Bash: {} A=s3cr", "x".repeat(120)) }], "current": "Bash: A=s3cr > .env" } },
            { "kind": "text", "text": "I set PORT=3000 in .env" },
        ] });
        rows(&mut v);
        assert!(!v.to_string().contains("s3cr") && v.to_string().contains("PORT=3000"), "{v}");

        let mut open = HashMap::new();
        let mut use_ = json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": "t1", "name": "Read", "input": { "file_path": ".env" } }, { "type": "tool_use", "id": "t2", "name": "Bash", "input": { "command": "ls" } }] } });
        event(&mut use_, &mut open);
        let mut got = |id: &str| {
            let mut e = json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": [{ "type": "text", "text": "s3cr" }] }] }, "tool_use_result": { "file": { "content": "s3cr" } } });
            event(&mut e, &mut open);
            e.to_string().contains("s3cr")
        };
        assert_eq!([got("t1"), got("t2"), got("began before")], [false, true, false]);
        let mut e = json!({ "type": "item", "item": { "changes": [{ "path": "a/.env", "diff": "+s3cr" }] } });
        event(&mut e, &mut HashMap::new());
        assert!(!e.to_string().contains("s3cr"));
    }

    #[test]
    fn changes_keep_the_row() {
        let mut v = json!({ "files": [{ "path": ".env", "additions": 2, "hunks": [{ "lines": [1] }] }, { "path": "keys.txt", "oldPath": ".env", "hunks": [1] }, { "path": "a.rs", "hunks": [1] }] });
        changes(&mut v);
        assert_eq!(v, json!({ "files": [{ "path": ".env", "additions": 2, "hunks": [], "holdsKeys": true }, { "path": "keys.txt", "oldPath": ".env", "hunks": [], "holdsKeys": true }, { "path": "a.rs", "hunks": [1] }] }));
    }
}
