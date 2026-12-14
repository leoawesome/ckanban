//! One connection as stored in `automation-passes.json` (`passes[]`), with the defaults an entry written before the
//! connection list gets on read. Nothing here writes: old entries need no rewrite.
//!
//! - `ais`: `{claude, codex, gemini, grok}`; missing: every AI off (the user signed in "for automations" only).
//! - `automations`: missing: on.
//! - `boards`: `"all"` or board slugs; missing: the old one-board `board` field, else `"all"`.
//! - `slug`: the tool server's name in runs, fixed at creation; missing: made from the name.
//!
//! A key with `envName` (the Keys tab: an environment variable for runs and scripts) is not a connection.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value, json};

use crate::js;

/// The AIs a connection can be on for, in the order the window shows them (`provider::CLAUDE`...).
pub const AIS: [&str; 4] = ["claude", "codex", "gemini", "grok"];

/// The AI's name in plain words ("Codex").
pub fn ai_name(id: &str) -> &str {
    match id {
        "claude" => "Claude",
        "codex" => "Codex",
        "gemini" => "Gemini",
        "grok" => "Grok",
        other => other,
    }
}

fn text<'a>(p: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    p.get(k).and_then(Value::as_str)
}

/// Whether this pass shows in the connection list: a sign-in (`mcp`), a program on this computer (`local`) or a key
/// for an online server (`key` with `url`). A key for scripts (`envName`, no `url`) stays in the Keys tab.
pub fn is_connection(p: &Map<String, Value>) -> bool {
    match text(p, "kind") {
        Some("mcp") | Some("local") => true,
        Some("key") => js::truthy(p.get("url")),
        _ => false,
    }
}

/// Which AIs it is on for (missing: none; a missing AI in a partial object: off).
pub fn ais_of(p: &Map<String, Value>) -> [bool; 4] {
    let mut out = [false; 4];
    if let Some(Value::Object(m)) = p.get("ais") {
        for (i, a) in AIS.iter().enumerate() {
            out[i] = m.get(*a) == Some(&Value::Bool(true));
        }
    }
    out
}

pub fn ai_on(p: &Map<String, Value>, ai: &str) -> bool {
    AIS.iter().position(|a| *a == ai).is_some_and(|i| ais_of(p)[i])
}

pub fn ais_json(on: [bool; 4]) -> Value {
    let mut m = Map::new();
    for (i, a) in AIS.iter().enumerate() {
        m.insert((*a).into(), Value::Bool(on[i]));
    }
    Value::Object(m)
}

/// Whether automations may use it (missing: yes; only `false` turns it off).
pub fn automations_of(p: &Map<String, Value>) -> bool {
    p.get("automations") != Some(&Value::Bool(false))
}

/// Where it may be used.
#[derive(Debug, Clone, PartialEq)]
pub enum Boards {
    All,
    Some(Vec<String>),
}

impl Boards {
    pub fn to_json(&self) -> Value {
        match self {
            Boards::All => json!("all"),
            Boards::Some(v) => json!(v),
        }
    }

    pub fn has(&self, slug: &str) -> bool {
        match self {
            Boards::All => true,
            Boards::Some(v) => v.iter().any(|b| b == slug),
        }
    }
}

/// `boards`, else the old `board` field, else all. Anything unreadable in `boards` counts as no board at all, so a
/// broken entry is used nowhere rather than everywhere.
pub fn boards_of(p: &Map<String, Value>) -> Boards {
    match p.get("boards") {
        Some(Value::String(s)) if s == "all" => Boards::All,
        Some(Value::Array(a)) => Boards::Some(a.iter().filter_map(Value::as_str).map(str::to_string).collect()),
        Some(Value::Null) | None => match text(p, "board").filter(|b| !b.is_empty()) {
            Some(b) => Boards::Some(vec![b.to_string()]),
            None => Boards::All,
        },
        Some(_) => Boards::Some(Vec::new()),
    }
}

pub fn on_board(p: &Map<String, Value>, slug: &str) -> bool {
    boards_of(p).has(slug)
}

/// "Notion (work)" -> "notion-work": lowercase letters, digits and dashes, at most 40; "connection" when nothing is
/// left.
pub fn slugify(name: &str) -> String {
    let mut out = String::new();
    for c in name.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let mut out: String = out.trim_matches('-').chars().take(40).collect();
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() { "connection".into() } else { out }
}

static SLUG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,47}$").unwrap());

/// The stored slug when it is a clean one, else one made from the name.
pub fn slug_of(p: &Map<String, Value>) -> String {
    match text(p, "slug").filter(|s| SLUG.is_match(s)) {
        Some(s) => s.to_string(),
        None => slugify(text(p, "name").unwrap_or("")),
    }
}

/// A slug no other connection in `all` has: `base`, then `base-2`, `base-3`...
pub fn unique_slug(base: &str, all: &[Value], except_id: Option<&str>) -> String {
    let taken: Vec<String> = all
        .iter()
        .filter_map(Value::as_object)
        .filter(|p| is_connection(p) && text(p, "id") != except_id)
        .map(slug_of)
        .collect();
    if !taken.iter().any(|t| t == base) {
        return base.to_string();
    }
    (2..).map(|i| format!("{base}-{i}")).find(|s| !taken.contains(s)).expect("a free slug")
}

/// Each connection's slug, unique in the file: a stored clean slug is kept by the first entry that has it; every
/// other entry gets one made from its name (or its taken slug) with `-2`, `-3`... in file order. PATCH stores it, so
/// it stays fixed from then on. Small file: read whole.
pub fn slugs(all: &[Value]) -> Vec<(String, String)> {
    let conns: Vec<&Map<String, Value>> = all.iter().filter_map(Value::as_object).filter(|p| is_connection(p)).collect();
    let mut taken: Vec<String> = Vec::new();
    let mut fixed: Vec<Option<String>> = Vec::new();
    for p in &conns {
        let own = text(p, "slug").filter(|s| SLUG.is_match(s) && !taken.iter().any(|t| t == s)).map(str::to_string);
        if let Some(s) = &own {
            taken.push(s.clone());
        }
        fixed.push(own);
    }
    let mut out = Vec::new();
    for (p, own) in conns.iter().zip(fixed) {
        let slug = own.unwrap_or_else(|| {
            let base = slug_of(p);
            let s = if taken.contains(&base) { (2..).map(|i| format!("{base}-{i}")).find(|s| !taken.contains(s)).expect("a free slug") } else { base };
            taken.push(s.clone());
            s
        });
        out.push((text(p, "id").unwrap_or("").to_string(), slug));
    }
    out
}

/// The slug of the connection with `id` among `all` (`slugs`); its own `slug_of` when it isn't in `all`.
pub fn slug_in(p: &Map<String, Value>, all: &[Value]) -> String {
    let id = text(p, "id").unwrap_or("");
    slugs(all).into_iter().find(|(i, _)| !id.is_empty() && i == id).map(|(_, s)| s).unwrap_or_else(|| slug_of(p))
}

/// Whether it may be offered to runs (and stands in for a claude.ai connector): signed in and working. A pending or
/// "needs sign-in again" one is left out, so a Claude run keeps the claude.ai connector at the same address.
pub fn connected(p: &Map<String, Value>) -> bool {
    text(p, "status") == Some("connected")
}

static READ_SCOPE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^read$|[:.]read$|^read[:.]").unwrap());

/// A sign-in made when the board asked only for read scopes (before the connection list): AIs can't change things
/// there until the user signs in again.
pub fn read_only(p: &Map<String, Value>) -> bool {
    if text(p, "kind") != Some("mcp") {
        return false;
    }
    let scope = p.get("oauth").and_then(|o| o.get("scope")).and_then(Value::as_str).unwrap_or("");
    let scopes: Vec<&str> = scope.split_whitespace().collect();
    !scopes.is_empty() && scopes.iter().all(|s| READ_SCOPE.is_match(s))
}

/// An address as compared with a claude.ai connector's: parsed (host lowercased), without a trailing slash.
pub fn same_address(a: &str, b: &str) -> bool {
    let norm = |s: &str| {
        let s = js::trim(s);
        let s = url::Url::parse(s).map(|u| u.as_str().to_string()).unwrap_or_else(|_| s.to_string());
        s.trim_end_matches('/').to_string()
    };
    !a.is_empty() && !b.is_empty() && norm(a) == norm(b)
}

/// The saved extra headers (`headers`, moved from a board's own tools), as pairs.
pub fn headers_of(p: &Map<String, Value>) -> Vec<(String, String)> {
    match p.get("headers") {
        Some(Value::Object(m)) => m.iter().filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string()))).collect(),
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn old_entries_read_with_defaults() {
        let old = p(json!({ "id": "a", "kind": "mcp", "name": "Linear", "url": "https://mcp.linear.app/mcp", "board": null, "oauth": { "scope": "read" } }));
        assert!(is_connection(&old));
        assert_eq!(ais_of(&old), [false; 4]);
        assert!(automations_of(&old));
        assert_eq!(boards_of(&old), Boards::All);
        assert_eq!(slug_of(&old), "linear");
        assert!(read_only(&old));
        let one = p(json!({ "kind": "key", "url": "https://x.example/mcp", "board": "rocketbots", "name": "X" }));
        assert_eq!(boards_of(&one), Boards::Some(vec!["rocketbots".into()]));
        assert!(!on_board(&one, "kanban"));
        // A key for scripts is no connection.
        assert!(!is_connection(&p(json!({ "kind": "key", "envName": "A_KEY", "board": "b" }))));
    }

    #[test]
    fn new_fields_win() {
        let n = p(json!({ "kind": "mcp", "name": "Notion (work)", "slug": "notion-work", "board": "x", "boards": ["a", "b"], "ais": { "codex": true, "grok": "yes" }, "automations": false, "oauth": { "scope": "read write" } }));
        assert_eq!(ais_of(&n), [false, true, false, false]);
        assert!(ai_on(&n, "codex") && !ai_on(&n, "grok") && !ai_on(&n, "other"));
        assert!(!automations_of(&n));
        assert!(on_board(&n, "b") && !on_board(&n, "x"));
        assert_eq!(slug_of(&n), "notion-work");
        assert!(!read_only(&n));
        assert_eq!(boards_of(&p(json!({ "boards": "all", "board": "x" }))), Boards::All);
        assert_eq!(boards_of(&p(json!({ "boards": 5 }))), Boards::Some(vec![]));
        assert_eq!(ais_json([true, false, true, false]), json!({ "claude": true, "codex": false, "gemini": true, "grok": false }));
    }

    #[test]
    fn slugs() {
        assert_eq!(slugify("Notion (work)"), "notion-work");
        assert_eq!(slugify("  ---  "), "connection");
        assert_eq!(slugify("mcp.linear.app"), "mcp-linear-app");
        assert_eq!(slugify(&"a".repeat(60)).len(), 40);
        let all = vec![json!({ "id": "1", "kind": "mcp", "name": "Notion" }), json!({ "id": "2", "kind": "mcp", "slug": "notion-2", "name": "x" }), json!({ "id": "3", "kind": "key", "envName": "NOTION", "name": "notion-3" })];
        assert_eq!(unique_slug("notion", &all, None), "notion-3");
        assert_eq!(unique_slug("notion", &all, Some("1")), "notion");
        assert_eq!(slug_of(&p(json!({ "slug": "Bad Slug", "name": "Good" }))), "good");
    }

    #[test]
    fn slugs_are_unique_in_the_file() {
        // Two old entries with the same name and no stored slug, one with a taken stored slug, a key for scripts.
        let all = vec![
            json!({ "id": "1", "kind": "mcp", "name": "Linear" }),
            json!({ "id": "2", "kind": "mcp", "name": "Linear" }),
            json!({ "id": "3", "kind": "key", "url": "https://x", "slug": "linear-2", "name": "x" }),
            json!({ "id": "4", "kind": "key", "url": "https://y", "slug": "linear-2", "name": "y" }),
            json!({ "id": "5", "kind": "key", "envName": "LINEAR", "name": "linear" }),
        ];
        let got: Vec<(String, String)> = super::slugs(&all);
        let want: Vec<(String, String)> = [("1", "linear"), ("2", "linear-3"), ("3", "linear-2"), ("4", "linear-2-2")].iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
        assert_eq!(got, want);
        assert_eq!(slug_in(&p(json!({ "id": "2", "name": "Linear" })), &all), "linear-3");
        assert_eq!(slug_in(&p(json!({ "id": "9", "name": "New one" })), &all), "new-one");
    }

    #[test]
    fn addresses() {
        assert!(same_address("https://mcp.notion.com/mcp", "https://MCP.notion.com/mcp/"));
        assert!(!same_address("https://mcp.notion.com/mcp", "https://mcp.notion.com/sse"));
        assert!(!same_address("", ""));
    }
}
