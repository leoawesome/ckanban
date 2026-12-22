//! Records new answers in a fixture table after a deliberate change (`UPDATE_RUST_FIXTURES=1`), for the tables whose
//! answers were first written by Bun's fixture tests, which went with its server (P4). Each crate's test program
//! includes this file (`#[path]` in its `main.rs`).
//!
//! Only the answers that differ are written, each in its own place, so the rest of the file keeps its bytes and the
//! diff shows exactly which cases changed. Every recorded case is listed: read the list and the diff, each one should
//! be a case the change was meant to touch.

use std::io::Write;
use std::ops::Range;
use std::path::Path;
use std::sync::Mutex;

use serde_json::Value;

/// Whether this run records the answers that differ instead of failing on them.
pub fn updating() -> bool {
    std::env::var("UPDATE_RUST_FIXTURES").is_ok_and(|v| v == "1")
}

/// Puts `value` at `pointer` (a JSON pointer, "/groups/parseAt/3/expect") of `tests/fixtures/<table>`.
pub fn record(table: &str, pointer: &str, value: &Value) {
    // The tests of one program run side by side, and several can share a table.
    static WRITING: Mutex<()> = Mutex::new(());
    let _one = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    // From a crate's folder (crates/<crate>).
    let file = Path::new("../../tests/fixtures").join(table);
    let mut text = std::fs::read_to_string(&file).expect("fixture file");
    replace(&mut text, pointer, value);
    // By rename: a test reading the table at this moment gets a whole file.
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, text).expect("write the fixture file");
    std::fs::rename(&tmp, &file).expect("replace the fixture file");
    // Straight to stderr: `eprintln!` in a passing test is hidden.
    let _ = writeln!(std::io::stderr(), "recorded {table} {pointer}");
}

fn replace(text: &mut String, pointer: &str, value: &Value) {
    let at = find(text.as_bytes(), pointer).unwrap_or_else(|| panic!("no {pointer} in the table"));
    let line = &text[text[..at.start].rfind('\n').map_or(0, |i| i + 1)..at.start];
    let indent = &line[..line.len() - line.trim_start().len()];
    // A value (after its key) on a line of its own is a table written with indents; else one case per line.
    let key = line.trim_start();
    let new = if key.is_empty() || key.starts_with('"') {
        let unit = text.lines().nth(1).map_or("", |l| &l[..l.len() - l.trim_start().len()]).to_string();
        // serde_json indents by two spaces; line breaks inside strings are escaped, so every line starts with its indent.
        let pretty = serde_json::to_string_pretty(value).unwrap();
        let lines = pretty.lines().map(|l| {
            let rest = l.trim_start();
            unit.repeat((l.len() - rest.len()) / 2) + rest
        });
        lines.collect::<Vec<_>>().join(&format!("\n{indent}"))
    } else {
        value.to_string()
    };
    text.replace_range(at, &new);
}

fn space(b: &[u8], mut i: usize) -> usize {
    while b.get(i).is_some_and(u8::is_ascii_whitespace) {
        i += 1;
    }
    i
}

/// Where the value that starts at `i` ends.
fn end(b: &[u8], mut i: usize) -> usize {
    let mut depth = 0;
    loop {
        match b[i] {
            b'"' => {
                i += 1;
                while b[i] != b'"' {
                    i += if b[i] == b'\\' { 2 } else { 1 };
                }
                i += 1;
            }
            b'{' | b'[' => {
                depth += 1;
                i += 1;
            }
            b'}' | b']' => {
                depth -= 1;
                i += 1;
            }
            b',' | b':' | b' ' | b'\n' | b'\r' | b'\t' => i += 1,
            // A number, true, false or null.
            _ => {
                while b.get(i).is_some_and(|c| c.is_ascii_alphanumeric() || b"+-.".contains(c)) {
                    i += 1;
                }
            }
        }
        if depth == 0 {
            return i;
        }
    }
}

fn find(b: &[u8], pointer: &str) -> Option<Range<usize>> {
    let mut i = space(b, 0);
    for want in pointer.split('/').skip(1) {
        let list = b[i] == b'[';
        if !list && b[i] != b'{' {
            return None;
        }
        let mut n = 0;
        i = space(b, i + 1);
        loop {
            if matches!(b[i], b'}' | b']') {
                return None;
            }
            let hit = if list {
                want == n.to_string()
            } else {
                let to = end(b, i);
                let key: String = serde_json::from_slice(&b[i..to]).ok()?;
                // Past the colon.
                i = space(b, space(b, to) + 1);
                key == want
            };
            if hit {
                break;
            }
            i = space(b, end(b, i));
            if b[i] == b',' {
                i = space(b, i + 1);
            }
            n += 1;
        }
    }
    Some(i..end(b, i))
}

#[test]
fn only_the_named_answer_changes() {
    let mut lines = String::from("{\"tz\":\"x\",\"cases\":[\n{\"fn\":\"a, \\\"b\\\" ]\",\"expect\":\"\\ud83d\"},\n{\"fn\":\"c\",\"expect\":[1, {\"k\":null}]}\n]}\n");
    replace(&mut lines, "/cases/1/expect", &serde_json::json!({ "v": [] }));
    assert_eq!(lines, "{\"tz\":\"x\",\"cases\":[\n{\"fn\":\"a, \\\"b\\\" ]\",\"expect\":\"\\ud83d\"},\n{\"fn\":\"c\",\"expect\":{\"v\":[]}}\n]}\n");
    let table = serde_json::json!({ "groups": { "g": [{ "in": "x", "out": { "a": [1, 2], "b": {} } }, { "in": "y", "out": -1.5 }] } });
    let mut indented = serde_json::to_string_pretty(&table).unwrap();
    replace(&mut indented, "/groups/g/0/out", &serde_json::json!({ "a": [3], "b": null }));
    replace(&mut indented, "/groups/g/1/out", &serde_json::json!([true]));
    let want = serde_json::json!({ "groups": { "g": [{ "in": "x", "out": { "a": [3], "b": null } }, { "in": "y", "out": [true] }] } });
    assert_eq!(indented, serde_json::to_string_pretty(&want).unwrap());
    assert!(find(indented.as_bytes(), "/groups/g/2").is_none());
}
