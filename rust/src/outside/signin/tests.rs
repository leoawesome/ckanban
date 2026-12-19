//! The pass routes and calls against local fakes: an online MCP server with its sign-in on 127.0.0.1, and a program
//! on this computer written in sh. Never a real service.

use std::convert::Infallible;
use std::sync::atomic::{AtomicUsize, Ordering};

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Request, Response};

use super::*;
use std::os::unix::fs::PermissionsExt;

/// What the fake service saw and how it behaves.
#[derive(Default)]
struct FakeState {
    /// Requests as "METHOD path" and their bodies.
    seen: Mutex<Vec<(String, String)>>,
    /// Answer tools/list with 401 (the token was revoked).
    revoked: Mutex<bool>,
    /// Answer tools/call with 429 and this retry-after.
    limit: Mutex<Option<String>>,
    /// Answer over an event stream.
    sse: Mutex<bool>,
    /// No registration endpoint in the metadata.
    no_registration: Mutex<bool>,
    /// The token endpoint is down for renewals (503).
    token_down: Mutex<bool>,
    tokens: AtomicUsize,
    /// Answer the next request on a session with 400 "No valid session ID provided" (the service dropped it).
    drop_session: Mutex<bool>,
    /// The Authorization and X-API-Key headers each /mcp request came with.
    auths: Mutex<Vec<(String, String)>>,
}

async fn serve(state: Arc<FakeState>) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let b2 = base.clone();
    let h = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { return };
            let (state, base) = (state.clone(), b2.clone());
            tokio::spawn(async move {
                let svc = hyper::service::service_fn(move |req: Request<Incoming>| {
                    let (state, base) = (state.clone(), base.clone());
                    async move { Ok::<_, Infallible>(fake(req, &state, &base).await) }
                });
                let _ = hyper::server::conn::http1::Builder::new().serve_connection(hyper_util::rt::TokioIo::new(stream), svc).await;
            });
        }
    });
    (base, h)
}

fn reply(status: u16, ctype: &str, body: String) -> Response<Full<Bytes>> {
    let mut r = Response::new(Full::new(Bytes::from(body)));
    *r.status_mut() = hyper::StatusCode::from_u16(status).unwrap();
    r.headers_mut().insert("content-type", ctype.parse().unwrap());
    r
}

async fn fake(req: Request<Incoming>, st: &FakeState, base: &str) -> Response<Full<Bytes>> {
    let (method, path) = (req.method().to_string(), req.uri().path().to_string());
    let auth = req.headers().get("authorization").map(|v| v.to_str().unwrap().to_string()).unwrap_or_default();
    let api_key = req.headers().get("x-api-key").map(|v| v.to_str().unwrap().to_string()).unwrap_or_default();
    let on_session = req.headers().contains_key("mcp-session-id");
    if path == "/mcp" {
        st.auths.lock().push((auth.clone(), api_key.clone()));
    }
    let body = String::from_utf8(req.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
    st.seen.lock().push((format!("{method} {path}"), body.clone()));
    let json = |v: Value| reply(200, "application/json", v.to_string());
    match path.as_str() {
        "/.well-known/oauth-protected-resource/mcp" => json(json!({ "authorization_servers": [base] })),
        "/.well-known/oauth-authorization-server" => {
            let mut m = json!({ "authorization_endpoint": format!("{base}/authorize"), "token_endpoint": format!("{base}/token"), "scopes_supported": ["read", "write"] });
            if !*st.no_registration.lock() {
                m["registration_endpoint"] = json!(format!("{base}/register"));
            }
            json(m)
        }
        "/register" => json(json!({ "client_id": "client-1" })),
        "/token" => {
            let n = st.tokens.fetch_add(1, Ordering::SeqCst) + 1;
            let q: HashMap<String, String> = url::form_urlencoded::parse(body.as_bytes()).into_owned().collect();
            if q.get("grant_type").map(String::as_str) == Some("refresh_token") && *st.token_down.lock() {
                return reply(503, "text/plain", "down".into());
            }
            if q.get("code").map(String::as_str) == Some("bad") {
                return reply(400, "application/json", json!({ "error": "invalid_grant", "error_description": "code expired" }).to_string());
            }
            // The first token runs out at once, so the next use renews it.
            json(json!({ "access_token": format!("access-token-{n:04}"), "refresh_token": "refresh-token-0001", "expires_in": if q.get("grant_type").map(String::as_str) == Some("authorization_code") { 1 } else { 3600 } }))
        }
        "/mcp" if method == "DELETE" => reply(200, "text/plain", String::new()),
        "/mcp" => {
            if !auth.starts_with("Bearer ") && api_key.is_empty() {
                let mut r = reply(401, "text/plain", "no".into());
                r.headers_mut().insert("www-authenticate", "Bearer resource_metadata=\"nowhere\"".parse().unwrap());
                return r;
            }
            let msg: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let id = msg.get("id").cloned().unwrap_or(Value::Null);
            let m = msg["method"].as_str().unwrap_or("");
            if on_session && m != "initialize" && std::mem::take(&mut *st.drop_session.lock()) {
                return reply(400, "application/json", json!({ "jsonrpc": "2.0", "error": { "code": -32000, "message": "Bad Request: No valid session ID provided" }, "id": null }).to_string());
            }
            if m == "tools/call" && msg["params"]["name"] == "forbidden" {
                return reply(403, "text/plain", "this account may not".into());
            }
            if (m == "tools/list" || m == "tools/call") && *st.revoked.lock() {
                return reply(401, "text/plain", "revoked".into());
            }
            if m == "tools/call"
                && let Some(after) = st.limit.lock().clone()
            {
                let mut r = reply(429, "text/plain", "slow down".into());
                r.headers_mut().insert("retry-after", after.parse().unwrap());
                return r;
            }
            let result = match m {
                "initialize" => json!({ "protocolVersion": "2025-03-26", "capabilities": {} }),
                "tools/list" => json!({ "tools": [{ "name": "list_items", "description": "x".repeat(400) }, { "name": "other" }] }),
                "tools/call" => json!({ "content": [{ "type": "text", "text": format!("{{\"got\":{}}}", msg["params"]["arguments"]) }] }),
                _ => return reply(202, "text/plain", String::new()),
            };
            let out = json!({ "jsonrpc": "2.0", "id": id, "result": result });
            if *st.sse.lock() {
                let mut r = reply(200, "text/event-stream", format!("event: message\ndata: {{\"jsonrpc\":\"2.0\",\"method\":\"x\"}}\n\ndata: {out}\n\n"));
                r.headers_mut().insert("mcp-session-id", "s-1".parse().unwrap());
                r
            } else {
                let mut r = json(out);
                r.headers_mut().insert("mcp-session-id", "s-1".parse().unwrap());
                r
            }
        }
        _ => reply(404, "text/plain", "no".into()),
    }
}

struct Env {
    dir: PathBuf,
    sign: Arc<SignIn>,
    notified: Arc<AtomicUsize>,
}

fn env() -> Env {
    let dir = std::env::temp_dir().join(format!("ck-signin-{}-{}", std::process::id(), front::new_id()));
    std::fs::create_dir_all(dir.join("profiles").join("keys")).unwrap();
    std::fs::write(dir.join("profiles").join("keys").join("profile.json"), r#"{"slug":"keys","name":"Keys","path":"/tmp"}"#).unwrap();
    let notified = Arc::new(AtomicUsize::new(0));
    let n = notified.clone();
    let notify: front::Notify = Arc::new(move |_| {
        n.fetch_add(1, Ordering::SeqCst);
    });
    let home = dir.join("home");
    std::fs::create_dir_all(&home).unwrap();
    let sign = SignIn::new(dir.clone(), "http://localhost:4000/api/passes/oauth/callback".into(), notify, home.clone(), home.join(".claude.json"));
    Env { dir, sign, notified }
}

impl Drop for Env {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn allow(_: &str) -> Result<(), Answer> {
    Ok(())
}

fn refuse(what: &str) -> Result<(), Answer> {
    Err(Answer::error(403, crate::guard::refusal(what)))
}

async fn call(e: &Env, method: &str, path: &str, body: Value) -> Answer {
    call_as(e, method, path, body, true, &allow).await
}

async fn call_as(e: &Env, method: &str, path: &str, body: Value, local: bool, user: &(dyn Fn(&str) -> Result<(), Answer> + Send + Sync)) -> Answer {
    let (path, query) = path.split_once('?').unwrap_or((path, ""));
    let parts: Vec<String> = path.trim_start_matches("/api/").split('/').map(str::to_string).collect();
    let body = if body.is_null() { Vec::new() } else { body.to_string().into_bytes() };
    let c = Call { method, parts: &parts, query, body: &body, local, from_run: false, user };
    e.sign.answer(&c).await.expect("a passes route")
}

fn json_of(a: &Answer) -> (u16, Value) {
    match a {
        Answer::Json(s, v) => (*s, v.clone()),
        other => panic!("not JSON: {other:?}"),
    }
}

fn stored(e: &Env) -> Value {
    serde_json::from_slice(&std::fs::read(e.dir.join(PASSES_FILE)).unwrap()).unwrap()
}

#[tokio::test]
async fn keys_and_validation() {
    let e = env();
    let (s, v) = json_of(&call(&e, "POST", "/api/passes", json!({ "kind": "key", "name": "Linear  API", "secret": " lin_api_value_123456 " })).await);
    assert_eq!(s, 201);
    assert_eq!(v["envName"], "LINEAR_API_KEY");
    assert_eq!(v["url"], Value::Null);
    assert!(v.get("secret").is_none());
    let id = v["id"].as_str().unwrap().to_string();
    let p = &stored(&e)["passes"][0];
    let keys: Vec<&String> = p.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["id", "claudeName", "error", "createdAt", "kind", "name", "envName", "secret", "status"]);
    assert_eq!(p["secret"], "lin_api_value_123456");
    assert_eq!(std::fs::metadata(e.dir.join(PASSES_FILE)).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(e.notified.load(Ordering::SeqCst), 1);
    // The same key name again: 409.
    let dup = json_of(&call(&e, "POST", "/api/passes", json!({ "kind": "key", "name": "Linear API", "secret": "x" })).await);
    assert_eq!(dup, (409, json!({ "error": "A key named LINEAR_API_KEY already exists: replace that one instead" })));
    // A key for an online server keeps its address and no key name; not for one board.
    let (s, v) = json_of(&call(&e, "POST", "/api/passes", json!({ "kind": "key", "name": "Srv", "secret": "abcdefgh", "url": "https://srv.example/mcp" })).await);
    assert_eq!((s, v["url"].clone(), v["envName"].clone()), (201, json!("https://srv.example/mcp"), Value::Null));
    macro_rules! bad {
        ($b:expr, $want:expr) => {{
            let (s, v) = json_of(&call(&e, "POST", "/api/passes", $b).await);
            assert_eq!((s, v["error"].as_str().unwrap()), $want);
        }};
    }
    bad!(json!({ "kind": "key", "name": "S", "secret": "abc", "url": "https://x.example", "board": "keys" }), (400, "A key for one board is for its runs and scripts, not for an online server"));
    bad!(json!({ "kind": "key", "name": "S", "secret": "a\nb" }), (400, "The key must be on one line"));
    bad!(json!({ "kind": "key", "secret": "abc" }), (400, "Give the key a name, e.g. Jira"));
    bad!(json!({ "kind": "key", "name": "x", "secret": "abc", "url": "http://x.example" }), (400, "The address must start with https://"));
    bad!(json!({ "kind": "key", "name": "x", "secret": "abc", "envName": "PATH" }), (400, "\"PATH\" can't be used as the key's name for scripts: use capital letters, digits and _"));
    bad!(json!({ "kind": "nope" }), (400, "kind must be \"mcp\", \"key\" or \"local\""));
    bad!(json!({ "kind": "key", "board": "missing" }), (400, "That board doesn't exist"));
    bad!(json!({ "kind": "local" }), (400, "Pick the program from Connections"));
    bad!(json!({ "kind": "local", "claudeName": "gone" }), (404, "gone isn't in Claude's settings any more"));
    // Invalid JSON, the user-only checks.
    let parts = vec!["passes".to_string()];
    let c = Call { method: "POST", parts: &parts, query: "", body: b"{", local: true, from_run: false, user: &allow };
    assert_eq!(json_of(&e.sign.answer(&c).await.unwrap()), (400, json!({ "error": "invalid JSON body" })));
    let refused = json_of(&call_as(&e, "PATCH", &format!("/api/passes/{id}"), json!({ "secret": "y" }), true, &refuse).await);
    assert_eq!(refused.0, 403);
    assert!(refused.1["error"].as_str().unwrap().starts_with("Changing a service's connection for automations is for the user only"));
    assert_eq!(json_of(&call_as(&e, "POST", "/api/passes", json!({}), true, &refuse).await).0, 403);
    // Replace, then remove; a missing pass is 404.
    let (s, v) = json_of(&call(&e, "PATCH", &format!("/api/passes/{id}"), json!({ "secret": "lin_api_new_value_9" })).await);
    assert_eq!((s, v["status"].clone()), (200, json!("connected")));
    assert_eq!(stored(&e)["passes"][0]["secret"], "lin_api_new_value_9");
    assert!(stored(&e)["passes"][0]["savedAt"].is_string());
    assert_eq!(json_of(&call(&e, "PATCH", &format!("/api/passes/{id}"), json!({ "secret": "" })).await).0, 400);
    assert_eq!(call(&e, "DELETE", &format!("/api/passes/{id}"), Value::Null).await, Answer::Empty(204));
    assert_eq!(json_of(&call(&e, "DELETE", &format!("/api/passes/{id}"), Value::Null).await), (404, json!({ "error": "That connection no longer exists" })));
    assert_eq!(json_of(&call(&e, "GET", "/api/passes/x/nope", Value::Null).await), (404, json!({ "error": "not found" })));
    let (s, list) = json_of(&call(&e, "GET", "/api/passes", Value::Null).await);
    assert_eq!((s, list["passes"].as_array().unwrap().len(), list["automations"].clone()), (200, 1, json!(0)));
}

#[tokio::test]
async fn an_online_service_signs_in_lists_tools_renews_and_calls() {
    let e = env();
    let st = Arc::new(FakeState::default());
    let (base, server) = serve(st.clone()).await;
    let (s, v) = json_of(&call(&e, "POST", "/api/passes", json!({ "kind": "mcp", "url": format!("{base}/mcp") })).await);
    assert_eq!(s, 201);
    assert_eq!(v["name"], base.trim_start_matches("http://"));
    assert_eq!(v["status"], "pending");
    let id = v["id"].as_str().unwrap().to_string();
    // Not signed in yet.
    let (s, v) = json_of(&call(&e, "GET", &format!("/api/passes/{id}/tools"), Value::Null).await);
    assert_eq!((s, v["error"].as_str().unwrap()), (502, format!("{} isn't signed in yet: press Connect in Connections", base.trim_start_matches("http://")).as_str()));

    let (s, v) = json_of(&call(&e, "POST", &format!("/api/passes/{id}/authorize"), json!({})).await);
    assert_eq!(s, 200);
    let url = url::Url::parse(v["url"].as_str().unwrap()).unwrap();
    assert!(url.as_str().starts_with(&format!("{base}/authorize?response_type=code&client_id=client-1&redirect_uri=")));
    let q: HashMap<String, String> = url.query_pairs().into_owned().collect();
    // Full access: no scope asked (new sign-ins let AIs change things too).
    assert!(!q.contains_key("scope"));
    assert_eq!(q["code_challenge_method"], "S256");
    assert_eq!(q["resource"], format!("{base}/mcp"));
    let oauth = stored(&e)["passes"][0]["oauth"].clone();
    let keys: Vec<&String> = oauth.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["clientId", "redirectUri", "authorizationEndpoint", "tokenEndpoint", "resource"]);
    let reg = st.seen.lock().iter().find(|(r, _)| r == "POST /register").unwrap().1.clone();
    assert_eq!(reg, r#"{"client_name":"ckanban","redirect_uris":["http://localhost:4000/api/passes/oauth/callback"],"grant_types":["authorization_code","refresh_token"],"response_types":["code"],"token_endpoint_auth_method":"none"}"#);

    // A wrong code: the pass stays pending with the reason.
    let bad = call(&e, "GET", &format!("/api/passes/oauth/callback?state={}&code=bad", q["state"]), Value::Null).await;
    let Answer::Html(502, html) = bad else { panic!("{bad:?}") };
    assert!(html.contains("<h2>Not connected</h2><p>The service refused the sign-in: code expired</p>"), "{html}");
    // The state works once.
    let again = call(&e, "GET", &format!("/api/passes/oauth/callback?state={}&code=good", q["state"]), Value::Null).await;
    assert!(matches!(&again, Answer::Html(400, h) if h.contains("not valid any more")));

    let v = json_of(&call(&e, "POST", &format!("/api/passes/{id}/authorize"), json!({})).await).1;
    let q: HashMap<String, String> = url::Url::parse(v["url"].as_str().unwrap()).unwrap().query_pairs().into_owned().collect();
    let tok = st.seen.lock().iter().filter(|(r, _)| r == "POST /token").count();
    let ok = call(&e, "GET", &format!("/api/passes/oauth/callback?state={}&code=good", q["state"]), Value::Null).await;
    let Answer::Html(200, html) = ok else { panic!("{ok:?}") };
    assert!(html.ends_with(&format!("<h2>Connected</h2><p>{} is connected. You can close this tab and go back to the board.</p>", base.trim_start_matches("http://"))));
    let token_body = st.seen.lock().iter().filter(|(r, _)| r == "POST /token").nth(tok).unwrap().1.clone();
    assert!(token_body.starts_with("grant_type=authorization_code&code=good&redirect_uri=http%3A%2F%2Flocalhost%3A4000%2Fapi%2Fpasses%2Foauth%2Fcallback&code_verifier="), "{token_body}");
    assert!(token_body.ends_with(&format!("&client_id=client-1&resource={}", url::form_urlencoded::byte_serialize(format!("{base}/mcp").as_bytes()).collect::<String>())));
    let p = stored(&e)["passes"][0].clone();
    assert_eq!(p["status"], "connected");
    assert_eq!(p["tokens"]["refresh"], "refresh-token-0001");

    // The first token is about to run out: listing the tools renews it first (refresh first in the saved tokens).
    let (s, tools) = json_of(&call(&e, "GET", &format!("/api/passes/{id}/tools"), Value::Null).await);
    assert_eq!(s, 200);
    assert_eq!(tools[0]["description"].as_str().unwrap().len(), 300);
    assert_eq!(tools[1], json!({ "name": "other" }));
    let t = stored(&e)["passes"][0]["tokens"].clone();
    let keys: Vec<&String> = t.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["refresh", "access", "expiresAt"]);
    assert_eq!(t["access"], "access-token-0003");
    assert!(st.seen.lock().iter().any(|(r, b)| r == "POST /token" && b.starts_with("grant_type=refresh_token&refresh_token=refresh-token-0001&client_id=client-1")));
    assert!(stored(&e)["passes"][0]["signedInAt"].is_string());

    // An automation's call, plain and over an event stream; the grant's checks.
    let ok = e.sign.pass_call(json!({ "service": base.trim_start_matches("http://").to_uppercase(), "tool": "list_items", "args": { "a": 1 }, "passes": [id], "allowed": null })).await;
    assert_eq!(ok, json!({ "status": 200, "body": { "result": { "got": { "a": 1 } } }, "rateLimitMs": 0.0 }));
    *st.sse.lock() = true;
    let ok = e.sign.pass_call(json!({ "service": id, "tool": "list_items", "args": [1], "passes": [id] })).await;
    assert_eq!(ok["body"]["result"], json!({ "got": {} }));
    *st.sse.lock() = false;
    let none = e.sign.pass_call(json!({ "service": "nope", "tool": "x", "passes": [id] })).await;
    assert_eq!(none["status"], 404);
    assert_eq!(none["body"]["error"], format!("This automation can't use \"nope\". It can use: {}.", base.trim_start_matches("http://")));
    assert_eq!(e.sign.pass_call(json!({ "service": "nope", "tool": "x" })).await["body"]["error"], "This automation can't use \"nope\". It has no connections.");
    assert_eq!(e.sign.pass_call(json!({ "service": id, "tool": "a b", "passes": [id] })).await["status"], 400);
    let denied = e.sign.pass_call(json!({ "service": id, "tool": "other", "passes": [id], "allowed": [format!("{id}:list_items")] })).await;
    assert_eq!(denied["status"], 403);
    *st.limit.lock() = Some("7".into());
    let slow = e.sign.pass_call(json!({ "service": id, "tool": "list_items", "passes": [id] })).await;
    assert_eq!(slow, json!({ "status": 502, "body": { "error": "The service is limiting requests" }, "rateLimitMs": 7000.0 }));
    *st.limit.lock() = None;
    // One session for all of these calls: opened once, used again, never closed between calls (the other initialize
    // is the sign-in's discovery, without a token).
    let inits = st.seen.lock().iter().filter(|(r, b)| r == "POST /mcp" && b.contains("\"initialize\"")).count();
    assert_eq!(inits, 2);
    assert!(!st.seen.lock().iter().any(|(r, _)| r == "DELETE /mcp"));

    // The service refuses the token and its sign-in service is down: renewing fails for now, nothing is marked.
    *st.revoked.lock() = true;
    *st.token_down.lock() = true;
    let down = e.sign.pass_call(json!({ "service": id, "tool": "list_items", "passes": [id] })).await;
    assert_eq!(down["status"], 502);
    assert!(down["body"]["error"].as_str().unwrap().starts_with("The sign-in service had a problem renewing the connection"), "{down}");
    assert_eq!(stored(&e)["passes"][0]["status"], "connected");
    // The service revokes the token: renewed once and tried again; refused again, the pass needs connecting again.
    *st.token_down.lock() = false;
    let refreshes = |st: &FakeState| st.seen.lock().iter().filter(|(r, b)| r == "POST /token" && b.starts_with("grant_type=refresh_token")).count();
    let before = refreshes(&st);
    let r = e.sign.pass_call(json!({ "service": id, "tool": "list_items", "passes": [id] })).await;
    assert_eq!((r["status"].clone(), r["body"]["error"].clone()), (json!(502), json!("The service no longer accepts this connection")));
    assert_eq!(refreshes(&st), before + 1);
    let p = stored(&e)["passes"][0].clone();
    assert_eq!((p["status"].clone(), p["error"].clone()), (json!("needs_reconnect"), json!("The service no longer accepts this connection")));
    // A token refused once, then accepted after the renewal: the call works and nothing is marked.
    *st.revoked.lock() = false;
    let mut q = stored(&e)["passes"][0].as_object().unwrap().clone();
    q.insert("status".into(), json!("connected"));
    q.insert("error".into(), Value::Null);
    e.sign.save(q).await.unwrap();
    assert_eq!(e.sign.pass_call(json!({ "service": id, "tool": "list_items", "passes": [id] })).await["status"], 200);
    server.abort();
}

#[tokio::test]
async fn a_service_without_registration_and_the_callback_rules() {
    let e = env();
    let st = Arc::new(FakeState::default());
    *st.no_registration.lock() = true;
    let (base, server) = serve(st.clone()).await;
    let id = json_of(&call(&e, "POST", "/api/passes", json!({ "kind": "mcp", "url": format!("{base}/mcp"), "name": "Svc" })).await).1["id"].as_str().unwrap().to_string();
    let (s, v) = json_of(&call(&e, "POST", &format!("/api/passes/{id}/authorize"), json!({})).await);
    assert_eq!((s, v), (409, json!({ "error": "Svc can't be signed in to from the board by itself. Paste a key for it instead.", "code": "no_registration" })));
    // A service that knows no sign-in at all.
    let id2 = json_of(&call(&e, "POST", "/api/passes", json!({ "kind": "mcp", "url": format!("{base}/other"), "name": "Bare" })).await).1["id"].as_str().unwrap().to_string();
    assert_eq!(json_of(&call(&e, "POST", &format!("/api/passes/{id2}/authorize"), json!({})).await).1["code"], "no_registration");
    server.abort();
    // Unreachable: 502.
    let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let id3 = json_of(&call(&e, "POST", "/api/passes", json!({ "kind": "mcp", "url": format!("http://127.0.0.1:{free}/mcp"), "name": "Gone" })).await).1["id"].as_str().unwrap().to_string();
    let (s, v) = json_of(&call(&e, "POST", &format!("/api/passes/{id3}/authorize"), json!({})).await);
    assert_eq!((s, v["error"].as_str().unwrap()), (502, format!("Could not start the sign-in with Gone: Could not reach 127.0.0.1:{free}").as_str()));

    let denied = call(&e, "GET", "/api/passes/oauth/callback?error=access_denied&error_description=%3Cb%3Eno%3C%2Fb%3E", Value::Null).await;
    assert_eq!(
        denied,
        Answer::Html(400, "<!doctype html><meta charset=\"utf-8\"><title>Not connected</title><body style=\"font:16px system-ui;max-width:32rem;margin:15vh auto;padding:0 1rem\"><h2>Not connected</h2><p>&#60;b&#62;no&#60;/b&#62;</p>".into())
    );
    let phone = call_as(&e, "GET", "/api/passes/oauth/callback?state=x&code=y", Value::Null, false, &allow).await;
    assert_eq!(json_of(&phone), (403, json!({ "error": "sign in from the computer ckanban runs on" })));
    // A key has no sign-in step; a key for scripts is no service to call.
    let key = json_of(&call(&e, "POST", "/api/passes", json!({ "kind": "key", "name": "Jira", "secret": "abcdefgh" })).await).1["id"].as_str().unwrap().to_string();
    assert_eq!(json_of(&call(&e, "POST", &format!("/api/passes/{key}/authorize"), json!({})).await), (400, json!({ "error": "This connection has no sign-in step" })));
    assert_eq!(
        json_of(&call(&e, "GET", &format!("/api/passes/{key}/tools"), Value::Null).await),
        (400, json!({ "error": "Jira is a key for scripts (JIRA_KEY), not a service the board can call" }))
    );
    assert_eq!(json_of(&call(&e, "GET", "/api/passes/missing/tools", Value::Null).await).0, 404);
}

#[tokio::test]
async fn a_program_on_this_computer() {
    let e = env();
    let script = r#"while IFS= read -r line; do id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p'); [ -z "$id" ] && continue; case "$line" in *initialize*) printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id";; *tools/list*) printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"echo_env"}]}}\n' "$id";; *) printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"%s"}]}}\n' "$id" "$FAKE_VALUE";; esac; done"#;
    let home = e.dir.join("home");
    std::fs::write(
        home.join(".claude.json"),
        json!({ "mcpServers": { "tools": { "command": "/bin/sh", "args": ["-c", script], "env": { "FAKE_VALUE": "from-settings" } }, "web": { "type": "http", "url": "https://x.example" } },
                "projects": { home.to_string_lossy(): { "mcpServers": { "near": { "command": "/bin/echo" } } } } })
        .to_string(),
    )
    .unwrap();
    std::fs::write(home.join(".mcp.json"), json!({ "mcpServers": { "proj": { "command": "/bin/echo" } } }).to_string()).unwrap();
    assert_eq!(read_mcp_config("near", &home, &home.join(".claude.json")).unwrap().scope, "local");
    assert_eq!(read_mcp_config("proj", &home, &home.join(".claude.json")).unwrap().scope, "project");
    let bad = json_of(&call(&e, "POST", "/api/passes", json!({ "kind": "local", "claudeName": "proj" })).await);
    assert_eq!(bad.1["error"], "proj comes from a project's .mcp.json: the board only starts programs from your own Claude settings");
    assert_eq!(json_of(&call(&e, "POST", "/api/passes", json!({ "kind": "local", "claudeName": "web" })).await).1["error"], "web isn't a program on this computer");
    let (s, v) = json_of(&call(&e, "POST", "/api/passes", json!({ "kind": "local", "claudeName": " tools " })).await);
    assert_eq!((s, v["name"].clone(), v["status"].clone()), (201, json!("tools"), json!("connected")));
    let id = v["id"].as_str().unwrap().to_string();
    assert_eq!(json_of(&call(&e, "GET", &format!("/api/passes/{id}/tools"), Value::Null).await), (200, json!([{ "name": "echo_env" }])));
    let r = e.sign.pass_call(json!({ "service": "TOOLS", "tool": "echo_env", "passes": [id] })).await;
    assert_eq!(r["body"]["result"], "from-settings");
}

#[test]
fn challenge_is_sha256_base64url() {
    // RFC 7636 appendix B.
    assert_eq!(challenge_of("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    assert_eq!(esc(r#"a&<>"b"#), "a&#38;&#60;&#62;&#34;b");
    assert_eq!(name_or(Some(&json!("  a \t b  ")), "f"), "a b");
    assert_eq!(name_or(Some(&json!("")), "f"), "f");
}


/// A signed-in connection on the fake service, for the connection list tests: its id.
async fn signed_in(e: &Env, base: &str, extra: Value) -> String {
    let mut b = json!({ "url": format!("{base}/mcp"), "name": "Notes" });
    for (k, v) in extra.as_object().unwrap() {
        b[k] = v.clone();
    }
    let (s, v) = json_of(&call(e, "POST", "/api/connections", b).await);
    assert_eq!(s, 201, "{v}");
    let id = v["id"].as_str().unwrap().to_string();
    let v = json_of(&call(e, "POST", &format!("/api/connections/{id}/sign-in"), json!({})).await).1;
    let q: HashMap<String, String> = url::Url::parse(v["url"].as_str().unwrap()).unwrap().query_pairs().into_owned().collect();
    let ok = call(e, "GET", &format!("/api/passes/oauth/callback?state={}&code=good", q["state"]), Value::Null).await;
    assert!(matches!(ok, Answer::Html(200, _)), "{ok:?}");
    id
}

#[tokio::test]
async fn the_connection_list() {
    let e = env();
    std::fs::create_dir_all(e.dir.join("profiles").join("other")).unwrap();
    std::fs::write(e.dir.join("profiles").join("other").join("profile.json"), r#"{"slug":"other","name":"Other","path":"/tmp"}"#).unwrap();
    let st = Arc::new(FakeState::default());
    let (base, server) = serve(st.clone()).await;
    e.sign.set_lists(
        Arc::new(|| vec![json!({ "name": "claude.ai Slack", "scope": "claude.ai", "transport": "http", "target": "https://mcp.slack.com/mcp", "status": "connected" })]),
        Arc::new(|| vec![json!({ "id": "codex", "name": "Codex", "installed": true }), json!({ "id": "gemini", "name": "Gemini", "installed": false })]),
    );
    // An old sign-in and a key for scripts already in the file.
    front::write_passes(
        &e.dir.join(PASSES_FILE),
        &[
            json!({ "id": "old1", "kind": "mcp", "name": "Linear", "url": "https://mcp.linear.app/mcp", "board": null, "status": "connected", "oauth": { "scope": "read" }, "tokens": { "access": "old-access-token-1" }, "createdAt": "2026-12-01T00:00:00.000Z" }),
            json!({ "id": "key1", "kind": "key", "name": "Sentry", "envName": "SENTRY_KEY", "board": "keys", "secret": "sntry-secret-value", "status": "connected" }),
        ],
    )
    .unwrap();
    let (s, v) = json_of(&call(&e, "GET", "/api/connections", Value::Null).await);
    assert_eq!(s, 200);
    let list = v["connections"].as_array().unwrap();
    assert_eq!(list.len(), 1, "a key for scripts isn't a connection");
    assert_eq!(list[0]["ais"], json!({ "claude": false, "codex": false, "gemini": false, "grok": false }));
    assert_eq!((list[0]["automations"].clone(), list[0]["boards"].clone(), list[0]["readOnly"].clone(), list[0]["slug"].clone()), (json!(true), json!("all"), json!(true), json!("linear")));
    assert_eq!(v["claude"][0]["shareable"], false);
    assert_eq!(v["ais"], json!([{ "id": "claude", "name": "Claude", "installed": true }, { "id": "codex", "name": "Codex", "installed": true }, { "id": "gemini", "name": "Gemini", "installed": false }, { "id": "grok", "name": "Grok", "installed": false }]));
    assert_eq!(v["boards"].as_array().unwrap().len(), 2);
    assert!(!v.to_string().contains("old-access-token-1"));

    // Changes are the user's only.
    assert_eq!(json_of(&call_as(&e, "PATCH", "/api/connections/old1", json!({ "ais": { "codex": true } }), true, &refuse).await).0, 403);
    assert_eq!(json_of(&call_as(&e, "POST", "/api/connections", json!({ "url": "https://x.example/mcp" }), true, &refuse).await).0, 403);
    // A new one: every AI, automations, every board; pending until signed in.
    let id = signed_in(&e, &base, json!({})).await;
    let (_, v) = json_of(&call(&e, "GET", "/api/connections", Value::Null).await);
    let c = v["connections"].as_array().unwrap().iter().find(|c| c["id"] == id).unwrap().clone();
    assert_eq!((c["status"].clone(), c["slug"].clone(), c["readOnly"].clone()), (json!("connected"), json!("notes"), json!(false)));
    assert_eq!(c["ais"], json!({ "claude": true, "codex": true, "gemini": true, "grok": true }));
    assert!(c["signedInAt"].is_string());
    // The same account again: 409; another name is fine (and gets its own server name).
    assert_eq!(json_of(&call(&e, "POST", "/api/connections", json!({ "url": format!("{base}/mcp"), "name": "notes" })).await).0, 409);
    let (s, two) = json_of(&call(&e, "POST", "/api/connections", json!({ "url": format!("{base}/mcp"), "name": "Notes", "ais": { "grok": false }, "boards": ["other"] })).await);
    assert_eq!(s, 409);
    assert!(two["error"].as_str().unwrap().contains("already in the list"));
    let (s, two) = json_of(&call(&e, "POST", "/api/connections", json!({ "url": format!("{base}/mcp"), "name": "Notes work", "ais": { "grok": false }, "boards": ["other"] })).await);
    assert_eq!((s, two["slug"].clone(), two["ais"]["grok"].clone(), two["boards"].clone(), two["boardNames"].clone()), (201, json!("notes-work"), json!(false), json!(["other"]), json!(["Other"])));
    // Slack stays Claude only; bad input.
    let slack = json_of(&call(&e, "POST", "/api/connections", json!({ "fromClaude": "claude.ai Slack" })).await);
    assert_eq!((slack.0, slack.1["code"].clone()), (409, json!("no_registration")));
    assert_eq!(json_of(&call(&e, "POST", "/api/connections", json!({ "url": "https://x.example/mcp", "ais": { "copilot": true } })).await).0, 400);
    assert_eq!(json_of(&call(&e, "POST", "/api/connections", json!({ "url": "https://x.example/mcp", "boards": ["nope"] })).await).0, 400);
    assert_eq!(json_of(&call(&e, "PATCH", "/api/connections/key1", json!({ "ais": { "codex": true } })).await).0, 404);
    // PATCH: one AI on, one board; the old entry gets its slug fixed, the rest of its fields kept.
    let (s, v) = json_of(&call(&e, "PATCH", "/api/connections/old1", json!({ "ais": { "codex": true }, "boards": ["keys"], "name": "Linear (team)" })).await);
    assert_eq!(s, 200);
    assert_eq!((v["ais"]["codex"].clone(), v["ais"]["claude"].clone(), v["boards"].clone(), v["slug"].clone(), v["name"].clone()), (json!(true), json!(false), json!(["keys"]), json!("linear"), json!("Linear (team)")));
    let raw = stored(&e)["passes"].as_array().unwrap().iter().find(|p| p["id"] == "old1").unwrap().clone();
    assert_eq!((raw["tokens"]["access"].clone(), raw["slug"].clone()), (json!("old-access-token-1"), json!("linear")));
    // Sign out keeps the switches; tools need a sign-in again.
    let (s, v) = json_of(&call(&e, "POST", &format!("/api/connections/{id}/sign-out"), json!({})).await);
    assert_eq!((s, v["status"].clone(), v["ais"]["codex"].clone()), (200, json!("pending"), json!(true)));
    assert!(stored(&e)["passes"].as_array().unwrap().iter().find(|p| p["id"] == id).unwrap().get("tokens").is_none());
    assert_eq!(json_of(&call(&e, "GET", &format!("/api/connections/{id}/tools"), Value::Null).await).0, 502);
    // Delete.
    assert_eq!(call(&e, "DELETE", &format!("/api/connections/{id}"), Value::Null).await, Answer::Empty(204));
    assert_eq!(json_of(&call(&e, "DELETE", &format!("/api/connections/{id}"), Value::Null).await).0, 404);
    assert_eq!(json_of(&call(&e, "DELETE", "/api/connections/key1", Value::Null).await).0, 404, "the Keys tab's own");
    server.abort();
}

fn claimed(e: &Env) -> Arc<ckanban_board::runs::connections::Connections> {
    let c = ckanban_board::runs::connections::Connections::new();
    e.sign.set_claims(c.clone());
    c
}

async fn run_call(e: &Env, body: Value, local: bool) -> (u16, Value) {
    json_of(&call_as(e, "POST", "/api/connection-call", body, local, &refuse).await)
}

#[tokio::test]
async fn a_run_reaches_a_connection_only_while_it_is_on_for_its_ai_and_board() {
    let e = env();
    let st = Arc::new(FakeState::default());
    let (base, server) = serve(st.clone()).await;
    let claims = claimed(&e);
    let b2 = base.clone();
    e.sign.set_lists(Arc::new(move || vec![json!({ "name": "claude.ai Notes", "scope": "claude.ai", "transport": "http", "target": format!("{b2}/mcp") })]), Arc::new(Vec::new));
    let id = signed_in(&e, &base, json!({ "ais": { "grok": false } })).await;
    // The offer: a Codex run on "keys" gets one server with a claim; nothing for Grok.
    let r = claims.for_run("keys", "codex", "keys/t1");
    assert_eq!(r.servers.len(), 1);
    let args = r.servers["notes"]["args"].as_array().unwrap().clone();
    assert_eq!(&args[..3], &[json!("connection-mcp"), json!("--id"), json!(id)]);
    let secret = args[4].as_str().unwrap().to_string();
    assert!(!Value::Object(r.servers.clone()).to_string().contains("access-token"), "no sign-in in what a run gets");
    assert!(claims.for_run("keys", "grok", "keys/t2").servers.is_empty());
    assert_eq!(claims.live(), 1);
    let body = |method: &str, params: Value| json!({ "claim": secret, "connection": id, "method": method, "params": params });

    // Allowed: the tool list (with schemas) and a call, the answer as the service sent it.
    let (s, v) = run_call(&e, body("tools/list", json!({})), true).await;
    assert_eq!((s, v["tools"][0]["name"].clone()), (200, json!("list_items")));
    let (s, v) = run_call(&e, body("tools/call", json!({ "name": "list_items", "arguments": { "a": 1 } })), true).await;
    assert_eq!((s, v), (200, json!({ "content": [{ "type": "text", "text": "{\"got\":{\"a\":1}}" }] })));
    // Refused: the phone listener, no claim, another connection, a bad tool name.
    assert_eq!(run_call(&e, body("tools/list", json!({})), false).await.0, 403);
    let (s, v) = run_call(&e, json!({ "claim": "x".repeat(64), "connection": id, "method": "tools/list" }), true).await;
    assert_eq!((s, v["error"].as_str().unwrap()), (403, super::runs::NO_CLAIM));
    assert_eq!(run_call(&e, json!({ "connection": id, "method": "tools/list" }), true).await.0, 403);
    assert_eq!(run_call(&e, json!({ "claim": secret, "connection": "other", "method": "tools/list" }), true).await.0, 403);
    assert_eq!(run_call(&e, body("tools/call", json!({ "name": "a b" })), true).await.0, 400);
    // Turned off for Codex mid-run: the next call is refused in plain words.
    call(&e, "PATCH", &format!("/api/connections/{id}"), json!({ "ais": { "codex": false } })).await;
    let (s, v) = run_call(&e, body("tools/call", json!({ "name": "list_items" })), true).await;
    assert_eq!((s, v["error"].as_str().unwrap()), (403, "Notes is off for Codex. Turn it on in Connections."));
    // On for Codex again, but not on this board.
    call(&e, "PATCH", &format!("/api/connections/{id}"), json!({ "ais": { "codex": true }, "boards": [] })).await;
    let (s, v) = run_call(&e, body("tools/list", json!({})), true).await;
    assert_eq!((s, v["error"].as_str().unwrap()), (403, "Notes is off for Codex on this board. Turn it on in Connections."));
    call(&e, "PATCH", &format!("/api/connections/{id}"), json!({ "boards": "all" })).await;
    assert_eq!(run_call(&e, body("tools/list", json!({})), true).await.0, 200);
    // The run ended: its claim is gone.
    claims.release("keys/t1");
    assert_eq!(run_call(&e, body("tools/list", json!({})), true).await.0, 403);
    // A Claude run leaves out the claude.ai connector with the same address.
    let r = claims.for_run("keys", "claude", "keys/t3");
    assert_eq!(r.hide_tools, vec!["mcp__claude_ai_Notes".to_string()]);
    assert!(r.servers.contains_key("notes"));
    server.abort();
}

#[tokio::test]
async fn automations_are_refused_where_a_connection_is_off() {
    let e = env();
    let st = Arc::new(FakeState::default());
    let (base, server) = serve(st.clone()).await;
    let id = signed_in(&e, &base, json!({ "boards": ["keys"] })).await;
    let ask = |board: &str| json!({ "service": "Notes", "tool": "list_items", "passes": [id], "board": board });
    assert_eq!(e.sign.pass_call(ask("keys")).await["status"], 200);
    let other = e.sign.pass_call(ask("other")).await;
    assert_eq!((other["status"].clone(), other["body"]["error"].clone()), (json!(403), json!("Notes is off for automations on this board. Turn it on in Connections.")));
    call(&e, "PATCH", &format!("/api/connections/{id}"), json!({ "automations": false })).await;
    let off = e.sign.pass_call(ask("keys")).await;
    assert_eq!((off["status"].clone(), off["body"]["error"].clone()), (json!(403), json!("Notes is off for automations. Turn it on in Connections.")));
    // An old pass with no switches keeps working for its automations (Linear on rocketbots).
    front::write_passes(&e.dir.join(PASSES_FILE), &[json!({ "id": "old", "kind": "key", "name": "Srv", "url": format!("{base}/mcp"), "secret": "access-token-x", "status": "connected" })]).unwrap();
    assert_eq!(e.sign.pass_call(json!({ "service": "Srv", "tool": "list_items", "passes": ["old"], "board": "rocketbots" })).await["status"], 200);
    server.abort();
}

/// Sign in again on an old read-only sign-in (Linear before the connection list): the new registration waits for the
/// sign-in to finish, so an abandoned one leaves the old sign-in renewing with its own client (the automation keeps
/// working) and still read only.
#[tokio::test]
async fn an_abandoned_sign_in_again_keeps_the_old_sign_in() {
    let e = env();
    let st = Arc::new(FakeState::default());
    let (base, server) = serve(st.clone()).await;
    let oauth = json!({ "clientId": "old-client", "scope": "read", "redirectUri": "http://localhost:4000/api/passes/oauth/callback", "authorizationEndpoint": format!("{base}/authorize"), "tokenEndpoint": format!("{base}/token"), "resource": format!("{base}/mcp") });
    let old = json!({ "id": "lin1", "kind": "mcp", "name": "Linear", "url": format!("{base}/mcp"), "status": "connected", "error": null, "oauth": oauth, "tokens": { "access": "old-access", "refresh": "old-refresh", "expiresAt": "2020-01-01T00:00:00.000Z" }, "createdAt": "2026-12-01T00:00:00.000Z" });
    front::write_passes(&e.dir.join(PASSES_FILE), std::slice::from_ref(&old)).unwrap();
    let (s, v) = json_of(&call(&e, "POST", "/api/connections/lin1/sign-in", json!({})).await);
    assert_eq!(s, 200, "{v}");
    let q: HashMap<String, String> = url::Url::parse(v["url"].as_str().unwrap()).unwrap().query_pairs().into_owned().collect();
    assert_eq!(q["client_id"], "client-1");
    // Not finished: the file still has the old registration, and the connection still reads as read only.
    assert_eq!(stored(&e)["passes"][0]["oauth"], oauth);
    let list = json_of(&call(&e, "GET", "/api/connections", Value::Null).await).1;
    assert_eq!(list["connections"][0]["readOnly"], true);
    // The old sign-in renews with its own client and works.
    let ask = json!({ "service": "Linear", "tool": "list_items", "passes": ["lin1"], "board": "rocketbots" });
    assert_eq!(e.sign.pass_call(ask.clone()).await["status"], 200);
    let renewal = st.seen.lock().iter().filter(|(r, _)| r == "POST /token").last().unwrap().1.clone();
    assert!(renewal.starts_with("grant_type=refresh_token&refresh_token=old-refresh") && renewal.contains("client_id=old-client"), "{renewal}");
    assert_eq!(stored(&e)["passes"][0]["status"], "connected");

    // A sign-in that fails leaves it connected on the old sign-in.
    let v = json_of(&call(&e, "POST", "/api/connections/lin1/sign-in", json!({})).await).1;
    let q2: HashMap<String, String> = url::Url::parse(v["url"].as_str().unwrap()).unwrap().query_pairs().into_owned().collect();
    let bad = call(&e, "GET", &format!("/api/passes/oauth/callback?state={}&code=bad", q2["state"]), Value::Null).await;
    assert!(matches!(bad, Answer::Html(502, _)), "{bad:?}");
    let p = stored(&e)["passes"][0].clone();
    assert_eq!((p["status"].clone(), p["oauth"].clone()), (json!("connected"), oauth.clone()));

    // Finished: the new registration and full access are saved with the new tokens; switches set meanwhile stay.
    call(&e, "PATCH", "/api/connections/lin1", json!({ "ais": { "codex": true } })).await;
    let ok = call(&e, "GET", &format!("/api/passes/oauth/callback?state={}&code=good", q["state"]), Value::Null).await;
    assert!(matches!(ok, Answer::Html(200, _)), "{ok:?}");
    let p = stored(&e)["passes"][0].clone();
    assert_eq!(p["oauth"]["clientId"], "client-1");
    assert!(p["oauth"].get("scope").is_none());
    assert_eq!(p["ais"]["codex"], true);
    let list = json_of(&call(&e, "GET", "/api/connections", Value::Null).await).1;
    assert_eq!(list["connections"][0]["readOnly"], false);
    server.abort();
}

/// A board tool moved with a fixed `X-API-Key` header and no Bearer key: called with that header and no Bearer line.
#[tokio::test]
async fn a_key_with_only_fixed_headers() {
    let e = env();
    let st = Arc::new(FakeState::default());
    let (base, server) = serve(st.clone()).await;
    let p = json!({ "id": "ak1", "kind": "key", "name": "Api", "slug": "api", "url": format!("{base}/mcp"), "secret": "", "headers": { "X-API-Key": "api-key-value-123" }, "status": "connected", "error": null, "ais": { "claude": true, "codex": true, "gemini": true, "grok": true }, "boards": ["rb"], "automations": true });
    front::write_passes(&e.dir.join(PASSES_FILE), &[p]).unwrap();
    let r = e.sign.pass_call(json!({ "service": "Api", "tool": "list_items", "passes": ["ak1"], "board": "rb" })).await;
    assert_eq!(r["status"], 200, "{r}");
    let auths = st.auths.lock().clone();
    assert!(!auths.is_empty() && auths.iter().all(|(a, k)| a.is_empty() && k == "api-key-value-123"), "{auths:?}");
    server.abort();
}

/// A 403 is that call refused: the caller hears it and the sign-in stays connected (no renewal). A 401 still renews.
#[tokio::test]
async fn a_403_is_a_refused_call_not_a_broken_sign_in() {
    let e = env();
    let st = Arc::new(FakeState::default());
    let (base, server) = serve(st.clone()).await;
    let id = signed_in(&e, &base, json!({})).await;
    let ask = |tool: &str| json!({ "service": "Notes", "tool": tool, "passes": [id], "board": "keys" });
    assert_eq!(e.sign.pass_call(ask("list_items")).await["status"], 200);
    let tokens = st.tokens.load(Ordering::SeqCst);
    let r = e.sign.pass_call(ask("forbidden")).await;
    assert_ne!(r["status"], 200);
    assert!(r["body"]["error"].as_str().unwrap().contains("403"), "{r}");
    assert_eq!(st.tokens.load(Ordering::SeqCst), tokens, "no renewal for a 403");
    let p = stored(&e)["passes"][0].clone();
    assert_eq!((p["status"].clone(), p["error"].clone()), (json!("connected"), Value::Null));
    assert_eq!(e.sign.pass_call(ask("list_items")).await["status"], 200);
    server.abort();
}

/// A kept session the service dropped with a 400 that says so is opened again once, and the call goes through.
#[tokio::test]
async fn a_session_dropped_with_a_400_is_opened_again() {
    let e = env();
    let st = Arc::new(FakeState::default());
    let (base, server) = serve(st.clone()).await;
    let id = signed_in(&e, &base, json!({})).await;
    let ask = json!({ "service": "Notes", "tool": "list_items", "passes": [id], "board": "keys" });
    assert_eq!(e.sign.pass_call(ask.clone()).await["status"], 200);
    let inits = || st.seen.lock().iter().filter(|(r, b)| r == "POST /mcp" && b.contains("\"initialize\"")).count();
    let before = inits();
    *st.drop_session.lock() = true;
    let r = e.sign.pass_call(ask).await;
    assert_eq!(r["status"], 200, "{r}");
    assert_eq!(inits(), before + 1, "one new session");
    assert_eq!(stored(&e)["passes"][0]["status"], "connected");
    server.abort();
}

/// The tool list route: the user (or a run's live claim for that connection) loads it from the service; anyone else
/// gets only the list kept from before, and nothing touches the sign-in for them.
#[tokio::test]
async fn the_tool_list_needs_the_user_or_a_claim() {
    let e = env();
    let st = Arc::new(FakeState::default());
    let (base, server) = serve(st.clone()).await;
    let claims = claimed(&e);
    let id = signed_in(&e, &base, json!({ "ais": { "codex": true }, "boards": ["keys"] })).await;
    // signed_in loaded the list once; forget it, as after a restart.
    e.sign.tool_cache.lock().clear();
    let requests = || st.seen.lock().len();
    let before = requests();
    for path in [format!("/api/connections/{id}/tools"), format!("/api/passes/{id}/tools")] {
        let (s, v) = json_of(&call_as(&e, "GET", &path, Value::Null, true, &refuse).await);
        assert_eq!((s, v["code"].clone()), (409, json!("not_loaded")), "{path}: {v}");
        // A claim that isn't live, or from the phone listener: the same.
        let (s, _) = json_of(&call_as(&e, "GET", &format!("{path}?claim={}", "f".repeat(64)), Value::Null, true, &refuse).await);
        assert_eq!(s, 409);
    }
    assert_eq!(requests(), before, "nothing reached the service");
    // A run's live claim for this connection loads it.
    let secret = claims.for_run("keys", "codex", "keys/t1").servers["notes"]["args"][4].as_str().unwrap().to_string();
    let path = format!("/api/connections/{id}/tools?claim={secret}");
    assert_eq!(json_of(&call_as(&e, "GET", &path, Value::Null, false, &refuse).await).0, 409, "not from the phone listener");
    let (s, v) = json_of(&call_as(&e, "GET", &path, Value::Null, true, &refuse).await);
    assert_eq!((s, v[0]["name"].clone()), (200, json!("list_items")));
    // Off for Codex now: the claim no longer loads it (the kept list still answers).
    e.sign.tool_cache.lock().clear();
    call(&e, "PATCH", &format!("/api/connections/{id}"), json!({ "ais": { "codex": false } })).await;
    assert_eq!(json_of(&call_as(&e, "GET", &path, Value::Null, true, &refuse).await).0, 409);
    // The user loads it; then the kept list answers anyone, without a new request.
    let (s, v) = json_of(&call(&e, "GET", &format!("/api/connections/{id}/tools"), Value::Null).await);
    assert_eq!((s, v.as_array().unwrap().len()), (200, 2));
    let n = requests();
    let (s, v) = json_of(&call_as(&e, "GET", &format!("/api/passes/{id}/tools"), Value::Null, true, &refuse).await);
    assert_eq!((s, v[0]["name"].clone()), (200, json!("list_items")));
    assert_eq!(requests(), n);
    server.abort();
}

/// PATCH keeps slugs unique: two old entries with the same name get "linear" and "linear-2".
#[tokio::test]
async fn a_patch_keeps_slugs_unique() {
    let e = env();
    front::write_passes(
        &e.dir.join(PASSES_FILE),
        &[
            json!({ "id": "a", "kind": "key", "name": "Linear", "url": "https://a.example/mcp", "secret": "secret-value-a", "status": "connected" }),
            json!({ "id": "b", "kind": "key", "name": "Linear", "url": "https://b.example/mcp", "secret": "secret-value-b", "status": "connected" }),
        ],
    )
    .unwrap();
    let list = json_of(&call(&e, "GET", "/api/connections", Value::Null).await).1;
    let slugs: Vec<Value> = list["connections"].as_array().unwrap().iter().map(|c| c["slug"].clone()).collect();
    assert_eq!(slugs, vec![json!("linear"), json!("linear-2")]);
    let (s, v) = json_of(&call(&e, "PATCH", "/api/connections/b", json!({ "automations": false })).await);
    assert_eq!((s, v["slug"].clone()), (200, json!("linear-2")));
    let (_, v) = json_of(&call(&e, "PATCH", "/api/connections/a", json!({ "automations": false })).await);
    assert_eq!(v["slug"], "linear");
    let raw: Vec<Value> = stored(&e)["passes"].as_array().unwrap().iter().map(|p| p["slug"].clone()).collect();
    assert_eq!(raw, vec![json!("linear"), json!("linear-2")]);
}

#[tokio::test]
async fn teammate_connections_after_restart() {
    // Mcp owns a process-wide list. Run this fixture in isolation from parallel MCP refreshes.
    if std::env::var_os("CKANBAN_CONNECTOR_FIXTURE").is_none() {
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["teammate_connections_after_restart", "--nocapture"])
            .env("CKANBAN_CONNECTOR_FIXTURE", "1").status().unwrap();
        assert!(result.success());
        return;
    }
    use crate::outside::mcp::{Mcp, McpOptions};
    let e = env();
    let profiles = e.dir.join("profiles");
    for (slug, setting) in [("kanban", json!(["Slack"])), ("other", json!("none")), ("mail", json!(["Gmail"]))] {
        let path = profiles.join(slug);
        std::fs::create_dir_all(&path).unwrap();
        std::fs::write(path.join("profile.json"), json!({"slug":slug, "claudeAiConnectors":setting}).to_string()).unwrap();
    }
    e.sign.set_lists(Arc::new(|| vec![
        json!({"scope":"claude.ai","name":"claude.ai Slack","status":"connected"}),
        json!({"scope":"claude.ai","name":"claude.ai Gmail","status":"connected"}),
    ]), Arc::new(Vec::new));
    let fixture = &e;
    let access = |board: &'static str| async move {
        let path = format!("/api/connections?board={board}");
        let (status, data) = json_of(&call(fixture, "GET", &path, Value::Null).await);
        assert_eq!(status, 200);
        data["teammateAccess"].clone()
    };
    let start = || Mcp::new(McpOptions::new(&e.dir), Arc::new(|_| {}));
    drop(start());
    assert_eq!(access("kanban").await, json!([]));
    std::fs::write(e.dir.join("claude-ai-connectors.json"), r#"["Slack","Gmail"]"#).unwrap();
    let restarted = start();
    assert_eq!(access("kanban").await, json!(["Slack"]));
    assert_eq!(access("other").await, json!([]));
    assert_eq!(access("mail").await, json!(["Gmail"]));
    assert_eq!(access("keys").await, json!(["Slack","Gmail"]));
    assert_eq!(access("unknown").await, Value::Null);
    drop(restarted);
    let bin = e.dir.join("fake-claude");
    let cache = e.dir.join("claude-ai-connectors.json");
    let mut opts = McpOptions::new(&e.dir);
    opts.cwd = e.dir.clone();
    opts.config_file = e.dir.join("config.json");
    opts.claude_bin = bin.to_string_lossy().into_owned();
    let m = Mcp::new(opts, Arc::new(|_| {}));
    let slack = "claude.ai Slack: https://example.invalid/mcp - ✓ Connected";
    for (body, expected) in [
        (format!("echo '{slack}'; echo 'unparsed service'"), json!([])),
        (format!("echo '{slack}'"), json!(["Slack"])),
        ("exit 1".to_string(), json!([])),
        (format!("echo '{slack}'; echo 'claude.ai Sheets: https://example.invalid/new - ✓ Connected'"), json!(["Slack"])),
    ] {
        std::fs::write(&bin, format!("#!/bin/sh\n[ \"$1 $2\" = 'mcp list' ] || exit 1\n{body}\n")).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        m.refresh();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while m.state()["checking"] == true {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        }).await.unwrap();
        assert_eq!(access("kanban").await, expected, "{body}");
        assert_eq!(access("mail").await, json!([]));
        assert_eq!(access("keys").await, json!(["Slack","Gmail"]));
        if expected == json!([]) {
            assert_eq!(std::fs::read_to_string(&cache).unwrap(), "[]");
        }
    }
    std::fs::write(cache, r#"["Slack",42]"#).unwrap();
    drop(start());
    assert_eq!(access("kanban").await, json!([]));
    std::fs::remove_dir_all(&e.dir).unwrap();
}
