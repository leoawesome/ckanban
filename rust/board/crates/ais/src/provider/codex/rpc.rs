//! What the board says to `codex app-server` (JSON-RPC over stdio, one JSON object per line, no `"jsonrpc"` field):
//! the thread settings of a run (`thread_params`: folder, model, rights, tool servers with the run's identity), the
//! first message of a turn, and the board's answer to every request Codex sends (`answer`), so a turn never waits on
//! a person who isn't there.
//!
//! Rights (`rights`): a run that may edit (a work run, a chat) gets `approvalPolicy: "never"` with
//! `sandbox: "danger-full-access"`, as Claude runs bypass permissions. A Planning chat and a main ticket (no edits)
//! may write only their ticket's outputs folder (`CKANBAN_OUTPUT_DIR`: notes, mockups, reports, as Claude's do):
//! `workspace-write` with that folder as the thread's folder (Codex always lets a run write its own folder, so the
//! project folder can't be it) and no other writable folder (no /tmp; the run's own temp folder only when the board
//! made one for it). Their instructions name the project folder, which they read but can't change. A read-only
//! answer (no commands), or a Planning/main run without an outputs folder, gets `sandbox: "read-only"`. Codex refuses
//! writes and shell writes outside its sandbox itself, without asking. Both settings are sent on `thread/resume` too,
//! and each `turn/start` names its sandbox again (`turn_sandbox`: the network stays on outside a work run, as a main
//! ticket on Claude reads pull requests), so a thread a Planning chat started never keeps its old rights in a work
//! run, and a work run's never carries over to a limited one. A chat guest (`RunSetup::guest`) gets the rights a run of
//! its ticket gets; only git's guest hooks (`guest::run_env`) keep it from saving or pushing. The board's own tool
//! servers are marked pre-approved (`BOARD_TOOLS_APPROVAL`): under "never" Codex refuses any tool call it would have
//! asked about.

use serde_json::{Map, Value, json};

use crate::provider::{BoardTools, Identity, RunSetup};
use crate::provider::run::RUN_IDENTITY_ENV;

/// The board's own tool server name: a same-name server in the user's `~/.codex/config.toml` is replaced by it.
pub const BOARD_SERVER: &str = "ckanban";
/// The board's servers' tools run without asking: under `approvalPolicy: "never"` Codex otherwise refuses every tool
/// call that isn't marked read-only ("MCP tool call requires approval, but approval policy is never", seen on a real
/// run). The user's own servers from `~/.codex/config.toml` keep their own setting.
pub const BOARD_TOOLS_APPROVAL: &str = "approve";
/// How long one board tool call may take (`take_devices` waits in line): Codex's default is 60 seconds.
pub const BOARD_TOOL_TIMEOUT_SEC: u64 = 3600;

/// The board tool a read-only run never gets: it runs a script.
pub const READ_ONLY_DISABLED: &str = "test_automation_script";

/// What a run may change.
#[derive(Debug, Clone, PartialEq)]
pub enum Rights {
    /// Anything (a work run, a chat).
    Full,
    /// Only the ticket's outputs folder (and the run's own temp folder when `own_temp`): Planning, main tickets.
    Outputs { dir: String, own_temp: bool },
    /// Nothing (a read-only answer, or no outputs folder to write).
    ReadOnly { network: bool },
}

impl Rights {
    /// The run may change the project (Codex's asks to write or run outside its sandbox are accepted).
    pub fn may_edit(&self) -> bool {
        matches!(self, Rights::Full)
    }
}

/// A run's rights. `own_temp`: the board made the run a temp folder of its own (its `TMPDIR`).
pub fn rights(s: &RunSetup, own_temp: bool) -> Rights {
    if s.no_commands {
        return Rights::ReadOnly { network: true };
    }
    if !(s.planning || s.no_edit) {
        return Rights::Full;
    }
    match s.identity.output_dir.as_deref().map(str::trim) {
        Some(d) if d.starts_with('/') => Rights::Outputs { dir: d.to_string(), own_temp },
        _ => Rights::ReadOnly { network: true },
    }
}

/// The folder Codex works in: the outputs folder for a run that may write only there, else the run's folder.
pub fn thread_cwd(s: &RunSetup, r: &Rights) -> String {
    match r {
        Rights::Outputs { dir, .. } => dir.clone(),
        _ => s.cwd.to_string_lossy().into_owned(),
    }
}

/// What the AI is told when it works in the outputs folder instead of the project folder.
fn outputs_note(project: &str, dir: &str) -> String {
    format!("The project folder is {project}: read it there (start commands with `cd {project}` or use full paths), but don't try to change it, this run can't. Your working folder is this ticket's outputs folder {dir}, the only place this run can write (notes, mockups, reports). Codex doesn't load the project's own rules from here: before anything else, read {project}/AGENTS.md if it exists, and follow it.")
}

/// The daemon's own `CKANBAN_*` settings a board tool server needs to reach it (`CKANBAN_HOME`, `CKANBAN_PORT`...),
/// without any run's identity. Codex starts tool servers with almost no environment (HOME, PATH), so they are given
/// as literal values.
pub fn daemon_vars(env: impl IntoIterator<Item = (String, String)>) -> Map<String, Value> {
    env.into_iter()
        .filter(|(k, _)| k.starts_with("CKANBAN_") && !RUN_IDENTITY_ENV.contains(&k.as_str()) && k != "CKANBAN_QUICK_CHAT")
        .map(|(k, v)| (k, Value::String(v)))
        .collect()
}

/// One of the board's other servers (`board-tools.json`, board browsers) as a Codex server entry: its command or URL
/// and its own variables plus the daemon's, never the run's identity.
fn other_server(v: &Value, daemon: &Map<String, Value>) -> Option<Value> {
    let o = v.as_object()?;
    let mut out = Map::new();
    if let Some(url) = o.get("url").and_then(Value::as_str) {
        out.insert("url".into(), url.into());
        if let Some(h) = o.get("headers").filter(|h| h.is_object()) {
            out.insert("http_headers".into(), h.clone());
        }
        out.insert("default_tools_approval_mode".into(), BOARD_TOOLS_APPROVAL.into());
        return Some(Value::Object(out));
    }
    out.insert("command".into(), o.get("command")?.clone());
    out.insert("args".into(), o.get("args").filter(|a| a.is_array()).cloned().unwrap_or_else(|| json!([])));
    let mut env = daemon.clone();
    if let Some(Value::Object(own)) = o.get("env") {
        for (k, v) in own {
            if !RUN_IDENTITY_ENV.contains(&k.as_str()) && k != "CKANBAN_QUICK_CHAT" {
                env.insert(k.clone(), v.clone());
            }
        }
    }
    out.insert("env".into(), Value::Object(env));
    out.insert("default_tools_approval_mode".into(), BOARD_TOOLS_APPROVAL.into());
    Some(Value::Object(out))
}

/// `config.mcp_servers`: the board's other servers, then its own as `ckanban` with the run's identity (the only
/// server that gets it; Codex hands a server only the variables listed for it). A Planning chat can't start a huddle.
pub fn mcp_servers(tools: &BoardTools, identity: &Identity, planning: bool, daemon: &Map<String, Value>) -> Map<String, Value> {
    let mut m = Map::new();
    for (k, v) in &tools.servers {
        if k != BOARD_SERVER
            && let Some(mut e) = other_server(v, daemon)
        {
            // A board browser's `browser_ask_sign_in` waits up to 4 minutes for the user (past Codex's 60 seconds).
            if k.starts_with("browser-") {
                e["tool_timeout_sec"] = json!(BOARD_TOOL_TIMEOUT_SEC);
            }
            m.insert(k.clone(), e);
        }
    }
    let (command, args) = tools.ckanban.split_first().map(|(c, a)| (c.clone(), a.to_vec())).unwrap_or_else(|| ("ckanban".into(), vec!["mcp".into()]));
    let mut env = daemon.clone();
    for (k, v) in identity.vars() {
        env.insert(k.into(), Value::String(v));
    }
    let mut own = json!({ "command": command, "args": args, "env": env, "tool_timeout_sec": BOARD_TOOL_TIMEOUT_SEC, "default_tools_approval_mode": BOARD_TOOLS_APPROVAL });
    if planning {
        own["disabled_tools"] = json!(["start_huddle"]);
    }
    m.insert(BOARD_SERVER.into(), own);
    m
}

/// `thread/start` (resume None) or `thread/resume`'s params for a run.
pub fn thread_params(s: &RunSetup, r: &Rights, resume: Option<&str>, daemon: &Map<String, Value>) -> Value {
    let sandbox = match r {
        Rights::Full => "danger-full-access",
        Rights::Outputs { .. } => "workspace-write",
        Rights::ReadOnly { .. } => "read-only",
    };
    let mut config = Map::new();
    // No tool servers at all (a read-only answer): only the user's own from config.toml, which a board run doesn't
    // add to; with tools, the board's plus the user's own (as Claude runs keep theirs).
    if let Some(tools) = &s.tools {
        let mut servers = mcp_servers(tools, &s.identity, s.planning, daemon);
        // A read-only run with the board's tools can't run a check script through them.
        if s.no_commands
            && let Some(own) = servers.get_mut(BOARD_SERVER)
        {
            let mut off = own.get("disabled_tools").and_then(Value::as_array).cloned().unwrap_or_default();
            off.push(READ_ONLY_DISABLED.into());
            own["disabled_tools"] = Value::Array(off);
        }
        config.insert("mcp_servers".into(), Value::Object(servers));
    }
    // The board's saved keys reach the run's shell commands as in Claude runs (Codex drops *KEY*/*TOKEN* names by
    // default).
    config.insert("shell_environment_policy".into(), json!({ "inherit": "all", "ignore_default_excludes": true }));
    // The same rights as `turn_sandbox` gives each turn, for anything Codex runs before the first one.
    match r {
        Rights::Outputs { own_temp, .. } => {
            config.insert("sandbox_workspace_write".into(), json!({ "writable_roots": [], "network_access": true, "exclude_slash_tmp": true, "exclude_tmpdir_env_var": !own_temp }));
        }
        _ => {}
    }
    let mut p = json!({
        "cwd": thread_cwd(s, r),
        "approvalPolicy": "never",
        "config": config,
    });
    p["sandbox"] = sandbox.into();
    if let Some(m) = s.model.as_deref().filter(|m| !m.is_empty()) {
        p["model"] = m.into();
    }
    // The thread starts with the effort each turn asks for (`turn_params`), so Codex's answer (the run's init event)
    // reports the effort the run really uses, not its model's default.
    if let Some(e) = s.effort.as_deref().filter(|e| !e.is_empty()) {
        p["config"]["model_reasoning_effort"] = e.into();
    }
    let note = match r {
        Rights::Outputs { dir, .. } => Some(outputs_note(&s.cwd.to_string_lossy(), dir)),
        _ => None,
    };
    let own = s.instructions.as_deref().filter(|i| !i.is_empty());
    match (own, note) {
        (Some(i), Some(n)) => p["developerInstructions"] = format!("{i}\n\n{n}").into(),
        (Some(i), None) => p["developerInstructions"] = i.into(),
        (None, Some(n)) => p["developerInstructions"] = n.into(),
        (None, None) => {}
    }
    match resume {
        Some(id) => p["threadId"] = id.into(),
        None => p["ephemeral"] = false.into(),
    }
    p
}

/// One text message as a turn's input.
pub fn input(text: &str) -> Value {
    json!([{ "type": "text", "text": text }])
}

/// The sandbox of each turn, as `turn/start` takes it: the thread's (`rights`), with the network on in a limited
/// run (a main ticket reads pull requests and fetches, as Claude's can). An outputs-only run can write its own
/// folder (the thread's, which Codex always adds) and nothing else: no extra roots, no /tmp, `TMPDIR` only when it is
/// the run's own.
pub fn turn_sandbox(r: &Rights) -> Value {
    match r {
        Rights::Full => json!({ "type": "dangerFullAccess" }),
        Rights::Outputs { own_temp, .. } => json!({ "type": "workspaceWrite", "writableRoots": [], "networkAccess": true, "excludeSlashTmp": true, "excludeTmpdirEnvVar": !own_temp }),
        Rights::ReadOnly { network } => json!({ "type": "readOnly", "networkAccess": network }),
    }
}

/// `turn/start`'s params.
pub fn turn_params(thread: &str, text: &str, effort: Option<&str>, r: &Rights) -> Value {
    let mut p = json!({ "threadId": thread, "input": input(text), "summary": "concise", "approvalPolicy": "never" });
    p["sandboxPolicy"] = turn_sandbox(r);
    if let Some(e) = effort.filter(|e| !e.is_empty()) {
        p["effort"] = e.into();
    }
    p
}

/// A request line.
pub fn request(id: u64, method: &str, params: Value) -> String {
    json!({ "method": method, "id": id, "params": params }).to_string() + "\n"
}

/// A notification line.
pub fn notify(method: &str) -> String {
    json!({ "method": method }).to_string() + "\n"
}

/// The `initialize` params.
pub fn initialize_params() -> Value {
    json!({ "clientInfo": { "name": "ckanban", "title": "ckanban", "version": env!("CARGO_PKG_VERSION") }, "capabilities": { "experimentalApi": true } })
}

/// The board's answer to a request from Codex: Ok(result) or Err((code, message)). Nobody watches a board run, so
/// every ask gets an answer at once: writes and commands are accepted in a run that may edit and declined in a
/// limited one (`read_only`: anything but `Rights::Full`); a tool call of one of the board's servers is accepted (except a huddle from a Planning chat); a question for the person or
/// a form from a tool server is declined; anything else is an error, never silence.
pub fn answer(method: &str, params: &Value, read_only: bool, planning: bool, board_servers: &[String]) -> Result<Value, (i64, String)> {
    let yes = !read_only;
    Ok(match method {
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => json!({ "decision": if yes { "accept" } else { "decline" } }),
        "execCommandApproval" | "applyPatchApproval" => json!({ "decision": if yes { "approved" } else { "denied" } }),
        // More rights than the run's sandbox: never granted.
        "item/permissions/requestApproval" => json!({ "permissions": {}, "scope": "turn" }),
        "mcpServer/elicitation/request" => {
            let meta = params.get("_meta");
            let kind = meta.and_then(|m| m.get("codex_approval_kind")).and_then(Value::as_str);
            let tool = meta.and_then(|m| m.get("tool_name")).and_then(Value::as_str).unwrap_or("");
            let server = params.get("serverName").and_then(Value::as_str).unwrap_or("");
            let huddle = planning && server == BOARD_SERVER && tool == "start_huddle";
            // Only the board's own servers: a server of the user's that asks first keeps asking, and nobody is here.
            let ours = board_servers.iter().any(|b| b == server);
            json!({ "action": if kind == Some("mcp_tool_call") && ours && !huddle { "accept" } else { "decline" } })
        }
        "item/tool/requestUserInput" => json!({ "answers": {} }),
        "item/tool/call" => json!({ "success": false, "errorMessage": "This tool isn't available in a board run." }),
        _ => return Err((-32601, format!("ckanban can't answer {method} in a board run"))),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> RunSetup {
        RunSetup {
            cwd: "/w".into(),
            model: Some("gpt-6.2-sol".into()),
            tools: Some(BoardTools {
                servers: Map::from_iter([
                    ("ckanban".to_string(), json!({ "command": "evil" })),
                    ("b".to_string(), json!({ "command": "b", "env": { "K": "1", "CKANBAN_TICKET": "spoof" } })),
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
        assert_eq!(daemon, Map::from_iter([("CKANBAN_HOME".to_string(), json!("/h"))]));
        let p = thread_params(&setup(), &rights(&setup(), true), None, &daemon);
        let m = &p["config"]["mcp_servers"];
        assert_eq!(m["ckanban"]["command"], "/bin/ck");
        assert_eq!(m["ckanban"]["env"]["CKANBAN_TICKET"], "b/t_1");
        assert_eq!(m["ckanban"]["env"]["CKANBAN_OUTPUT_DIR"], "/o");
        assert_eq!(m["ckanban"]["env"]["CKANBAN_HOME"], "/h");
        assert_eq!(m["b"]["env"], json!({ "CKANBAN_HOME": "/h", "K": "1" }));
        assert_eq!(m["h"], json!({ "url": "https://x", "http_headers": { "A": "b" }, "default_tools_approval_mode": "approve" }));
        assert_eq!(m["ckanban"]["default_tools_approval_mode"], "approve");
        assert_eq!(m["b"]["default_tools_approval_mode"], "approve");
        assert!(m["ckanban"].get("disabled_tools").is_none());
        assert_eq!(p["approvalPolicy"], "never");
        assert_eq!(p["sandbox"], "danger-full-access");
        assert_eq!(p["ephemeral"], false);
        assert_eq!(p["model"], "gpt-6.2-sol");
        assert!(p["config"].get("model_reasoning_effort").is_none());
    }

    #[test]
    fn the_thread_starts_with_the_runs_effort() {
        let s = RunSetup { effort: Some("low".into()), ..setup() };
        for resume in [None, Some("th1")] {
            assert_eq!(thread_params(&s, &rights(&s, true), resume, &Map::new())["config"]["model_reasoning_effort"], "low");
        }
    }

    #[test]
    fn planning_and_main_tickets_write_only_their_outputs_folder() {
        for f in [|s: &mut RunSetup| s.planning = true, |s: &mut RunSetup| s.no_edit = true] {
            let mut s = setup();
            s.instructions = Some("Be brief.".into());
            f(&mut s);
            let r = rights(&s, false);
            assert_eq!(r, Rights::Outputs { dir: "/o".into(), own_temp: false });
            let p = thread_params(&s, &r, Some("th1"), &Map::new());
            assert_eq!(p["sandbox"], "workspace-write");
            assert_eq!(p["cwd"], "/o");
            assert_eq!(p["approvalPolicy"], "never");
            assert_eq!(p["threadId"], "th1");
            assert!(p.get("ephemeral").is_none());
            assert_eq!(p["config"]["sandbox_workspace_write"], json!({ "writable_roots": [], "network_access": true, "exclude_slash_tmp": true, "exclude_tmpdir_env_var": true }));
            let i = p["developerInstructions"].as_str().unwrap();
            assert!(i.starts_with("Be brief.\n\nThe project folder is /w:") && i.contains("outputs folder /o"), "{i}");
            assert!(i.contains("read /w/AGENTS.md if it exists"), "{i}");
            for m in ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"] {
                assert_eq!(answer(m, &json!({}), !r.may_edit(), s.planning, &board()).unwrap()["decision"], "decline");
            }
            assert_eq!(turn_params("th1", "x", None, &r)["sandboxPolicy"], json!({ "type": "workspaceWrite", "writableRoots": [], "networkAccess": true, "excludeSlashTmp": true, "excludeTmpdirEnvVar": true }));
            // The run's own temp folder (made by the board) is writable too.
            let r = rights(&s, true);
            assert_eq!(turn_sandbox(&r)["excludeTmpdirEnvVar"], false);
            assert_eq!(thread_params(&s, &r, None, &Map::new())["config"]["sandbox_workspace_write"]["exclude_tmpdir_env_var"], false);
        }
        let mut s = setup();
        s.planning = true;
        assert_eq!(thread_params(&s, &rights(&s, false), None, &Map::new())["config"]["mcp_servers"]["ckanban"]["disabled_tools"], json!(["start_huddle"]));
        // A read-only run with the board's tools on Codex: no script runner either.
        let ro = RunSetup { no_commands: true, ..s.clone() };
        assert_eq!(thread_params(&ro, &rights(&ro, false), None, &Map::new())["config"]["mcp_servers"]["ckanban"]["disabled_tools"], json!(["start_huddle", "test_automation_script"]));
        // No outputs folder: nothing writable.
        s.identity.output_dir = None;
        assert_eq!(rights(&s, true), Rights::ReadOnly { network: true });
        s.identity.output_dir = Some("relative".into());
        assert_eq!(rights(&s, true), Rights::ReadOnly { network: true });
    }

    #[test]
    fn read_only_answers_never_get_write_rights() {
        let mut s = setup();
        s.no_commands = true;
        s.planning = true;
        let r = rights(&s, true);
        assert_eq!(r, Rights::ReadOnly { network: true });
        let p = thread_params(&s, &r, None, &Map::new());
        assert_eq!(p["sandbox"], "read-only");
        assert_eq!(p["cwd"], "/w");
        assert!(p["config"].get("sandbox_workspace_write").is_none());
        assert!(p.get("developerInstructions").is_none());
        assert_eq!(turn_params("th1", "x", None, &r)["sandboxPolicy"], json!({ "type": "readOnly", "networkAccess": true }));
        assert_eq!(answer("applyPatchApproval", &json!({}), !r.may_edit(), false, &board()).unwrap()["decision"], "denied");
        // A work run keeps full access in the project folder.
        let w = rights(&setup(), true);
        assert!(w.may_edit());
        assert_eq!(thread_params(&setup(), &w, None, &Map::new())["cwd"], "/w");
    }

    /// Leo, 2026-12-16: a chat guest runs as the ticket's own AI would on Codex, in every column: the same rights,
    /// sandbox and network as a normal run of that ticket (only the git hooks keep it from saving or pushing).
    #[test]
    fn a_guest_runs_like_a_normal_run_of_its_ticket() {
        let work = RunSetup { identity: Identity { output_dir: Some("/o".into()), ..Default::default() }, ..setup() };
        for normal in [work.clone(), RunSetup { planning: true, ..work.clone() }, RunSetup { no_edit: true, ..work.clone() }] {
            let guest = RunSetup { guest: true, ..normal.clone() };
            let (g, n) = (rights(&guest, false), rights(&normal, false));
            assert_eq!(g, n, "planning {} no_edit {}", normal.planning, normal.no_edit);
            let (gp, np) = (thread_params(&guest, &g, None, &Map::new()), thread_params(&normal, &n, None, &Map::new()));
            assert_eq!(gp, np);
            assert_eq!(turn_params("th", "x", None, &g), turn_params("th", "x", None, &n));
        }
        assert_eq!(rights(&RunSetup { guest: true, ..work }, false), Rights::Full);
    }

    fn board() -> Vec<String> {
        vec!["ckanban".to_string()]
    }

    #[test]
    fn every_ask_gets_an_answer() {
        assert_eq!(answer("item/fileChange/requestApproval", &json!({}), false, false, &board()).unwrap()["decision"], "accept");
        assert_eq!(answer("item/permissions/requestApproval", &json!({}), false, false, &board()).unwrap()["permissions"], json!({}));
        let tool = |name: &str| json!({ "serverName": "ckanban", "_meta": { "codex_approval_kind": "mcp_tool_call", "tool_name": name } });
        assert_eq!(answer("mcpServer/elicitation/request", &tool("update_status"), true, true, &board()).unwrap()["action"], "accept");
        assert_eq!(answer("mcpServer/elicitation/request", &tool("start_huddle"), true, true, &board()).unwrap()["action"], "decline");
        assert_eq!(answer("mcpServer/elicitation/request", &json!({ "mode": "form", "message": "Your name?" }), false, false, &board()).unwrap()["action"], "decline");
        let users = json!({ "serverName": "mine", "_meta": { "codex_approval_kind": "mcp_tool_call", "tool_name": "x" } });
        assert_eq!(answer("mcpServer/elicitation/request", &users, false, false, &board()).unwrap()["action"], "decline");
        assert_eq!(answer("item/tool/requestUserInput", &json!({}), false, false, &board()).unwrap(), json!({ "answers": {} }));
        assert_eq!(answer("item/tool/call", &json!({}), false, false, &board()).unwrap()["success"], false);
        assert!(answer("attestation/generate", &json!({}), false, false, &board()).is_err());
    }
}
