//! Runs reaching a connection: the offer at a run's start and `POST /api/connection-call`, checked on every call.
//!
//! A run gets one stdio tool server per connection on for its AI and board (`ckanban-rs connection-mcp --id <id>
//! --claim <secret>`, `cli/connection_mcp.rs`). That program holds no token and no address: it sends each `tools/list`
//! and `tools/call` here, and the daemon checks, on every call:
//! 1. the local listener only (never the phone or Cloudflare door);
//! 2. a live claim (minted for the run at its start, gone when it ends; nothing a caller says about itself counts);
//! 3. the connection among the ones the run was offered;
//! 4. the connection read again from the file: it exists, it is on for the claim's AI and board now (a switch turned
//!    off mid-run counts from the next call);
//! 5. a tool name, then the call with the saved sign-in (`with_client`), the answer as the service sent it.
//!
//! The sign-in itself never leaves the daemon: not in the program's arguments, the run's environment or settings.

use std::sync::Arc;

use serde_json::{Value, json};

use super::{Fault, SignIn, TOOL_NAME, field, shape, text_of};
use crate::outside::{Answer, Call};
use ckanban_board::runs::connections::{Connections, RunConnections};

/// What a run with no live claim hears.
pub(super) const NO_CLAIM: &str = "This run can't use connections any more: its time to use them ended. Start the ticket again to get them back.";

impl SignIn {
    /// What a run on `board` with `ai` gets now (blocking: reads the small passes file); see `pick`.
    pub(super) fn offer(&self, claims: &Connections, board: &str, ai: &str, run_key: &str) -> RunConnections {
        let all = self.store.read();
        let claude = if ai == "claude" { self.claude_servers() } else { Vec::new() };
        let (picked, hide_tools) = pick(&all, board, ai, &claude);
        let ids: Vec<String> = picked.iter().map(|(id, _)| id.clone()).collect();
        let Some(secret) = claims.grant(run_key, board, ai, &ids) else { return RunConnections::default() };
        let mut out = RunConnections { hide_tools, ..Default::default() };
        for (id, name) in picked {
            out.servers.insert(name, json!({ "command": self.exe, "args": ["connection-mcp", "--id", id, "--claim", secret] }));
        }
        out
    }

    /// `POST /api/connection-call {claim, connection, method, params}`: 200 with the JSON-RPC result, 403 with the
    /// reason, 502 for the service's error (masked by the router as every answer).
    pub(super) async fn connection_call(self: &Arc<Self>, c: &Call<'_>) -> Result<Answer, Answer> {
        if c.method != "POST" {
            return Err(Answer::error(404, "not found"));
        }
        if !c.local {
            return Err(Answer::error(403, "Connections are only for runs on the computer ckanban runs on"));
        }
        let b = super::super::body_json(c.body)?;
        let s = |k: &str| b.get(k).and_then(Value::as_str).unwrap_or("");
        let Some(claim) = self.claims.get().and_then(|cl| cl.check(s("claim"))) else {
            return Err(Answer::error(403, NO_CLAIM));
        };
        let id = s("connection").to_string();
        if !claim.ids.iter().any(|i| *i == id) {
            return Err(Answer::error(403, "This run wasn't given that connection."));
        }
        let pid = id.clone();
        let p = self.blocking(move |st| st.get(&pid)).await.filter(shape::is_connection);
        let Some(p) = p else { return Err(Answer::error(403, "That connection was removed from Connections.")) };
        let name = field(&p, "name");
        if !shape::ai_on(&p, &claim.ai) {
            return Err(Answer::error(403, format!("{name} is off for {}. Turn it on in Connections.", shape::ai_name(&claim.ai))));
        }
        if !shape::on_board(&p, &claim.board) {
            return Err(Answer::error(403, format!("{name} is off for {} on this board. Turn it on in Connections.", shape::ai_name(&claim.ai))));
        }
        let params = b.get("params").cloned().unwrap_or(Value::Null);
        let r = match s("method") {
            "tools/list" => self.tools_raw(&id).await.map(|tools| json!({ "tools": tools })),
            "tools/call" => {
                let tool = params.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                if !TOOL_NAME.is_match(&tool) {
                    return Err(Answer::error(400, "That isn't a tool name"));
                }
                let args = match params.get("arguments") {
                    Some(Value::Object(o)) => Value::Object(o.clone()),
                    _ => json!({}),
                };
                let r = self
                    .with_client(&id, &|c| {
                        let (tool, args) = (tool.clone(), args.clone());
                        Box::pin(async move { c.call_raw(&tool, args).await })
                    })
                    .await;
                // A tool the kept list doesn't have any more (the service changed): the list is fetched again next time.
                if r.is_err() {
                    self.tool_cache.lock().remove(&id);
                }
                r
            }
            _ => return Err(Answer::error(400, "method must be tools/list or tools/call")),
        };
        match r {
            Ok(v) => Ok(Answer::Json(200, v)),
            Err(f @ Fault::Pass { .. }) => Err(f.answer()),
            Err(f) => Err(Answer::error(502, format!("{name}: {}", self.mask(f.message()).await))),
        }
    }
}

/// The connections a run on `board` with `ai` gets, as (id, server name), and the claude.ai connector prefixes a
/// Claude run leaves out. Only connected ones on for that AI and board count: a pending or "needs sign-in again" one
/// is neither offered nor hides its claude.ai twin. A Claude run doesn't get a program from Claude's own settings
/// (`claudeName`) again: Claude starts it from its settings already. Names are the unique slugs (`shape::slugs`); one
/// Claude's own settings use gets `-ckanban`, and a clash among these gets a number.
pub(super) fn pick(all: &[Value], board: &str, ai: &str, claude: &[Value]) -> (Vec<(String, String)>, Vec<String>) {
    let slugs = shape::slugs(all);
    let mut picked: Vec<(String, String)> = Vec::new();
    let mut hide: Vec<String> = Vec::new();
    for p in all.iter().filter_map(Value::as_object) {
        if !(shape::is_connection(p) && shape::connected(p) && shape::ai_on(p, ai) && shape::on_board(p, board)) {
            continue;
        }
        if ai == "claude" && text_of(p.get("kind")) == Some("local") && text_of(p.get("claudeName")).is_some_and(|n| !n.is_empty()) {
            continue;
        }
        let id = field(p, "id");
        let base = slugs.iter().find(|(i, _)| *i == id).map(|(_, s)| s.clone()).unwrap_or_else(|| shape::slug_of(p));
        let own = |n: &str| claude.iter().any(|s| s.get("name").and_then(Value::as_str) == Some(n) && s.get("scope").and_then(Value::as_str) != Some("claude.ai"));
        let base = if own(&base) { format!("{base}-ckanban") } else { base };
        let mut name = base.clone();
        let mut i = 2;
        while picked.iter().any(|(_, n)| *n == name) || own(&name) {
            name = format!("{base}-{i}");
            i += 1;
        }
        picked.push((id, name));
        if let Some(url) = text_of(p.get("url")) {
            for s in claude.iter().filter(|s| s.get("scope").and_then(Value::as_str) == Some("claude.ai")) {
                if s.get("target").and_then(Value::as_str).is_some_and(|t| shape::same_address(t, url))
                    && let Some(n) = s.get("name").and_then(Value::as_str)
                {
                    let prefix = ckanban_board::runs::connectors::connector_tool_prefix(n);
                    if !hide.contains(&prefix) {
                        hide.push(prefix);
                    }
                }
            }
        }
    }
    (picked, hide)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(v: &(Vec<(String, String)>, Vec<String>)) -> Vec<(&str, &str)> {
        v.0.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect()
    }

    #[test]
    fn only_connected_ones_are_offered_and_hide_their_claude_ai_twin() {
        let on = json!({ "claude": true, "codex": true, "gemini": true, "grok": true });
        let notion = "https://mcp.notion.com/mcp";
        let claude = vec![json!({ "name": "claude.ai Notion", "scope": "claude.ai", "target": notion })];
        for status in ["pending", "needs_reconnect"] {
            let all = vec![json!({ "id": "n1", "kind": "mcp", "name": "Notion", "url": notion, "status": status, "ais": on })];
            let r = pick(&all, "b", "claude", &claude);
            assert!(r.0.is_empty() && r.1.is_empty(), "{status}: {r:?}");
        }
        let all = vec![json!({ "id": "n1", "kind": "mcp", "name": "Notion", "url": notion, "status": "connected", "ais": on })];
        let r = pick(&all, "b", "claude", &claude);
        assert_eq!(names(&r), vec![("n1", "notion")]);
        assert_eq!(r.1, vec!["mcp__claude_ai_Notion".to_string()]);
    }

    #[test]
    fn names_are_unique_in_a_run() {
        let on = json!({ "claude": true, "codex": true, "gemini": true, "grok": true });
        let all = vec![
            json!({ "id": "a", "kind": "key", "url": "https://a.example/mcp", "name": "Notes", "status": "connected", "ais": on }),
            json!({ "id": "b", "kind": "key", "url": "https://b.example/mcp", "name": "Notes", "status": "connected", "ais": on }),
            json!({ "id": "c", "kind": "key", "url": "https://c.example/mcp", "name": "Docs", "slug": "docs", "status": "connected", "ais": on }),
            json!({ "id": "d", "kind": "key", "url": "https://d.example/mcp", "name": "x", "slug": "docs-ckanban", "status": "connected", "ais": on }),
        ];
        assert_eq!(names(&pick(&all, "b", "codex", &[])), vec![("a", "notes"), ("b", "notes-2"), ("c", "docs"), ("d", "docs-ckanban")]);
        // Claude has its own "docs": that one becomes docs-ckanban, so the one already named so gets a number.
        let claude = vec![json!({ "name": "docs", "scope": "user", "transport": "stdio" })];
        assert_eq!(names(&pick(&all, "b", "claude", &claude)), vec![("a", "notes"), ("b", "notes-2"), ("c", "docs-ckanban"), ("d", "docs-ckanban-2")]);
    }

    #[test]
    fn a_program_from_claudes_settings_reaches_claude_once() {
        let on = json!({ "claude": true, "codex": true, "gemini": true, "grok": true });
        let all = vec![json!({ "id": "l1", "kind": "local", "name": "files", "claudeName": "files", "status": "connected", "ais": on })];
        let claude = vec![json!({ "name": "files", "scope": "user", "transport": "stdio" })];
        assert!(pick(&all, "b", "claude", &claude).0.is_empty());
        assert_eq!(names(&pick(&all, "b", "codex", &[])), vec![("l1", "files")]);
    }
}
