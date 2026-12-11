//! `/mcp` on the Cloudflare gate port: the board's MCP tools over Streamable HTTP for remote agents (first Grok),
//! each with its own key (`Authorization: Bearer ckb_...`). The gate (`crate::cf_gate`) sends exactly `/mcp` and
//! `/mcp/...` here before its Cloudflare Access login check, and nothing here ever reaches another route: the tools
//! call the board's own API from the daemon (`crate::mcp`'s shared dispatcher, `Ctx::for_remote`), with the agent's
//! name and none of the key holder's headers.
//!
//! - Every request needs a key that is valid now; anything else is a 401 with a short body. The key is checked first:
//!   a valid key is always served. Only failures count: past ten failed attempts from one client address
//!   (`Cf-Connecting-IP`, else the peer) within ten minutes, further failures from it get 429 until they age out (a
//!   shared address, such as an AI company's servers, never locks out a valid key).
//! - `POST /mcp`: one JSON-RPC message or a batch. Answered as JSON, or as one Server-Sent Event when the client accepts
//!   only `text/event-stream`; 202 with no body when there is nothing to answer. `initialize` opens a session
//!   (`Mcp-Session-Id` on the answer); a request naming a session that isn't this agent's open one gets 404 (the client
//!   then starts again); a request without one is served too.
//! - `GET /mcp`: 405 (the server sends nothing on its own). `DELETE /mcp`: ends the named session.
//! - Revoking a key ends its sessions and every request of it in progress (401); the tool calls it was running are
//!   logged as cut off (`cutOff`), since the board may already have acted on them.
//! - Each tool call is logged for its agent (tool, ticket, board) and counted (`Store::record`).

use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::header::{HeaderValue, ACCEPT, AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE};
use hyper::{Method, Request, Response, StatusCode};
use parking_lot::Mutex;
use regex::Regex;
use serde_json::Value;

use super::{Caller, Store};

type Body = http_body_util::combinators::BoxBody<Bytes, hyper::Error>;

pub const SESSION_HEADER: &str = "mcp-session-id";
/// The client's address as Cloudflare saw it (set by Cloudflare's edge on every request through the tunnel).
const CLIENT_IP_HEADER: &str = "cf-connecting-ip";
const MAX_BODY: usize = 1 << 20;
/// The same refusal reason is logged at most this often.
const LOG_EVERY: Duration = Duration::from_secs(60);

/// The paths this endpoint owns on the gate port: `/mcp` and anything under it.
pub fn claims(path: &str) -> bool {
    path == "/mcp" || path.starts_with("/mcp/")
}

fn answer(status: StatusCode, ctype: &'static str, body: impl Into<Bytes>) -> Response<Body> {
    let mut r = Response::new(Full::new(body.into()).map_err(|never| match never {}).boxed());
    *r.status_mut() = status;
    r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static(ctype));
    r.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r
}

fn text(status: StatusCode, msg: &'static str) -> Response<Body> {
    answer(status, "text/plain; charset=utf-8", msg)
}

fn unauthorized() -> Response<Body> {
    let mut r = text(StatusCode::UNAUTHORIZED, "unauthorized\n");
    r.headers_mut().insert(hyper::header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    r
}

fn note(why: &'static str) {
    static LOGGED: LazyLock<Mutex<Vec<(&'static str, Instant)>>> = LazyLock::new(|| Mutex::new(vec![]));
    let fresh = {
        let mut l = LOGGED.lock();
        l.retain(|(_, at)| at.elapsed() < LOG_EVERY);
        let fresh = !l.iter().any(|(w, _)| *w == why);
        if fresh {
            l.push((why, Instant::now()));
        }
        fresh
    };
    if fresh {
        eprintln!("ckanban-rs: remote agents: refused a /mcp request: {why}");
    }
}

/// `Cf-Connecting-IP` when it is one address, else the peer's address.
pub fn client_ip(h: &hyper::HeaderMap, peer: SocketAddr) -> IpAddr {
    let mut all = h.get_all(CLIENT_IP_HEADER).iter();
    match (all.next(), all.next()) {
        (Some(v), None) => v.to_str().ok().and_then(|s| s.trim().parse().ok()).unwrap_or(peer.ip()),
        _ => peer.ip(),
    }
}

/// The key of `Authorization: Bearer <key>` (exactly one such header).
pub fn bearer(h: &hyper::HeaderMap) -> Option<String> {
    let mut all = h.get_all(AUTHORIZATION).iter();
    let (Some(v), None) = (all.next(), all.next()) else { return None };
    let v = v.to_str().ok()?.trim();
    let (scheme, key) = v.split_once(' ')?;
    (scheme.eq_ignore_ascii_case("bearer") && !key.trim().is_empty()).then(|| key.trim().to_string())
}

/// Every request on `/mcp`. `board_port` is the board's own port, which the tools call.
pub async fn handle(store: &Arc<Store>, board_port: u16, req: Request<hyper::body::Incoming>, peer: SocketAddr) -> Response<Body> {
    let Some(caller) = bearer(req.headers()).and_then(|k| store.check(&k)) else {
        let ip = client_ip(req.headers(), peer);
        if store.blocked(ip) {
            note("too many failed key attempts from one address");
            let mut r = text(StatusCode::TOO_MANY_REQUESTS, "too many failed attempts; try again later\n");
            r.headers_mut().insert(hyper::header::RETRY_AFTER, HeaderValue::from_static("600"));
            return r;
        }
        store.failed(ip);
        note("no valid key");
        return unauthorized();
    };
    if req.uri().path() != "/mcp" {
        return text(StatusCode::NOT_FOUND, "not found\n");
    }
    let session = req.headers().get(SESSION_HEADER).and_then(|v| v.to_str().ok()).map(str::to_string);
    match *req.method() {
        Method::POST => {}
        Method::DELETE => {
            return match session {
                Some(s) if store.close_session(&s, &caller.id) => answer(StatusCode::NO_CONTENT, "text/plain; charset=utf-8", ""),
                _ => text(StatusCode::NOT_FOUND, "no such session\n"),
            };
        }
        _ => {
            let mut r = text(StatusCode::METHOD_NOT_ALLOWED, "method not allowed\n");
            r.headers_mut().insert(hyper::header::ALLOW, HeaderValue::from_static("POST, DELETE"));
            return r;
        }
    }
    if let Some(s) = &session
        && !store.session_ok(s, &caller.id)
    {
        return text(StatusCode::NOT_FOUND, "no such session\n");
    }
    if !crate::routes::json_type(req.headers()) {
        return text(StatusCode::UNSUPPORTED_MEDIA_TYPE, "content-type must be application/json\n");
    }
    let sse = wants_sse(req.headers());
    let body = match Limited::new(req.into_body(), MAX_BODY).collect().await {
        Ok(b) => b.to_bytes(),
        Err(_) => return text(StatusCode::PAYLOAD_TOO_LARGE, "request body too large\n"),
    };
    let id = caller.id.clone();
    // Revoked while it runs: what it was doing is dropped and the client hears 401. Logged first: the board may
    // already have acted on the calls it was running.
    let done = std::sync::Mutex::new(0usize);
    tokio::select! {
        r = serve(store, board_port, caller, &body, session, sse, &done) => r,
        _ = store.revoked(&id) => {
            let skip = done.lock().map(|d| *d).unwrap_or(0);
            log_cut_off(store, &id, &body, skip);
            unauthorized()
        }
    }
}

/// The tool calls of a request cut off by a revoke (those after the first `skip`, which are already logged).
fn log_cut_off(store: &Arc<Store>, agent: &str, body: &[u8], skip: usize) {
    let Ok(msg) = serde_json::from_slice::<Value>(body) else { return };
    let msgs = match msg {
        Value::Array(a) => a,
        m => vec![m],
    };
    for m in msgs.iter().filter(|m| m.get("method").and_then(Value::as_str) == Some("tools/call")).skip(skip) {
        let (tool, ticket) = call_of(m, None);
        store.record(agent, &tool, ticket, None, true);
    }
}

/// Answer as one SSE event only when the client takes SSE and not JSON.
fn wants_sse(h: &hyper::HeaderMap) -> bool {
    let accept: String = h.get_all(ACCEPT).iter().filter_map(|v| v.to_str().ok()).collect::<Vec<_>>().join(",").to_ascii_lowercase();
    let has = |t: &str| accept.split(',').any(|p| p.split(';').next().unwrap_or("").trim() == t);
    has("text/event-stream") && !has("application/json") && !has("*/*") && !has("application/*")
}

/// `done`: how many tool calls are logged so far (for a revoke that cuts the request off).
async fn serve(store: &Arc<Store>, board_port: u16, caller: Caller, body: &[u8], session: Option<String>, sse: bool, done: &std::sync::Mutex<usize>) -> Response<Body> {
    let msg: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(_) => return answer(StatusCode::BAD_REQUEST, "application/json", r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse error"}}"#),
    };
    let (batch, msgs) = match msg {
        Value::Array(a) => (true, a),
        m => (false, vec![m]),
    };
    let initialize = msgs.iter().any(|m| m.get("method").and_then(Value::as_str) == Some("initialize"));
    let agent = caller.id.clone();
    let ctx = crate::mcp::Ctx::for_remote(board_port, caller);
    let mut replies: Vec<String> = vec![];
    for m in &msgs {
        let reply = crate::mcp::handle_message(m, &ctx).await;
        if m.get("method").and_then(Value::as_str) == Some("tools/call") {
            log_call(store, &agent, m, reply.as_deref(), &ctx);
            if let Ok(mut d) = done.lock() {
                *d += 1;
            }
        }
        replies.extend(reply);
    }
    let mut res = if replies.is_empty() {
        answer(StatusCode::ACCEPTED, "text/plain; charset=utf-8", "")
    } else {
        let json = if batch { format!("[{}]", replies.join(",")) } else { replies.remove(0) };
        if sse { answer(StatusCode::OK, "text/event-stream", format!("event: message\ndata: {json}\n\n")) } else { answer(StatusCode::OK, "application/json", json) }
    };
    let sid = match session {
        Some(s) => Some(s),
        None if initialize => Some(store.open_session(&agent)),
        None => None,
    };
    if let Some(v) = sid.and_then(|s| HeaderValue::from_str(&s).ok()) {
        res.headers_mut().insert(SESSION_HEADER, v);
    }
    res
}

static TICKET_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bt_\d{8}_[a-z0-9]{3,12}\b").expect("valid regex"));

/// A tool call for the agent's log: its name, the ticket it named (or the one its answer names first, as a new
/// ticket's), and the board it worked on.
fn log_call(store: &Arc<Store>, agent: &str, m: &Value, reply: Option<&str>, ctx: &crate::mcp::Ctx) {
    let (tool, ticket) = call_of(m, reply);
    let profile = ctx.resolved.lock().ok().and_then(|r| r.clone());
    store.record(agent, &tool, ticket, profile, false);
}

/// A tool call's name and the ticket it named (or the one its answer names first).
fn call_of(m: &Value, reply: Option<&str>) -> (String, Option<String>) {
    let params = m.get("params").cloned().unwrap_or(Value::Null);
    let tool: String = params.get("name").and_then(Value::as_str).unwrap_or("").chars().take(80).collect();
    let args = params.get("arguments").cloned().unwrap_or(Value::Null);
    let named = ["id", "ticket", "ticketId"].iter().find_map(|k| args.get(*k).and_then(Value::as_str)).filter(|s| TICKET_ID.is_match(s)).map(str::to_string);
    (tool, named.or_else(|| reply.and_then(|r| TICKET_ID.find(r)).map(|x| x.as_str().to_string())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(pairs: &[(&'static str, &'static str)]) -> hyper::HeaderMap {
        let mut m = hyper::HeaderMap::new();
        for (k, v) in pairs {
            m.append(*k, HeaderValue::from_static(v));
        }
        m
    }

    #[test]
    fn keys_addresses_and_answers() {
        assert_eq!(bearer(&h(&[("authorization", "Bearer ckb_x")])).as_deref(), Some("ckb_x"));
        assert_eq!(bearer(&h(&[("authorization", "bearer  ckb_x ")])).as_deref(), Some("ckb_x"));
        assert_eq!(bearer(&h(&[("authorization", "Basic ckb_x")])), None);
        assert_eq!(bearer(&h(&[("authorization", "Bearer a"), ("authorization", "Bearer b")])), None);
        assert_eq!(bearer(&h(&[])), None);
        let peer: SocketAddr = "127.0.0.1:5".parse().unwrap();
        assert_eq!(client_ip(&h(&[("cf-connecting-ip", "203.0.113.4")]), peer).to_string(), "203.0.113.4");
        assert_eq!(client_ip(&h(&[("cf-connecting-ip", "junk")]), peer).to_string(), "127.0.0.1");
        assert_eq!(client_ip(&h(&[]), peer).to_string(), "127.0.0.1");
        assert!(wants_sse(&h(&[("accept", "text/event-stream")])));
        assert!(!wants_sse(&h(&[("accept", "application/json, text/event-stream")])));
        assert!(!wants_sse(&h(&[])));
        assert!(claims("/mcp") && claims("/mcp/x") && !claims("/mcpx") && !claims("/api/mcp"));
        assert!(TICKET_ID.is_match("Created t_20261211_vea1 in Backlog"));
    }
}
