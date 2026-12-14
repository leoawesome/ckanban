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

use serde_json::{Map, Value, json};

use super::{Fault, SignIn, TOOL_NAME, field, shape, text_of};
use crate::outside::{Answer, Call};
use ckanban_board::runs::connections::{Connections, RunConnections};

/// What a run with no live claim hears.
pub(super) const NO_CLAIM: &str = "This run can't use connections any more: its time to use them ended. Start the ticket again to get them back.";

impl SignIn {
    /// What a run on `board` with `ai` gets now (blocking: reads the small passes file). Claude runs leave out a
    /// claude.ai connector one of these replaces (same address), and a name Claude's own settings already use gets
    /// `-ckanban`.
    pub(super) fn offer(&self, claims: &Connections, board: &str, ai: &str, run_key: &str) -> RunConnections {
        let all = self.store.read();
        let picked: Vec<&Map<String, Value>> = all
            .iter()
            .filter_map(Value::as_object)
            .filter(|p| shape::is_connection(p) && text_of(p.get("status")) != Some("pending") && shape::ai_on(p, ai) && shape::on_board(p, board))
            .collect();
        let ids: Vec<String> = picked.iter().filter_map(|p| text_of(p.get("id")).map(str::to_string)).collect();
        let Some(secret) = claims.grant(run_key, board, ai, &ids) else { return RunConnections::default() };
        let claude = if ai == "claude" { self.claude_servers() } else { Vec::new() };
        let mut out = RunConnections::default();
        for p in picked {
            let id = field(p, "id");
            let mut name = shape::slug_of(p);
            if claude.iter().any(|s| s.get("name").and_then(Value::as_str) == Some(name.as_str()) && s.get("scope").and_then(Value::as_str) != Some("claude.ai")) {
                name = format!("{name}-ckanban");
            }
            let server = json!({ "command": self.exe, "args": ["connection-mcp", "--id", id, "--claim", secret] });
            out.servers.insert(name, server);
            if let Some(url) = text_of(p.get("url")) {
                for s in claude.iter().filter(|s| s.get("scope").and_then(Value::as_str) == Some("claude.ai")) {
                    if s.get("target").and_then(Value::as_str).is_some_and(|t| shape::same_address(t, url))
                        && let Some(n) = s.get("name").and_then(Value::as_str)
                    {
                        let prefix = ckanban_board::runs::connectors::connector_tool_prefix(n);
                        if !out.hide_tools.contains(&prefix) {
                            out.hide_tools.push(prefix);
                        }
                    }
                }
            }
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
