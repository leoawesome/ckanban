//! `ckanban connection-mcp --id <connection id> --claim <run secret>`: a stdio MCP server for one ckanban connection,
//! started by a board run (one per connection that is on for the run's AI and board; contracts/cli.md, internal).
//!
//! It holds no sign-in and no service address: it answers `initialize` itself and sends each `tools/list` and
//! `tools/call` to the daemon (`POST /api/connection-call {claim, connection, method, params}` on 127.0.0.1), which
//! checks the claim and the connection's switches on every call and calls the service with the saved sign-in. A
//! refusal comes back to the AI as a plain tool error ("Notion is off for Codex on this board. ...").
//!
//! Requests are answered as they finish (a slow tool call doesn't hold up a tool list), one thread each.

use std::io::{BufRead, Write};
use std::time::Duration;

use serde_json::{Value, json};

const USAGE: &str = "usage: ckanban connection-mcp --id <connection id> --claim <run secret>";
const PROTOCOLS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
/// A service call may take a while (the daemon's own limit is 2 minutes per request to the service).
const CALL_WAIT: Duration = Duration::from_secs(300);

fn arg(argv: &[String], name: &str) -> Option<String> {
    argv.iter().position(|a| a == name).and_then(|i| argv.get(i + 1)).cloned()
}

/// One line of JSON-RPC to the AI (stdout's lock keeps lines from two threads apart).
fn send(msg: &Value) {
    let mut lock = std::io::stdout().lock();
    let _ = writeln!(lock, "{msg}");
    let _ = lock.flush();
}

/// What the daemon answered: the JSON-RPC result, or the error text for the AI.
fn ask_daemon(port: u16, claim: &str, id: &str, method: &str, params: &Value) -> Result<Value, String> {
    let body = json!({ "claim": claim, "connection": id, "method": method, "params": params }).to_string();
    let headers = vec![("content-type".to_string(), "application/json".to_string())];
    let host = format!("127.0.0.1:{port}");
    let Some(a) = super::http::send(port, &host, "POST", "/api/connection-call", &headers, Some(body), Some(CALL_WAIT)) else {
        return Err("The board isn't answering right now, so this connection can't be used. Try again in a moment.".into());
    };
    let v: Value = serde_json::from_slice(&a.body).unwrap_or(Value::Null);
    if (200..300).contains(&a.status) {
        return Ok(v);
    }
    Err(v.get("error").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("The board answered {}", a.status)))
}

/// The answer to one request (None: a notification, nothing to send).
fn answer(port: u16, claim: &str, id: &str, msg: &Value) -> Option<Value> {
    let rid = msg.get("id").cloned()?;
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let ok = |result: Value| json!({ "jsonrpc": "2.0", "id": rid, "result": result });
    let err = |code: i64, message: String| json!({ "jsonrpc": "2.0", "id": rid, "error": { "code": code, "message": message } });
    Some(match method {
        "initialize" => {
            let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or("");
            let v = if PROTOCOLS.contains(&asked) { asked } else { PROTOCOLS[0] };
            ok(json!({ "protocolVersion": v, "capabilities": { "tools": {} }, "serverInfo": { "name": "ckanban-connection", "version": "1" } }))
        }
        "ping" => ok(json!({})),
        "tools/list" => match ask_daemon(port, claim, id, "tools/list", &params) {
            Ok(r) => ok(r),
            // No tools rather than a broken server: the AI carries on; the reason is in the board's answer.
            Err(e) => {
                eprintln!("ckanban connection-mcp: {e}");
                ok(json!({ "tools": [] }))
            }
        },
        "tools/call" => match ask_daemon(port, claim, id, "tools/call", &params) {
            Ok(r) => ok(r),
            Err(e) => ok(json!({ "content": [{ "type": "text", "text": e }], "isError": true })),
        },
        "resources/list" => ok(json!({ "resources": [] })),
        "prompts/list" => ok(json!({ "prompts": [] })),
        other => err(-32601, format!("Method not found: {other}")),
    })
}

pub fn run(argv: &[String]) -> u8 {
    let (Some(id), Some(claim)) = (arg(argv, "--id"), arg(argv, "--claim")) else {
        eprintln!("{USAGE}");
        return 2;
    };
    let port = super::board_port();
    let stdin = std::io::stdin();
    let mut workers = Vec::new();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim().to_string();
        if line.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            send(&json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "Parse error" } }));
            continue;
        };
        let (id, claim) = (id.clone(), claim.clone());
        workers.push(std::thread::spawn(move || {
            if let Some(a) = answer(port, &claim, &id, &msg) {
                send(&a);
            }
        }));
        workers.retain(|w| !w.is_finished());
    }
    for w in workers {
        let _ = w.join();
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_initialize_itself_and_reports_a_daemon_that_is_down() {
        let init = answer(1, "c", "x", &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-03-26" } })).unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
        assert!(answer(1, "c", "x", &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).is_none());
        // Port 1: nothing listens. A call is a plain tool error, a list is empty.
        let call = answer(1, "c", "x", &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "t" } })).unwrap();
        assert_eq!(call["result"]["isError"], true);
        assert!(call["result"]["content"][0]["text"].as_str().unwrap().starts_with("The board isn't answering"));
        let list = answer(1, "c", "x", &json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" })).unwrap();
        assert_eq!(list["result"], json!({ "tools": [] }));
        assert_eq!(answer(1, "c", "x", &json!({ "jsonrpc": "2.0", "id": 4, "method": "nope" })).unwrap()["error"]["code"], -32601);
    }
}
