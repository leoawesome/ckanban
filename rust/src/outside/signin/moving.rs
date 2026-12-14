//! Moving a board's own online tools into the connection list, once, at the daemon's start (contracts/data-files.md,
//! `connections-moved.json`).
//!
//! Each `profiles/<board>/board-tools.json` online server (`http`, or no type with a `url`) becomes a connection for
//! that board, on for every AI: a static `Authorization: Bearer <key>` header becomes a key for the server; anything
//! else is a sign-in the board keeps from now on (`pending`: the old one sat in Claude's own store, which the other AIs
//! can't use), with other headers kept (secret) in `headers`. Programs on this computer and old-style `sse` servers
//! stay in `board-tools.json` and keep going to runs as before.
//!
//! Safe to repeat and to cut off at any point: a backup of each file is kept (`board-tools.json.bak-<date>`, never
//! overwritten), an entry already moved (`movedFrom` "<board>/<name>") is never added twice, the board file is
//! rewritten only after the list was saved, and `connections-moved.json` is written last, so a restart halfway
//! repeats only what isn't done.

use std::path::Path;

use serde_json::{Map, Value, json};

use super::shape;
use crate::passes::{self as front, FileLock, PASSES_FILE};

pub const MOVED_FILE: &str = "connections-moved.json";
const BOARD_TOOLS: &str = "board-tools.json";
/// What a moved sign-in says until the user signs in again.
pub const SIGN_IN_AGAIN: &str = "Sign in again: the board now keeps this sign-in, so every AI can use it.";

/// Whether a board tool is an online server this list can take (streamable HTTP).
fn movable(e: &Map<String, Value>) -> bool {
    let url = e.get("url").and_then(Value::as_str).is_some_and(|u| !u.is_empty());
    match e.get("type").and_then(Value::as_str) {
        Some("http") => url,
        None => url && e.get("command").is_none(),
        _ => false,
    }
}

/// The connection a board tool becomes.
fn connection_of(board: &str, name: &str, e: &Map<String, Value>, all: &[Value], now: &str) -> Map<String, Value> {
    let url = e.get("url").and_then(Value::as_str).unwrap_or("").to_string();
    let mut headers: Map<String, Value> = e.get("headers").and_then(Value::as_object).cloned().unwrap_or_default();
    headers.retain(|_, v| v.is_string());
    let auth_key = headers.keys().find(|k| k.eq_ignore_ascii_case("authorization")).cloned();
    let bearer = auth_key.as_ref().and_then(|k| headers.get(k)).and_then(Value::as_str).and_then(|v| v.strip_prefix("Bearer ").map(str::to_string));
    let mut p = Map::new();
    p.insert("id".into(), json!(front::new_id()));
    p.insert("name".into(), json!(name));
    p.insert("slug".into(), json!(shape::unique_slug(&shape::slugify(name), all, None)));
    p.insert("claudeName".into(), Value::Null);
    p.insert("url".into(), json!(url));
    match bearer.filter(|b| !b.trim().is_empty()) {
        Some(key) => {
            if let Some(k) = &auth_key {
                headers.remove(k);
            }
            p.insert("kind".into(), json!("key"));
            p.insert("secret".into(), json!(key.trim()));
            p.insert("status".into(), json!("connected"));
            p.insert("error".into(), Value::Null);
        }
        None => {
            p.insert("kind".into(), json!("mcp"));
            p.insert("status".into(), json!("pending"));
            p.insert("error".into(), json!(SIGN_IN_AGAIN));
        }
    }
    if !headers.is_empty() {
        p.insert("headers".into(), Value::Object(headers));
    }
    p.insert("ais".into(), shape::ais_json([true; 4]));
    p.insert("automations".into(), json!(true));
    p.insert("boards".into(), json!([board]));
    p.insert("movedFrom".into(), json!(format!("{board}/{name}")));
    p.insert("createdAt".into(), json!(now));
    p
}

/// Moves every board's online tools into the list once. Returns how many were added this time. Blocking.
pub fn move_board_tools(root: &Path, notify: &front::Notify) -> Result<usize, String> {
    if root.join(MOVED_FILE).exists() {
        return Ok(0);
    }
    let dir = ckanban_core::DataDir::new(root.to_path_buf());
    let now = ckanban_core::time::iso(ckanban_core::time::now_ms());
    let day: String = now.chars().take(10).filter(|c| c.is_ascii_digit()).collect();
    let mut added = 0;
    let mut moved_total = 0;
    for p in dir.list_profiles().map_err(|e| e.to_string())? {
        let Some(slug) = p.slug().map(str::to_string) else { continue };
        let file = dir.profile_dir(&slug).join(BOARD_TOOLS);
        let tools = crate::outside::mcp::parse::read_board_tools(&file);
        let online: Vec<(String, Map<String, Value>)> =
            tools.iter().filter_map(|(k, v)| v.as_object().filter(|e| movable(e)).map(|e| (k.clone(), e.clone()))).collect();
        if online.is_empty() {
            continue;
        }
        // 1. A backup of the file as it was (kept; one per day at most, never overwritten).
        let bak = dir.profile_dir(&slug).join(format!("{BOARD_TOOLS}.bak-{day}"));
        if !bak.exists() {
            let bytes = std::fs::read(&file).map_err(|e| format!("{}: {e}", file.display()))?;
            ckanban_core::datafile::write_text(&bak, &bytes, ckanban_core::datafile::Replace::Atomic, true).map_err(|e| format!("{}: {e}", bak.display()))?;
        }
        // 2. Into the list, under the passes lock; one already moved is skipped.
        {
            let pfile = root.join(PASSES_FILE);
            let _lock = FileLock::take(&pfile).map_err(|e| format!("can't lock {PASSES_FILE}: {e}"))?;
            let mut all = read_all(&pfile)?;
            let mut changed = false;
            for (name, e) in &online {
                let from = format!("{slug}/{name}");
                if all.iter().any(|x| x.get("movedFrom").and_then(Value::as_str) == Some(from.as_str())) {
                    continue;
                }
                let c = connection_of(&slug, name, e, &all, &now);
                all.push(Value::Object(c));
                changed = true;
                added += 1;
            }
            if changed {
                front::write_passes(&pfile, &all).map_err(|e| e.to_string())?;
            }
        }
        if added > 0 {
            notify(PASSES_FILE);
        }
        // 3. The board file without them (programs and sse servers stay).
        let mut rest = tools.clone();
        for (name, _) in &online {
            rest.remove(name);
        }
        crate::outside::mcp::parse::write_board_tools(&file, &rest).map_err(|e| format!("{}: {e}", file.display()))?;
        moved_total += online.len();
    }
    // 4. Done: never again.
    ckanban_core::datafile::write_json(&root.join(MOVED_FILE), &json!({ "movedAt": now, "count": moved_total }), ckanban_core::datafile::formats::PROFILE)
        .map_err(|e| e.to_string())?;
    Ok(added)
}

/// Every pass in the file (missing: none). Unlike the routes' read, a file that exists but can't be read stops the
/// move rather than writing over it.
fn read_all(file: &Path) -> Result<Vec<Value>, String> {
    match std::fs::read(file) {
        Ok(t) => {
            let v: Value = serde_json::from_slice(&t).map_err(|e| format!("{PASSES_FILE} can't be read: {e}"))?;
            Ok(v.get("passes").and_then(Value::as_array).cloned().unwrap_or_default())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("{PASSES_FILE}: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn board(root: &Path, slug: &str, tools: Value) {
        let d = root.join("profiles").join(slug);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("profile.json"), json!({ "slug": slug, "name": slug.to_uppercase(), "path": "/tmp" }).to_string()).unwrap();
        std::fs::write(d.join(BOARD_TOOLS), json!({ "mcpServers": tools }).to_string()).unwrap();
    }

    fn passes(root: &Path) -> Vec<Value> {
        read_all(&root.join(PASSES_FILE)).unwrap()
    }

    #[test]
    fn online_board_tools_move_once_and_programs_stay() {
        let root = std::env::temp_dir().join(format!("ck-move-{}-{}", std::process::id(), front::new_id()));
        board(&root, "rb", json!({
            "notion": { "type": "http", "url": "https://mcp.notion.com/mcp" },
            "jira": { "type": "http", "url": "https://jira.example/mcp", "headers": { "Authorization": "Bearer jira-secret-123", "X-Site": "acme" } },
            "old": { "type": "sse", "url": "https://old.example/sse" },
            "local": { "type": "stdio", "command": "/bin/echo", "args": [] },
            "bare": { "url": "https://bare.example/mcp" }
        }));
        board(&root, "empty", json!({ "p": { "command": "/bin/echo" } }));
        // An unrelated pass is kept as it is.
        front::write_passes(&root.join(PASSES_FILE), &[json!({ "id": "keep", "kind": "key", "envName": "A_KEY", "secret": "x", "board": "rb", "extra": 1 })]).unwrap();
        let n = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let n2 = n.clone();
        let notify: front::Notify = Arc::new(move |_| {
            n2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        });
        assert_eq!(move_board_tools(&root, &notify).unwrap(), 3);
        let all = passes(&root);
        assert_eq!(all.len(), 4);
        assert_eq!(all[0]["extra"], 1);
        let by = |from: &str| all.iter().find(|p| p["movedFrom"] == from).unwrap().clone();
        let notion = by("rb/notion");
        assert_eq!((notion["kind"].clone(), notion["status"].clone(), notion["error"].clone()), (json!("mcp"), json!("pending"), json!(SIGN_IN_AGAIN)));
        assert_eq!((notion["boards"].clone(), notion["ais"]["grok"].clone(), notion["slug"].clone()), (json!(["rb"]), json!(true), json!("notion")));
        let jira = by("rb/jira");
        assert_eq!((jira["kind"].clone(), jira["secret"].clone(), jira["status"].clone()), (json!("key"), json!("jira-secret-123"), json!("connected")));
        assert_eq!(jira["headers"], json!({ "X-Site": "acme" }));
        assert_eq!(by("rb/bare")["kind"], "mcp");
        // The board file keeps the program and the old-style server; the backup has everything.
        let left = crate::outside::mcp::parse::read_board_tools(&root.join("profiles/rb").join(BOARD_TOOLS));
        let mut names: Vec<&String> = left.keys().collect();
        names.sort();
        assert_eq!(names, ["local", "old"]);
        let baks: Vec<_> = std::fs::read_dir(root.join("profiles/rb")).unwrap().filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().starts_with("board-tools.json.bak-")).collect();
        assert_eq!(baks.len(), 1);
        assert!(std::fs::read_to_string(baks[0].path()).unwrap().contains("jira-secret-123"));
        assert_eq!(std::fs::metadata(baks[0].path()).unwrap().permissions().mode() & 0o777, 0o600);
        let marker: Value = serde_json::from_slice(&std::fs::read(root.join(MOVED_FILE)).unwrap()).unwrap();
        assert_eq!(marker["count"], 3);
        // Again: nothing.
        assert_eq!(move_board_tools(&root, &notify).unwrap(), 0);
        assert_eq!(passes(&root).len(), 4);
        // Cut off before the marker (and before the board file was rewritten): repeating adds nothing twice.
        std::fs::remove_file(root.join(MOVED_FILE)).unwrap();
        board(&root, "rb", json!({ "notion": { "type": "http", "url": "https://mcp.notion.com/mcp" }, "local": { "command": "/bin/echo" } }));
        assert_eq!(move_board_tools(&root, &notify).unwrap(), 0);
        assert_eq!(passes(&root).len(), 4);
        let left = crate::outside::mcp::parse::read_board_tools(&root.join("profiles/rb").join(BOARD_TOOLS));
        assert_eq!(left.keys().collect::<Vec<_>>(), ["local"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    use std::os::unix::fs::PermissionsExt;
}
