//! ask_connection: the connect box Claude asks for when one of Claude's tools (a service in the Connections window,
//! excluding claude.ai connectors) isn't connected. One of the board's own connections (every AI's) gets a reply saying
//! what the user does in Connections instead (sign in, or turn it on for this board or AI). Like ask_keys (keys.rs): the chat draws the box from
//! the call's input (sessions/cards.rs `parse_connect_ask`), and an error reply shows no box. The sign-in the box opens
//! always comes from the board (its own sign-in flow for the tool), never from this call's input.

use ckanban_board::sessions::js::{cut16, squash_spaces};
use serde_json::Value;

use super::client::{R, err};
use super::js::{self, arr, s};
use super::{Ctx, hidden_tool, way_to_connections};

pub async fn run(name: &str, a: &Value, cx: &Ctx) -> Option<R<String>> {
    Some(match name {
        "ask_connection" => ask_connection(a, cx).await,
        _ => return None,
    })
}

const NO_BOX: &str = "ask_connection works only in a board ticket's chat or a quick chat, where the user sees the box. Tell the user which service to connect and that they can do it in Connections (the ⋯ menu).";

/// TOOL_NO_CONNECT: ask_connection inside a tool ticket's run.
fn tool_no_box(service: &str) -> String {
    format!(
        "This is a tool ticket: the user doesn't see its chat, so it can't show a connect box. End your run with status \"questions\" and say in your summary that you need {service} connected and what for: your parent asks the user with ask_connection, and a run that starts after it is connected can use it."
    )
}

/// `typeof v === "string" ? v.trim() : ""`.
fn str_trim(v: Option<&Value>) -> &str {
    v.and_then(Value::as_str).map(js::trim).unwrap_or("")
}

/// The service and reason asked for, or the message for input the tool refuses.
fn connect_ask(input: &Value) -> Result<(String, String), String> {
    let service = squash_spaces(str_trim(js::get(input, "service")));
    if service.is_empty() {
        return Err("service is required: the tool's name as Connections lists it, e.g. \"linear\"".into());
    }
    if service.encode_utf16().count() > 100 {
        return Err("service is too long: use the tool's name as Connections lists it".into());
    }
    let reason = cut16(&squash_spaces(str_trim(js::get(input, "reason"))), 300).to_string();
    if reason.is_empty() {
        return Err("reason is required: one line on what you need it for".into());
    }
    Ok((service, reason))
}

/// The name without a leading "claude.ai " (how a connector shows on its card), lowercased, for loose matching.
fn loose(name: &str) -> String {
    let n = name.trim();
    let n = if n.get(..10).is_some_and(|p| p.eq_ignore_ascii_case("claude.ai ")) { &n[10..] } else { n };
    n.trim().to_lowercase()
}

/// What the asked name is among Claude's tools.
#[derive(Debug, PartialEq)]
pub enum Found<'a> {
    /// The exact name of one tool.
    Exact(&'a Value),
    /// Not exact, but one tool matches when case and the "claude.ai " prefix are ignored: its exact name.
    Like(String),
    /// Several tools match loosely: their names.
    Several(Vec<String>),
    None,
}

pub fn find<'a>(servers: &'a [Value], asked: &str) -> Found<'a> {
    if let Some(x) = servers.iter().find(|x| s(x, "name") == Some(asked)) {
        return Found::Exact(x);
    }
    let want = loose(asked);
    let like: Vec<String> = servers.iter().filter_map(|x| s(x, "name")).filter(|n| loose(n) == want).map(str::to_string).collect();
    match like.len() {
        0 => Found::None,
        1 => Found::Like(like.into_iter().next().unwrap_or_default()),
        _ => Found::Several(like),
    }
}

/// Whether the board can sign the user in to this tool (canLogin in ConnectionsDialog.tsx).
fn can_sign_in(srv: &Value) -> bool {
    matches!(s(srv, "transport"), Some("http" | "sse"))
}

const EXTERNAL: &str = "No box shown. Access to claude.ai connectors is managed outside the board. Only use tools available in this run.";

fn external(name: &str) -> bool {
    name.get(..10).is_some_and(|p| p.eq_ignore_ascii_case("claude.ai "))
}

/// The tool's reply for a service, or Ok(()) when the box is shown.
pub fn answer(servers: &[Value], service: &str) -> Result<(), String> {
    if external(service) { return Err(EXTERNAL.into()); }
    let srv = match find(servers, service) {
        Found::Exact(x) => x,
        Found::Like(name) if external(&name) => return Err(EXTERNAL.into()),
        Found::Like(name) => return Err(format!("No box shown. The tool is listed as \"{name}\": call ask_connection again with service: \"{name}\".")),
        Found::Several(names) => {
            let list = names.iter().map(|n| format!("\"{n}\"")).collect::<Vec<_>>().join(", ");
            return Err(format!("No box shown. Several tools match \"{service}\": {list}. Call ask_connection again with the exact name of the one you need."));
        }
        Found::None => {
            // A short list keeps the reply small on a Mac with many tools.
            let names: Vec<String> = servers.iter().filter_map(|x| s(x, "name")).take(40).map(|n| format!("\"{n}\"")).collect();
            let listed = if names.is_empty() { String::new() } else { format!(" Its tools are: {}.", names.join(", ")) };
            return Err(format!(
                "No box shown. \"{service}\" isn't one of Claude's tools on this Mac or on claude.ai.{listed} If none of them is the one you need, tell the user it isn't set up yet, and that they can add it in Connections (the ⋯ menu), with its own sign-in."
            ));
        }
    };
    if s(srv, "scope") == Some("claude.ai") { return Err(EXTERNAL.into()); }
    let name = s(srv, "name").unwrap_or(service);
    match s(srv, "status") {
        Some("connected") => Err(format!(
            "No box shown. {name} is already connected. If its tools are in your tool list, use them. If they aren't, it was connected after this run started: tell the user, end your turn, and the next run has it."
        )),
        Some("pending") => Err(format!(
            "No box shown. {name} is set up in a project's settings and waits for the user's approval in Claude Code, not for a sign-in. Tell the user to approve it there (or check Connections), then end your turn."
        )),
        _ if !can_sign_in(srv) => Err(format!(
            "No box shown. {name} doesn't use a sign-in, so a connect box can't fix it: it is a program on this Mac that isn't working. Tell the user to open Connections (the ⋯ menu), where its card shows what is wrong."
        )),
        _ => Ok(()),
    }
}

/// The reply for a service that is one of the board's own connections (name or server name, any case), or None.
pub fn connection_reply(conns: &[Value], service: &str, board: &str) -> Option<String> {
    let want = service.trim().to_lowercase();
    let c = conns.iter().find(|c| s(c, "name").map(str::to_lowercase).as_deref() == Some(want.as_str()) || s(c, "slug") == Some(want.as_str()))?;
    let name = s(c, "name").unwrap_or(service);
    let here = match c.get("boards") {
        Some(Value::Array(b)) => b.iter().any(|x| x.as_str() == Some(board)),
        _ => true,
    };
    if !here {
        return Some(format!(
            "No box shown. {name} is in Connections but off for this board. Tell the user they can turn it on for this board in Connections (the ⋯ menu), then end your turn: the next run gets it."
        ));
    }
    if s(c, "status") != Some("connected") {
        return Some(format!(
            "No box shown. {name} is in Connections and needs the user to sign in: tell the user to press Sign in on {name} in Connections (the ⋯ menu), then end your turn: the next run gets its tools."
        ));
    }
    let on: Vec<&str> = [("claude", "Claude"), ("codex", "Codex"), ("gemini", "Gemini"), ("grok", "Grok")]
        .iter()
        .filter(|(id, _)| c.get("ais").and_then(|a| a.get(*id)) == Some(&Value::Bool(true)))
        .map(|(_, n)| *n)
        .collect();
    let on = if on.is_empty() { "no AI yet".to_string() } else { on.join(", ") };
    Some(format!(
        "No box shown. {name} is connected in Connections (on for {on}). If its tools are in your tool list, use them. If they aren't, it is off for your AI or was turned on after this run started: tell the user they can turn it on for your AI in Connections (the ⋯ menu), then end your turn."
    ))
}

async fn ask_connection(a: &Value, cx: &Ctx) -> R<String> {
    let (board, ticket) = super::keys::box_place(cx, NO_BOX)?;
    let (service, _reason) = match connect_ask(a) {
        Ok(x) => x,
        Err(m) => return err(format!("{m}. Fix it and call ask_connection again.")),
    };
    if external(&service) { return err(EXTERNAL); }
    if let Some(id) = &ticket {
        let me = cx.client.get_ticket(&board, id).await.ok();
        if hidden_tool(me.as_ref()) {
            return err(tool_no_box(&service));
        }
    }
    let here = cx.on_chat_page().await;
    // A ckanban connection (the board's own list, every AI): its sign-in and switches are in Connections.
    if let Ok(list) = cx.client.list_connections().await
        && let Some(m) = connection_reply(arr(&list, "connections"), &service, &board)
    {
        return err(way_to_connections(&m, here));
    }
    let state = cx.client.claude_servers().await?;
    if let Err(m) = answer(arr(&state, "servers"), &service) {
        // An error result: the chat draws no box for this call.
        return err(way_to_connections(&m, here));
    }
    if cx.on_visit() {
        return err(super::NO_BOX_ON_VISIT);
    }
    if here {
        return Ok(format!("Shown to the user as a connect box for {service}, under your reply. End your reply now. When they are done the board starts your next reply here, and the service's tools are then in your tool list; if they skip it, carry on without it."));
    }
    Ok(format!(
        "Shown to the user as a connect box for {service}. End your turn now and wait: the board resumes you in a new run with a message saying {service} is connected (its tools are then in your tool list), or that the user skipped it and you carry on without it."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn servers() -> Vec<Value> {
        vec![
            json!({ "name": "claude.ai Gmail", "scope": "claude.ai", "transport": null, "status": "needs_auth" }),
            json!({ "name": "claude.ai Google Calendar", "scope": "claude.ai", "transport": null, "status": "connected" }),
            json!({ "name": "linear", "scope": "user", "transport": "http", "status": "needs_auth" }),
            json!({ "name": "files", "scope": "user", "transport": "stdio", "status": "failed" }),
            json!({ "name": "proj", "scope": "project", "transport": "http", "status": "pending" }),
            json!({ "name": "notes", "scope": "user", "transport": "http", "status": "failed" }),
            json!({ "name": "Notes", "scope": "board", "transport": "http", "status": "failed" }),
        ]
    }

    #[test]
    fn a_ckanban_connection_says_what_to_do_in_connections() {
        let conns = vec![
            json!({ "name": "Notion", "slug": "notion", "status": "connected", "boards": "all", "ais": { "claude": true, "codex": true } }),
            json!({ "name": "Linear", "slug": "linear", "status": "needs_reconnect", "boards": "all", "ais": {} }),
            json!({ "name": "Jira", "slug": "jira", "status": "connected", "boards": ["other"], "ais": {} }),
        ];
        assert!(connection_reply(&conns, "notion", "b").unwrap().contains("(on for Claude, Codex)"));
        assert!(connection_reply(&conns, "Linear", "b").unwrap().contains("press Sign in on Linear"));
        assert!(connection_reply(&conns, "jira", "b").unwrap().contains("off for this board"));
        assert_eq!(connection_reply(&conns, "claude.ai Gmail", "b"), None);
    }

    #[test]
    fn asks_are_checked() {
        assert_eq!(connect_ask(&json!({ "service": " claude.ai  Gmail ", "reason": " find the  invoice " })), Ok(("claude.ai Gmail".into(), "find the invoice".into())));
        assert!(connect_ask(&json!({ "reason": "r" })).unwrap_err().starts_with("service is required"));
        assert!(connect_ask(&json!({ "service": "x".repeat(101), "reason": "r" })).unwrap_err().starts_with("service is too long"));
        assert!(connect_ask(&json!({ "service": "x" })).unwrap_err().starts_with("reason is required"));
    }

    #[test]
    fn replies_per_case() {
        let list = servers();
        // Not connected and the board can sign in: the box.
        assert_eq!(answer(&list, "claude.ai Gmail").unwrap_err(), EXTERNAL);
        assert_eq!(answer(&list, "linear"), Ok(()));
        assert_eq!(answer(&list, "notes"), Ok(()));
        // Connected: no box.
        let m = answer(&list, "claude.ai Google Calendar").unwrap_err();
        assert_eq!(m, EXTERNAL);
        // Not one of Claude's tools: no box, add it in Connections.
        let m = answer(&list, "Dropbox").unwrap_err();
        assert!(m.contains("\"Dropbox\" isn't one of Claude's tools") && m.contains("add it in Connections"), "{m}");
        // A loose name: the exact one to call again with.
        assert_eq!(answer(&list, "gmail").unwrap_err(), EXTERNAL);
        assert!(answer(&list, "NOTES").unwrap_err().starts_with("No box shown. Several tools match \"NOTES\": \"notes\", \"Notes\"."));
        // No sign-in to fix it, or waiting for an approval: no box.
        assert!(answer(&list, "files").unwrap_err().contains("doesn't use a sign-in"));
        assert!(answer(&list, "proj").unwrap_err().contains("waits for the user's approval"));
        assert!(tool_no_box("claude.ai Gmail").contains("status \"questions\""));
    }
}
