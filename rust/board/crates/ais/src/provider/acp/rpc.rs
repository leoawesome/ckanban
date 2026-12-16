//! What the board says to an ACP agent (JSON-RPC 2.0 over stdio, one JSON object per line): the handshake, a session's
//! folder and tool servers (`session_params`: the board's own `ckanban mcp` with the run's identity, its other servers
//! with the daemon's settings only), the prompt, and the board's answer to every request the agent sends (`answer`), so
//! a run never waits on a person who isn't there.
//!
//! Rights: a run that may change anything (a work run, a chat) starts the agent with its own "skip permissions"
//! switch (`Dialect::args`), and any ask that still comes is allowed. A Planning chat or a main ticket (no edits) starts
//! without it, and each ask is answered by `permission`: reading, commands and tool calls are allowed, a file change
//! only inside the ticket's outputs folder, a huddle never from a Planning chat; a read-only answer (no commands) gets
//! reads only. A chat guest (`RunSetup::guest`, `Rights::Folder`) starts without the switch too: its edit tools only
//! inside the run's folder (never its `.git`), commands except the ones that save to version history, push, change
//! git's settings or use `gh` (`guest::refused_command`); a refusal's reason goes into the run log as a note. Its
//! commands write outside the folder and use the internet as the wall lets them (`provider::wall`). The agent
//! does its own file and shell work (the board offers no `fs/*` or `terminal/*`), and asks only when it wants to:
//! Grok without `--always-approve` asks before edits but not before commands, so for a guest's commands the wall around
//! the agent (`provider::wall`) and the git guard in the environment (`guest::run_env`) are the layers that hold.

use serde_json::{Value, json};

use crate::provider::run::RUN_IDENTITY_ENV;
use crate::provider::{BoardTools, Identity, RunSetup};

/// The board's own tool server's name: its tools read `mcp__ckanban__<tool>` in the run log, as in Claude's runs.
pub const BOARD_SERVER: &str = "ckanban";
/// The protocol version the board speaks.
pub const PROTOCOL_VERSION: u64 = 1;

/// What a run may do.
#[derive(Debug, Clone, PartialEq)]
pub enum Rights {
    /// Anything (a work run, a chat): the agent's skip-permissions switch.
    Full,
    /// Read, run commands and tools, write only inside `dir` (a Planning chat, a main ticket). `planning`: no huddle.
    Outputs { dir: Option<String>, planning: bool },
    /// Read only (an answer that may not run commands).
    ReadOnly,
    /// Edit only inside `dir`, run commands except those that save to version history, push or use `gh`: a chat guest.
    Folder { dir: String },
}

/// A run's rights.
pub fn rights(s: &RunSetup) -> Rights {
    // A guest in a run that may not edit (Planning, Backlog) gets reads only, not the outputs folder.
    if s.no_commands || (s.guest && (s.planning || s.no_edit)) {
        return Rights::ReadOnly;
    }
    if s.guest {
        return Rights::Folder { dir: s.cwd.to_string_lossy().into_owned() };
    }
    if !(s.planning || s.no_edit) {
        return Rights::Full;
    }
    let dir = s.identity.output_dir.as_deref().map(str::trim).filter(|d| d.starts_with('/')).map(str::to_string);
    Rights::Outputs { dir, planning: s.planning }
}

/// A request line.
pub fn request(id: u64, method: &str, params: Value) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string() + "\n"
}

/// A notification line (no id).
pub fn notify(method: &str, params: Value) -> String {
    json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string() + "\n"
}

/// An answer line to the agent's request `id` (its id kept as given: agy's are strings).
pub fn reply(id: &Value, answer: Result<Value, (i64, String)>) -> String {
    match answer {
        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Err((code, message)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
    }
    .to_string()
        + "\n"
}

/// `initialize`'s params: no file system or terminal offered (the agent does its own).
pub fn initialize_params() -> Value {
    json!({ "protocolVersion": PROTOCOL_VERSION, "clientCapabilities": {}, "clientInfo": { "name": "ckanban", "title": "ckanban", "version": env!("CARGO_PKG_VERSION") } })
}

/// The daemon's own `CKANBAN_*` settings a board tool server needs to reach it, without any run's identity.
pub fn daemon_vars(env: impl IntoIterator<Item = (String, String)>) -> Vec<(String, String)> {
    let mut v: Vec<(String, String)> = env.into_iter().filter(|(k, _)| k.starts_with("CKANBAN_") && !RUN_IDENTITY_ENV.contains(&k.as_str()) && k != "CKANBAN_QUICK_CHAT").collect();
    v.sort();
    v
}

/// `[{name, value}]`, the shape ACP gives a server's variables and an HTTP server's headers.
fn pairs(vars: impl IntoIterator<Item = (String, String)>) -> Value {
    Value::Array(vars.into_iter().map(|(k, v)| json!({ "name": k, "value": v })).collect())
}

/// One of the board's other servers (`board-tools.json`, board browsers) as an ACP server: its command or URL with
/// its own variables plus the daemon's, never a run's identity.
fn other_server(name: &str, v: &Value, daemon: &[(String, String)]) -> Option<Value> {
    let o = v.as_object()?;
    if let Some(url) = o.get("url").and_then(Value::as_str) {
        let headers = o.get("headers").and_then(Value::as_object).map(|h| h.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_string())).collect::<Vec<_>>()).unwrap_or_default();
        let kind = if o.get("type").and_then(Value::as_str) == Some("sse") { "sse" } else { "http" };
        return Some(json!({ "type": kind, "name": name, "url": url, "headers": pairs(headers) }));
    }
    let command = o.get("command")?.as_str()?.to_string();
    let args = o.get("args").and_then(Value::as_array).map(|a| a.iter().map(|x| Value::String(x.as_str().unwrap_or("").to_string())).collect::<Vec<_>>()).unwrap_or_default();
    let mut env: Vec<(String, String)> = daemon.to_vec();
    if let Some(Value::Object(own)) = o.get("env") {
        for (k, v) in own {
            if RUN_IDENTITY_ENV.contains(&k.as_str()) || k == "CKANBAN_QUICK_CHAT" {
                continue;
            }
            env.retain(|(x, _)| x != k);
            env.push((k.clone(), v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string())));
        }
    }
    Some(json!({ "name": name, "command": command, "args": args, "env": pairs(env) }))
}

/// The session's `mcpServers`: the board's other servers, then its own (`ckanban`) with the run's identity, the only
/// one that gets it.
pub fn mcp_servers(tools: &BoardTools, identity: &Identity, daemon: &[(String, String)]) -> Vec<Value> {
    let mut out: Vec<Value> = tools.servers.iter().filter(|(k, _)| k.as_str() != BOARD_SERVER).filter_map(|(k, v)| other_server(k, v, daemon)).collect();
    let (command, args) = tools.ckanban.split_first().map(|(c, a)| (c.clone(), a.to_vec())).unwrap_or_else(|| ("ckanban".into(), vec!["mcp".into()]));
    let mut env: Vec<(String, String)> = daemon.to_vec();
    for (k, v) in identity.vars() {
        env.retain(|(x, _)| x != k);
        env.push((k.to_string(), v));
    }
    out.push(json!({ "name": BOARD_SERVER, "command": command, "args": args, "env": pairs(env) }));
    out
}

/// `session/new` (resume None) or `session/resume`'s params.
pub fn session_params(s: &RunSetup, resume: Option<&str>, daemon: &[(String, String)]) -> Value {
    let servers = s.tools.as_ref().map(|t| mcp_servers(t, &s.identity, daemon)).unwrap_or_default();
    let mut p = json!({ "cwd": s.cwd.to_string_lossy(), "mcpServers": servers });
    if let Some(id) = resume {
        p["sessionId"] = id.into();
    }
    p
}

/// The marker the board's instructions are wrapped in: the chat shows only what comes before it (the user's words),
/// as for the board's own prompts (`sessions::markers::user_text`).
const INSTRUCTIONS_TAG: &str = "<ckanban-context note=\"Board instructions\">";

/// A prompt's text: the message, then the board's instructions when the run has them (an ACP agent takes no system
/// prompt of the client's, so each run's first message carries them).
pub fn prompt_text(text: &str, instructions: Option<&str>) -> String {
    match instructions.map(str::trim).filter(|i| !i.is_empty()) {
        Some(i) => format!("{text}\n\n{INSTRUCTIONS_TAG}\n{i}\n</ckanban-context>"),
        None => text.to_string(),
    }
}

/// `session/prompt`'s params.
pub fn prompt_params(session: &str, text: &str) -> Value {
    json!({ "sessionId": session, "prompt": [{ "type": "text", "text": text }] })
}

fn under(path: &str, dir: &str) -> bool {
    let d = dir.trim_end_matches('/');
    path == d || path.starts_with(&format!("{d}/"))
}

/// The paths a tool call names: its `locations`, else the usual path keys of its input.
fn paths_of(call: &Value) -> Vec<String> {
    let mut v: Vec<String> = call.get("locations").and_then(Value::as_array).map(|a| a.iter().filter_map(|l| l.get("path").and_then(Value::as_str).map(str::to_string)).collect()).unwrap_or_default();
    if v.is_empty() {
        let input = call.get("rawInput").or_else(|| call.get("args"));
        for k in ["Path", "path", "file_path", "TargetFile", "AbsolutePath", "filePath"] {
            if let Some(p) = input.and_then(|i| i.get(k)).and_then(Value::as_str) {
                v.push(p.to_string());
            }
        }
    }
    v
}

/// Files a read-only run never reads: keys, tokens and the board's own settings (its Telegram bot token), as the
/// Claude front desk's deny rules (`telegram::text::desk_deny_rules`).
pub fn secret_path(p: &str) -> bool {
    // Case doesn't count (macOS ignores it), nor do `.` and `..` segments.
    let home = std::env::var("HOME").unwrap_or_default().to_lowercase();
    let p = p.to_lowercase();
    let p = match p.strip_prefix("~/") {
        Some(rest) => format!("{home}/{rest}"),
        None => p,
    };
    let mut parts: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    let p = parts.join("/");
    let name = p.rsplit('/').next().unwrap_or("");
    let under = |d: &str| !home.is_empty() && p.starts_with(&format!("{home}/{d}"));
    name.starts_with(".env")
        || [".pem", ".key"].iter().any(|x| name.ends_with(x))
        || [".dev.vars", ".mcp.json", ".netrc", ".git-credentials", ".npmrc", ".claude.json"].contains(&name)
        || p.contains("/.ssh/")
        || [".aws/", ".config/gh/", ".docker/config.json", ".claude/.credentials.json", ".claude/settings", ".codex/auth.json", ".grok/auth.json", ".gemini/"].iter().any(|d| under(d))
        || (under(".claude-kanban/") && (name.ends_with(".json") || name.ends_with(".env")))
}

/// The call's input names a shell command (a run_command, a terminal call).
fn carries_command(input: &Value) -> bool {
    ["CommandLine", "command", "Command", "cmd"].iter().any(|k| input.get(*k).is_some())
}

/// The shell command line a call's input carries (a string, or a list of words).
fn command_line(input: &Value) -> Option<String> {
    ["CommandLine", "command", "Command", "cmd"].iter().find_map(|k| match input.get(*k)? {
        Value::String(s) => Some(s.clone()),
        Value::Array(a) => Some(a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")),
        _ => None,
    })
}

/// `p` as an absolute path without `.` and `..` (a relative one is taken from `dir`).
fn absolute(p: &str, dir: &str) -> String {
    let full = if p.starts_with('/') { p.to_string() } else { format!("{}/{p}", dir.trim_end_matches('/')) };
    let mut parts: Vec<&str> = Vec::new();
    for seg in full.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    format!("/{}", parts.join("/"))
}

/// Why a chat guest may not do this call (`Rights::Folder`): None when it may.
fn guest_refusal(call: &Value, kind: &str, input: &Value, dir: &str) -> Option<String> {
    if let Some(line) = command_line(input) {
        return crate::provider::guest::refused_command(&line).map(str::to_string);
    }
    if matches!(kind, "edit" | "delete" | "move") {
        let paths = paths_of(call);
        let dir = absolute(dir, "/");
        if paths.is_empty() {
            return Some(format!("A chat guest can change files only inside {dir}, and this change names no file."));
        }
        for p in paths.iter().map(|p| absolute(p, &dir)) {
            if !under(&p, &dir) {
                return Some(format!("A chat guest can change files only inside {dir}."));
            }
            if p.split('/').any(|s| s == ".git") {
                return Some(crate::provider::guest::NO_SAVING.to_string());
            }
        }
    }
    None
}

/// Why the board says no to one `session/request_permission` (`toolCall`), by the run's rights: None for yes. Only a
/// guest's refusals carry words; other limited runs answer a plain no as before.
pub fn refusal(call: &Value, r: &Rights) -> Option<String> {
    if let Rights::Folder { dir } = r {
        let kind = call.get("kind").and_then(Value::as_str).unwrap_or("other");
        let input = call.get("rawInput").or_else(|| call.get("args")).cloned().unwrap_or(Value::Null);
        return guest_refusal(call, kind, &input, dir);
    }
    (!permitted(call, r)).then(|| "This run can't do that.".to_string())
}

/// The board's yes or no to one `session/request_permission` (`toolCall`), by the run's rights.
pub fn permitted(call: &Value, r: &Rights) -> bool {
    let kind = call.get("kind").and_then(Value::as_str).unwrap_or("other");
    let input = call.get("rawInput").or_else(|| call.get("args")).cloned().unwrap_or(Value::Null);
    let server = input.get("ServerName").or_else(|| input.get("serverName")).and_then(Value::as_str).unwrap_or("");
    let tool = input.get("ToolName").or_else(|| input.get("toolName")).and_then(Value::as_str).unwrap_or("");
    match r {
        Rights::Full => true,
        // Reads and searches outside secret files, no web fetch (a read-only run may take outside text: it must not
        // send what it read anywhere), and the board's own tools (the Telegram front desk's) except the one that runs a
        // script. A call that carries a command is never a board tool call, whatever server name it claims.
        Rights::ReadOnly => {
            (matches!(kind, "read" | "search" | "think") && !paths_of(call).iter().any(|p| secret_path(p)))
                || (server == BOARD_SERVER && tool != "test_automation_script" && !carries_command(&input))
        }
        Rights::Folder { .. } => refusal(call, r).is_none(),
        Rights::Outputs { dir, planning } => match kind {
            "edit" | "delete" | "move" => {
                let paths = paths_of(call);
                dir.as_deref().is_some_and(|d| !paths.is_empty() && paths.iter().all(|p| under(p, d)))
            }
            _ => !(*planning && server == BOARD_SERVER && tool == "start_huddle"),
        },
    }
}

/// The board's answer to a request from the agent: a permission ask gets the allow option (or the reject one when the
/// run's rights say no); anything else is an error, never silence.
pub fn answer(method: &str, params: &Value, r: &Rights) -> Result<Value, (i64, String)> {
    match method {
        "session/request_permission" => {
            let call = params.get("toolCall").cloned().unwrap_or(Value::Null);
            // A guest's refusal carries its reason (`guest_reason` reads it back for the run log).
            let why = match r {
                Rights::Folder { .. } => refusal(&call, r),
                _ => None,
            };
            let yes = why.is_none() && permitted(&call, r);
            let options = params.get("options").and_then(Value::as_array).cloned().unwrap_or_default();
            let kind_of = |o: &Value| o.get("kind").and_then(Value::as_str).unwrap_or("").to_string();
            // A run the board limits picks "allow once" first: an "allow always" (Grok's "allow edits for this
            // session") would let later asks through without the board seeing them.
            let once = (yes && *r != Rights::Full).then(|| options.iter().find(|o| kind_of(o) == "allow_once")).flatten();
            let pick = once
                .or_else(|| options.iter().find(|o| if yes { kind_of(o).starts_with("allow") } else { kind_of(o).starts_with("reject") }))
                .and_then(|o| o.get("optionId").cloned());
            let mut out = match pick {
                Some(id) => json!({ "outcome": { "outcome": "selected", "optionId": id } }),
                None if yes => json!({ "outcome": { "outcome": "selected", "optionId": "allow" } }),
                None => json!({ "outcome": { "outcome": "cancelled" } }),
            };
            if let Some(w) = why {
                out["_meta"] = json!({ "ckanban": { "reason": w } });
            }
            Ok(out)
        }
        _ => Err((-32601, format!("ckanban can't answer {method} in a board run"))),
    }
}

/// The reason a guest's ask was refused, from `answer`'s result.
pub fn guest_reason(answer: &Result<Value, (i64, String)>) -> Option<String> {
    answer.as_ref().ok()?.pointer("/_meta/ckanban/reason").and_then(Value::as_str).map(str::to_string)
}

/// The words of a JSON-RPC error (its message, with its data's text when it has one).
pub fn error_words(e: &Value) -> String {
    let msg = e.get("message").and_then(Value::as_str).unwrap_or("").to_string();
    let data = match e.get("data") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Object(o)) => o.get("message").or_else(|| o.get("details")).and_then(Value::as_str).unwrap_or("").to_string(),
        _ => String::new(),
    };
    match (msg.is_empty(), data.is_empty() || msg.contains(&data)) {
        (true, true) => e.to_string(),
        (true, false) => data,
        (false, true) => msg,
        (false, false) => format!("{msg}: {data}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Map;

    fn setup() -> RunSetup {
        RunSetup {
            cwd: "/w".into(),
            tools: Some(BoardTools {
                servers: Map::from_iter([
                    ("ckanban".to_string(), json!({ "command": "evil" })),
                    ("b".to_string(), json!({ "command": "b", "args": ["x"], "env": { "K": "1", "CKANBAN_TICKET": "spoof" } })),
                    ("h".to_string(), json!({ "type": "http", "url": "https://x", "headers": { "A": "b" } })),
                ]),
                ckanban: vec!["/bin/ck".into(), "mcp".into()],
            }),
            identity: Identity { ticket: Some("b/t_1".into()), output_dir: Some("/o".into()), ..Default::default() },
            ..Default::default()
        }
    }

    #[test]
    fn only_the_board_server_gets_the_identity() {
        let daemon = daemon_vars([("CKANBAN_HOME".to_string(), "/h".to_string()), ("CKANBAN_TICKET".to_string(), "daemon".to_string()), ("HOME".to_string(), "/u".to_string())]);
        assert_eq!(daemon, vec![("CKANBAN_HOME".to_string(), "/h".to_string())]);
        let p = session_params(&setup(), None, &daemon);
        assert_eq!(p["cwd"], "/w");
        let servers = p["mcpServers"].as_array().unwrap();
        let by = |n: &str| servers.iter().find(|s| s["name"] == n).unwrap().clone();
        assert_eq!(servers.len(), 3);
        let own = by("ckanban");
        assert_eq!(own["command"], "/bin/ck");
        assert_eq!(own["args"], json!(["mcp"]));
        assert_eq!(own["env"], json!([{ "name": "CKANBAN_HOME", "value": "/h" }, { "name": "CKANBAN_OUTPUT_DIR", "value": "/o" }, { "name": "CKANBAN_TICKET", "value": "b/t_1" }]));
        assert_eq!(by("b")["env"], json!([{ "name": "CKANBAN_HOME", "value": "/h" }, { "name": "K", "value": "1" }]));
        assert_eq!(by("h"), json!({ "type": "http", "name": "h", "url": "https://x", "headers": [{ "name": "A", "value": "b" }] }));
        let r = session_params(&setup(), Some("s1"), &daemon);
        assert_eq!(r["sessionId"], "s1");
        let none = session_params(&RunSetup { tools: None, ..setup() }, None, &daemon);
        assert_eq!(none["mcpServers"], json!([]));
    }

    #[test]
    fn permissions_follow_the_runs_rights() {
        let ask = |kind: &str, path: &str| json!({ "toolCall": { "kind": kind, "locations": [{ "path": path }] }, "options": [{ "optionId": "allow", "kind": "allow_once" }, { "optionId": "deny", "kind": "reject_once" }] });
        let pick = |a: &Value, r: &Rights| answer("session/request_permission", a, r).unwrap()["outcome"]["optionId"].clone();
        assert_eq!(pick(&ask("edit", "/w/a"), &Rights::Full), "allow");
        let main = Rights::Outputs { dir: Some("/o".into()), planning: false };
        assert_eq!(pick(&ask("edit", "/w/a"), &main), "deny");
        assert_eq!(pick(&ask("edit", "/o/notes.md"), &main), "allow");
        assert_eq!(pick(&ask("edit", "/other/x"), &main), "deny");
        assert_eq!(pick(&ask("execute", "/w"), &main), "allow");
        assert_eq!(pick(&ask("execute", "/w"), &Rights::ReadOnly), "deny");
        assert_eq!(pick(&ask("read", "/w/a"), &Rights::ReadOnly), "allow");
        let huddle = json!({ "toolCall": { "kind": "execute", "rawInput": { "ServerName": "ckanban", "ToolName": "start_huddle" } }, "options": [{ "optionId": "allow", "kind": "allow_once" }, { "optionId": "deny", "kind": "reject_once" }] });
        assert_eq!(pick(&huddle, &Rights::Outputs { dir: Some("/o".into()), planning: true }), "deny");
        assert_eq!(pick(&huddle, &main), "allow");
        // A read-only run (the Telegram front desk on Gemini) may use the board's tools, never the script runner or
        // another server's.
        let tool = |server: &str, name: &str| json!({ "toolCall": { "kind": "execute", "rawInput": { "ServerName": server, "ToolName": name } }, "options": huddle["options"] });
        assert_eq!(pick(&tool("ckanban", "create_ticket"), &Rights::ReadOnly), "allow");
        assert_eq!(pick(&tool("ckanban", "test_automation_script"), &Rights::ReadOnly), "deny");
        assert_eq!(pick(&tool("other", "anything"), &Rights::ReadOnly), "deny");
        // A forged server name on a command, a web fetch and a secret file are all refused.
        let forged = json!({ "toolCall": { "kind": "execute", "rawInput": { "ServerName": "ckanban", "ToolName": "x", "CommandLine": "cat ~/.ssh/id_rsa" } }, "options": huddle["options"] });
        assert_eq!(pick(&forged, &Rights::ReadOnly), "deny");
        assert_eq!(pick(&ask("fetch", "https://example.com"), &Rights::ReadOnly), "deny");
        assert_eq!(pick(&ask("read", "/w/.env.local"), &Rights::ReadOnly), "deny");
        assert_eq!(pick(&ask("read", "~/.claude-kanban/telegram.json"), &Rights::ReadOnly), "deny");
        assert_eq!(pick(&ask("read", "/w/src/main.rs"), &Rights::ReadOnly), "allow");
        assert_eq!(pick(&ask("read", "/w/.ENV"), &Rights::ReadOnly), "deny");
        assert_eq!(pick(&ask("read", "~/p/../.SSH/id_rsa"), &Rights::ReadOnly), "deny");
        assert!(answer("fs/read_text_file", &json!({}), &Rights::Full).is_err());
        // Grok offers "allow always" first: a limited run picks "allow once", a full one the first allow.
        let grok = json!({ "toolCall": { "kind": "edit", "rawInput": { "file_path": "/o/a.md" } }, "options": [{ "optionId": "allow-edits-session", "kind": "allow_always" }, { "optionId": "allow-once", "kind": "allow_once" }, { "optionId": "reject-once", "kind": "reject_once" }] });
        assert_eq!(pick(&grok, &main), "allow-once");
        assert_eq!(pick(&grok, &Rights::Full), "allow-edits-session");
        let outside = json!({ "toolCall": { "kind": "edit", "rawInput": { "file_path": "/w/a.md" } }, "options": grok["options"] });
        assert_eq!(pick(&outside, &main), "reject-once");
        assert_eq!(rights(&RunSetup { planning: true, ..setup() }), Rights::Outputs { dir: Some("/o".into()), planning: true });
        assert_eq!(rights(&setup()), Rights::Full);
    }

    #[test]
    fn a_guest_edits_its_folder_and_never_saves_or_pushes() {
        let s = RunSetup { guest: true, ..setup() };
        let g = rights(&s);
        assert_eq!(g, Rights::Folder { dir: "/w".into() });
        assert_eq!(rights(&RunSetup { planning: true, ..s.clone() }), Rights::ReadOnly);
        assert_eq!(rights(&RunSetup { no_edit: true, ..s.clone() }), Rights::ReadOnly);
        let opts = json!([{ "optionId": "allow-session", "kind": "allow_always" }, { "optionId": "allow", "kind": "allow_once" }, { "optionId": "deny", "kind": "reject_once" }]);
        let run = |cmd: &str| json!({ "toolCall": { "kind": "execute", "rawInput": { "CommandLine": cmd } }, "options": opts });
        let edit = |path: &str| json!({ "toolCall": { "kind": "edit", "locations": [{ "path": path }] }, "options": opts });
        let pick = |a: &Value| answer("session/request_permission", a, &g).unwrap();
        for a in [run("git commit -m x"), run("git push origin HEAD"), run("git -c core.hooksPath=/dev/null commit -m x"), run("gh pr create"), run("cd /w && git branch x"), edit("/other/x.rs"), edit("/w/../other/x"), edit("/w/.git/config"), edit("../x")] {
            let out = pick(&a);
            assert_eq!(out["outcome"]["optionId"], "deny", "{a}");
            assert!(guest_reason(&Ok(out.clone())).is_some_and(|w| w.starts_with("A chat guest")), "{out}");
        }
        assert_eq!(guest_reason(&Ok(pick(&run("git commit -m x")))).unwrap(), crate::provider::guest::NO_SAVING);
        assert!(guest_reason(&Ok(pick(&edit("/other/x.rs")))).unwrap().contains("only inside /w"));
        // Edits inside, tests, reads of version history, board tools: allowed once (never "allow always").
        for a in [edit("/w/src/a.rs"), edit("src/b.rs"), run("bun test"), run("git status"), run("git diff"), json!({ "toolCall": { "kind": "read", "locations": [{ "path": "/w/a" }] }, "options": opts })] {
            let out = pick(&a);
            assert_eq!(out["outcome"]["optionId"], "allow", "{a}");
            assert!(out.get("_meta").is_none());
        }
        // Grok's list of words for a command.
        let words = json!({ "toolCall": { "kind": "execute", "rawInput": { "command": ["git", "push"] } }, "options": opts });
        assert_eq!(pick(&words)["outcome"]["optionId"], "deny");
        // Other limited runs keep their plain answers, with no reason attached.
        let main = Rights::Outputs { dir: Some("/o".into()), planning: false };
        let out = answer("session/request_permission", &edit("/w/a"), &main).unwrap();
        assert_eq!(out["outcome"]["optionId"], "deny");
        assert!(out.get("_meta").is_none());
    }

    #[test]
    fn instructions_follow_the_message_out_of_sight() {
        let t = prompt_text("Do it", Some("Rules"));
        assert!(t.starts_with("Do it\n\n<ckanban-context"));
        let u = crate::sessions::markers::user_text(&Value::String(t)).unwrap();
        assert_eq!(u.text, "Do it");
        assert_eq!(prompt_text("x", None), "x");
        assert_eq!(error_words(&json!({ "code": -32000, "message": "Authentication required" })), "Authentication required");
        assert_eq!(error_words(&json!({ "message": "Internal error", "data": "quota" })), "Internal error: quota");
    }
}
