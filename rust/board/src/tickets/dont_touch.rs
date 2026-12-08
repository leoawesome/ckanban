//! The ticket's "Don't touch" list (`dontTouch`): one line each, typed by the user in New ticket or the ticket's
//! details. A line that looks like a file or folder path (relative to the project) is checked against the files the
//! ticket's run changed when the run ends (`check`, stored as `dontTouchCheck`); any other line is a rule that is only
//! told to Claude in the run's prompt. The web page sorts lines by the same rule (`web/src/features/ticket/dontTouchText.ts`,
//! kept in step by the shared cases in both test files).
//!
//! A checked line matches a changed file when (`*` matches within one folder name, `**` across folders):
//! - it has a `/` (`src/core/`, `web/app.ts`, `src/*/x.ts`): the file's path from the project folder, or a folder the
//!   file is inside, matches it;
//! - it has none (`package.json`, `*.lock`): a file or folder of that name anywhere matches it.

use serde_json::{Value, json};

/// Most lines kept, and most characters per line.
pub const MAX_LINES: usize = 50;
pub const MAX_LINE_CHARS: usize = 300;
/// Crossed files named in `dontTouchCheck.crossed`; the rest is counted in `moreCrossed`.
pub const SHOWN_CROSSED: usize = 50;

/// The list as saved: each line trimmed, empty ones dropped, at most `MAX_LINES` of at most `MAX_LINE_CHARS`. Takes an
/// array of lines or one text with a line each; anything else is an empty list.
pub fn normalize(v: Option<&Value>) -> Vec<String> {
    let raw: Vec<String> = match v {
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).flat_map(|s| s.lines().map(str::to_string).collect::<Vec<_>>()).collect(),
        Some(Value::String(s)) => s.lines().map(str::to_string).collect(),
        _ => Vec::new(),
    };
    raw.into_iter()
        .map(|l| l.trim().chars().take(MAX_LINE_CHARS).collect::<String>().trim().to_string())
        .filter(|l| !l.is_empty())
        .take(MAX_LINES)
        .collect()
}

/// The line as a file or folder pattern when it is one ("checked"), None for a rule told to Claude. A leading list
/// mark (`- `, `* `) and backticks round it are dropped, as is a leading `./`. A line with spaces, a path from the root
/// or home (`/x`, `~/x`), one going up (`..`) or a web address is a rule. Without a `/` or `*`, only a name with an
/// extension (`README.md`) or a dot file (`.env`) is a path.
pub fn classify(line: &str) -> Option<String> {
    let mut s = line.trim();
    for mark in ["- ", "* ", "• "] {
        if let Some(rest) = s.strip_prefix(mark) {
            s = rest.trim();
            break;
        }
    }
    if s.len() >= 2 && s.starts_with('`') && s.ends_with('`') {
        s = s[1..s.len() - 1].trim();
    }
    while let Some(rest) = s.strip_prefix("./") {
        s = rest;
    }
    if s.is_empty() || s.chars().any(char::is_whitespace) || s.starts_with('/') || s.starts_with('~') || s.contains("://") || s.contains('`') {
        return None;
    }
    if s.split('/').any(|seg| seg == "..") {
        return None;
    }
    if s.contains('/') || s.contains('*') {
        return Some(s.to_string());
    }
    let ext_ok = |e: &str| (1..=10).contains(&e.len()) && e.chars().all(|c| c.is_ascii_alphanumeric());
    match s.rsplit_once('.') {
        Some((_, ext)) if ext_ok(ext) => Some(s.to_string()),
        _ => None,
    }
}

/// `*` within one name, `**` across folders, everything else as itself.
fn glob(p: &[u8], s: &[u8]) -> bool {
    match p.first() {
        None => s.is_empty(),
        Some(b'*') if p.get(1) == Some(&b'*') => {
            let after = &p[2..];
            match after.strip_prefix(b"/") {
                // `**/`: no folder, or any number of them.
                Some(rest) => glob(rest, s) || (0..s.len()).any(|i| s[i] == b'/' && glob(rest, &s[i + 1..])),
                None => (0..=s.len()).any(|i| glob(after, &s[i..])),
            }
        }
        Some(b'*') => {
            let rest = &p[1..];
            for i in 0..=s.len() {
                if glob(rest, &s[i..]) {
                    return true;
                }
                if i < s.len() && s[i] == b'/' {
                    break;
                }
            }
            false
        }
        Some(&c) => s.first() == Some(&c) && glob(&p[1..], &s[1..]),
    }
}

/// Whether the changed `file` (its path from the project folder, `/` between folders) falls under the checked
/// `pattern` (from `classify`).
pub fn matches(pattern: &str, file: &str) -> bool {
    let pat = pattern.trim_end_matches('/');
    let file = file.trim_start_matches("./");
    if pat.is_empty() {
        return false;
    }
    if !pat.contains('/') {
        return file.split('/').any(|seg| glob(pat.as_bytes(), seg.as_bytes()));
    }
    // The file itself, or any folder it is inside.
    let mut ends: Vec<usize> = file.match_indices('/').map(|(i, _)| i).collect();
    ends.push(file.len());
    ends.into_iter().any(|end| glob(pat.as_bytes(), &file.as_bytes()[..end]))
}

/// The changed files that cross a checked line, each with the first line it matched, sorted by file.
pub fn crossed(lines: &[String], files: &[String]) -> Vec<(String, String)> {
    let checked: Vec<(&String, String)> = lines.iter().filter_map(|l| classify(l).map(|p| (l, p))).collect();
    let mut out: Vec<(String, String)> = files
        .iter()
        .filter_map(|f| checked.iter().find(|(_, p)| matches(p, f)).map(|(l, _)| (f.clone(), (*l).clone())))
        .collect();
    out.sort();
    out.dedup();
    out
}

/// Whether the list has a line the board can check.
pub fn has_checked(lines: &[String]) -> bool {
    lines.iter().any(|l| classify(l).is_some())
}

/// The ticket's `dontTouchCheck` after a run: `{at, crossed: [{file, line}], moreCrossed, changed, from}`. `from` says
/// where the changed files came from: "changes" (what the Changes tab compares) or "edits" (the files the run's edit
/// tools named, for a folder without version history).
pub fn check_value(lines: &[String], files: &[String], from: &str, at: &str) -> Value {
    let all = crossed(lines, files);
    let more = all.len().saturating_sub(SHOWN_CROSSED);
    let shown: Vec<Value> = all.into_iter().take(SHOWN_CROSSED).map(|(file, line)| json!({ "file": file, "line": line })).collect();
    json!({ "at": at, "crossed": shown, "moreCrossed": more, "changed": files.len(), "from": from })
}

/// The ticket's list as saved (`dontTouch`), empty when unset.
pub fn lines_of(t: &serde_json::Map<String, Value>) -> Vec<String> {
    match t.get("dontTouch") {
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(str::to_string).collect(),
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same cases as `web/src/features/ticket/dontTouchText.test.ts`: (line, checked pattern or None).
    const CLASSIFY: &[(&str, Option<&str>)] = &[
        ("src/core/", Some("src/core/")),
        ("web/src/app/styles.css", Some("web/src/app/styles.css")),
        ("./src/ui", Some("src/ui")),
        ("- `rust/board/`", Some("rust/board/")),
        ("README.md", Some("README.md")),
        (".env", Some(".env")),
        ("*.lock", Some("*.lock")),
        ("src/**/*.test.ts", Some("src/**/*.test.ts")),
        ("No new helper files", None),
        ("Don't change how dates are stored", None),
        ("docs", None),
        ("/etc/hosts", None),
        ("~/notes.md", None),
        ("../other/x.ts", None),
        ("https://example.com/x", None),
        ("e.g.", None),
        ("", None),
    ];

    /// (pattern, file, matches).
    const MATCH: &[(&str, &str, bool)] = &[
        ("src/core/", "src/core/a.ts", true),
        ("src/core/", "src/core/deep/b.ts", true),
        ("src/core/", "src/corex/a.ts", false),
        ("src/core/", "src/ui/b.ts", false),
        ("src/core", "src/core/a.ts", true),
        ("src/core", "src/core", true),
        ("web/app.ts", "web/app.ts", true),
        ("web/app.ts", "web/app.tsx", false),
        ("README.md", "README.md", true),
        ("README.md", "docs/README.md", true),
        ("*.lock", "bun.lock", true),
        ("*.lock", "sub/Cargo.lock", true),
        ("*.lock", "lock.ts", false),
        ("src/*/x.ts", "src/a/x.ts", true),
        ("src/*/x.ts", "src/a/b/x.ts", false),
        ("src/**/x.ts", "src/a/b/x.ts", true),
        ("src/**/*.test.ts", "src/a/b.test.ts", true),
        ("src/**/*.test.ts", "src/b.test.ts", true),
        ("src/*", "src/a/b.ts", true),
    ];

    #[test]
    fn sorts_lines_like_the_page() {
        for (line, want) in CLASSIFY {
            assert_eq!(classify(line).as_deref(), *want, "line {line:?}");
        }
    }

    #[test]
    fn matches_files_and_folders() {
        for (p, f, want) in MATCH {
            assert_eq!(matches(p, f), *want, "{p} vs {f}");
        }
    }

    #[test]
    fn normalizes_text_or_lines() {
        assert_eq!(normalize(Some(&json!("  src/core/ \n\n No new helper files  \n"))), ["src/core/", "No new helper files"]);
        assert_eq!(normalize(Some(&json!(["a.ts", "", "  b/ "]))), ["a.ts", "b/"]);
        assert!(normalize(Some(&json!(3))).is_empty());
        assert!(normalize(None).is_empty());
        let many: Vec<String> = (0..80).map(|i| format!("f{i}.ts")).collect();
        assert_eq!(normalize(Some(&json!(many))).len(), MAX_LINES);
        assert_eq!(normalize(Some(&json!("x".repeat(400)))).first().unwrap().len(), MAX_LINE_CHARS);
    }

    /// The ticket's acceptance example: `src/core/` and a rule; the run changed one file inside and one outside.
    #[test]
    fn the_acceptance_example() {
        let lines = vec!["src/core/".to_string(), "No new helper files".to_string()];
        let files = vec!["src/ui/b.ts".to_string(), "src/core/a.ts".to_string()];
        assert_eq!(crossed(&lines, &files), [("src/core/a.ts".to_string(), "src/core/".to_string())]);
        let v = check_value(&lines, &files, "changes", "t");
        assert_eq!(v, json!({ "at": "t", "crossed": [{ "file": "src/core/a.ts", "line": "src/core/" }], "moreCrossed": 0, "changed": 2, "from": "changes" }));
        assert!(has_checked(&lines));
        assert!(!has_checked(&["No new helper files".to_string()]));
    }

    #[test]
    fn the_prompt_names_every_line() {
        let t = crate::prompts::types::Ticket { dont_touch: Some(vec!["src/core/".into(), "No new helper files".into()]), ..Default::default() };
        let s = crate::prompts::rules::dont_touch_section(&t);
        assert!(s.contains("# Don't touch"));
        assert!(s.contains("files and folders") && s.contains("`src/core/`"));
        assert!(s.contains("\n- No new helper files\n"));
        assert_eq!(crate::prompts::rules::dont_touch_section(&crate::prompts::types::Ticket::default()), "");
    }
}
