//! The user's routes for remote agents (contracts/api.md "Remote agents"), all user only:
//! - `GET /api/remote-agents`: `{enabled, address, agents}`; `enabled` is the board's Cloudflare address being ready,
//!   `address` `https://<its host name>/mcp` (else null). Revoked agents are listed too, with `revokedAt`.
//! - `POST /api/remote-agents {name}`: `{agent, key}`; the key is in this answer only.
//! - `DELETE /api/remote-agents/:id`: revokes the key at once; the agent and its log stay (404 when already revoked).
//! - `GET /api/remote-agents/:id/log?before=<at>`: `{entries, next}`, newest first, a page at a time (also for a
//!   revoked agent).
//!
//! Refused before anything else: a board run, huddle helper or remote agent's board call (403), then any caller that
//! isn't the user (403 `userOnly`: on this Mac the user's own browser, on the phone listener the owner's phone through
//! Tailscale, on the Cloudflare gate port the board's own connector). The two GETs check only the caller, not the
//! Origin, which a browser leaves out of a same-origin GET (`guard::user_reads`). A remote agent never reaches these routes: its key opens `/mcp`
//! only, and the board calls its tools make come from the daemon itself, which is never the user.

use std::sync::Arc;

use serde_json::{Value, json};

use super::Store;

/// The routes' paths: `/api/remote-agents` and below.
pub fn claims(path: &str) -> bool {
    path == "/api/remote-agents" || path.starts_with("/api/remote-agents/")
}

/// One request, already past the board's gate (Host, the Origin of a change).
pub struct Call<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub query: &'a str,
    pub body: &'a [u8],
    /// Sent by a board run or a huddle helper (`x-ckanban-run`, `x-ckanban-huddle-agent`).
    pub from_run: bool,
    /// The content type is JSON.
    pub json: bool,
    /// The Cloudflare address's host name when it is ready.
    pub host: Option<String>,
}

/// The answer: status and JSON. `user` is asked only once the run check passed (it may run lsof).
pub async fn answer<F>(store: &Arc<Store>, call: &Call<'_>, user: F) -> (u16, Value)
where
    F: std::future::Future<Output = bool>,
{
    let rest = call.path.strip_prefix("/api/remote-agents").unwrap_or("");
    let parts: Vec<&str> = rest.split('/').filter(|p| !p.is_empty()).collect();
    let known = matches!((call.method, parts.as_slice()), ("GET", []) | ("POST", []) | ("DELETE", [_]) | ("GET", [_, "log"]));
    if !known {
        return (404, json!({ "error": "not found" }));
    }
    if call.from_run {
        return (403, json!({ "error": "board runs can't see or change remote agents" }));
    }
    if !user.await {
        return (403, json!({ "error": crate::guard::refusal("Managing remote agents") }));
    }
    match (call.method, parts.as_slice()) {
        ("GET", []) => (200, json!({ "enabled": call.host.is_some(), "address": call.host.as_ref().map(|h| format!("https://{h}/mcp")), "agents": store.list().iter().map(super::Agent::view).collect::<Vec<_>>() })),
        ("POST", []) => {
            if !call.json {
                return (415, json!({ "error": "content-type must be application/json" }));
            }
            let body: Value = serde_json::from_slice(call.body).unwrap_or(Value::Null);
            let Some(name) = body.get("name").and_then(Value::as_str) else { return (400, json!({ "error": "name is required" })) };
            let (store, name) = (store.clone(), name.to_string());
            match tokio::task::spawn_blocking(move || store.create(&name)).await {
                Ok(Ok((agent, key))) => (201, json!({ "agent": agent.view(), "key": key })),
                Ok(Err((status, e))) => (status, json!({ "error": e })),
                Err(e) => (500, json!({ "error": e.to_string() })),
            }
        }
        ("DELETE", [id]) => {
            let (store, id) = (store.clone(), id.to_string());
            match tokio::task::spawn_blocking(move || store.revoke(&id)).await {
                Ok(Ok(true)) => (200, json!({ "ok": true })),
                Ok(Ok(false)) => (404, json!({ "error": "no such remote agent, or it is already revoked" })),
                Ok(Err(e)) => (500, json!({ "error": format!("the key is revoked, but the list couldn't be saved: {e}") })),
                Err(e) => (500, json!({ "error": e.to_string() })),
            }
        }
        ("GET", [id, "log"]) => {
            if !store.list().iter().any(|a| a.id == *id) {
                return (404, json!({ "error": "no such remote agent" }));
            }
            let before = crate::routes::query_param(call.query, "before").filter(|b| !b.is_empty());
            let (store, id) = (store.clone(), id.to_string());
            match tokio::task::spawn_blocking(move || store.log_page(&id, before.as_deref())).await {
                Ok((entries, next)) => (200, json!({ "entries": entries, "next": next })),
                Err(e) => (500, json!({ "error": e.to_string() })),
            }
        }
        _ => (404, json!({ "error": "not found" })),
    }
}
