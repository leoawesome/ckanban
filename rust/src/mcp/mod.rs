//! `ckanban-rs mcp`: the stdio MCP server (newline-delimited JSON-RPC 2.0), the port of `ckanban mcp`
//! (src/mcp/server.ts). Same protocol answers, the same tools (69 then, ask_connection, answer_review, set_note and set_plan since) with the same names, descriptions and input schemas
//! (tools.json, generated from Bun's TOOLS before P4, edited by hand since), and the same answers and refusals: the tools
//! call the daemon over HTTP (client.rs) and build the same texts.
//!
//! Every tool runs here (one file per group, as in src/mcp/); none starts Bun.

mod artifact;
mod client;
mod connect;
mod control;
mod family;
mod forms;
mod huddles;
mod js;
mod keys;
mod memory;
mod proposals;
mod reads;
mod schedules;
pub mod send_cards;
pub mod text;
mod tickets;
mod workflow;

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use ckanban_board::team::own_board;
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex;

use client::{Client, Fail, R, RUN_ENV, err};

/// What tools/list answers: Bun's TOOLS as generated before P4 (the source since).
const TOOLS_JSON: &str = include_str!("tools.json");

pub mod sha256;

/// `toolsVersion`: a fingerprint of the board tools' names, descriptions and options (the first 16 hex of SHA-256 of
/// `JSON.stringify(TOOLS.map((t) => [t.name, t.description, t.inputSchema]))`), so a resumed session hears when a new
/// version changed them. None when the list can't be read.
pub fn tools_version() -> Option<String> {
    let tools: Vec<serde_json::Value> = serde_json::from_str(TOOLS_JSON).ok()?;
    let list: Vec<serde_json::Value> = tools
        .iter()
        .map(|t| serde_json::Value::Array(vec![t.get("name").cloned().unwrap_or(serde_json::Value::Null), t.get("description").cloned().unwrap_or(serde_json::Value::Null), t.get("inputSchema").cloned().unwrap_or(serde_json::Value::Null)]))
        .collect();
    let text = ckanban_board::runs::js::stringify(&serde_json::Value::Array(list));
    Some(sha256::hex(text.as_bytes())[..16].to_string())
}
const PROTOCOL_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS: &str = "Tools for the user's local ckanban board. Use them to put work on the board, \
find what to do next, or check on, start or steer tickets. Tickets you create land in Backlog in interview mode by default. \
Schedules (create_schedule etc.) make the board create and run a ticket on a cron, for work that should happen regularly; \
schedule_job runs a ticket or a command once at a set time. \
A board chat, run, huddle seat or visit may use every tool on its own judgment, on any board: the board logs who changed what. \
delete_ticket, delete_schedule and delete_automation delete at once and can't be undone; propose_delete lets the user decide with a card. \
ask_questions, propose_ticket, propose_branch, propose_teammate and propose_squad are for the board's ticket chats and a teammate's own chat on the Chat page: they show a form or cards to the user. \
propose_helper_rule suggests a line for what the teammate that watches the alerts knows about the user; the user's Add on its card saves it.";

/// This process's environment; `get` gives only set, non-empty values (JS truthiness of `env[X]`).
pub struct Env(HashMap<String, String>);

impl Env {
    pub fn from_process() -> Self {
        Env(std::env::vars().collect())
    }
    pub fn get(&self, k: &str) -> Option<&str> {
        self.0.get(k).map(String::as_str).filter(|v| !v.is_empty())
    }
}

/// What every tool gets (ToolContext).
pub struct Ctx {
    pub client: Client,
    pub cwd: PathBuf,
    pub env: Env,
    /// `clientInfo.name` the MCP client sent (initialize, or a request's `_meta`): "claude-code" for Claude Code.
    pub client_name: std::sync::OnceLock<String>,
    /// A remote agent calling through the board's `/mcp` address with its key (`crate::remote_agents`): no folder, no
    /// environment, and only the tools in `REMOTE_ALLOWED`.
    pub remote: Option<crate::remote_agents::Caller>,
    /// The board the last tool call worked on (`slug`), for a remote agent's log.
    pub resolved: std::sync::Mutex<Option<String>>,
}

/// The only tools a remote agent gets (an allowlist: a tool added to the board later stays hidden from remote agents
/// until it is added here): reading and listing tickets, families, comments and chats, making tickets, commenting,
/// chatting with a ticket (as the agent), changing, moving and stopping tickets as a run may, and listing schedules
/// and one-time jobs. Their board routes treat the agent like a board run
/// (`Req::not_user`), and the board refuses any other route from it (`crate::remote_agents::board_gate`). Left out
/// on purpose: huddles (they would act as the user), schedules and one-time jobs that run (a job can be a shell
/// command), deleting, files on this Mac by path, artifacts, cards and pushes in the user's name, a feature's status
/// (`update_status`: a run may only write its own feature's, and its pull request links feed the PR checker) and the
/// card note and plan (`set_note` and `set_plan` are only for runs).
pub const REMOTE_ALLOWED: [&str; 17] = [
    "create_teammate", "manage_teammate",
    "list_profiles",
    "list_tickets",
    "get_ticket",
    "get_family",
    "search_chat",
    "read_chat",
    "create_ticket",
    "update_ticket",
    "move_ticket",
    "stop_ticket",
    "comment_ticket",
    "chat_ticket",
    "list_schedules",
    "schedule_history",
    "list_jobs",
];

impl Ctx {
    /// A remote agent's context for one request: its own HTTP client to the board (with the agent's name on every
    /// request, and none of the run or chat headers, since its environment is empty).
    pub fn for_remote(port: u16, caller: crate::remote_agents::Caller) -> Ctx {
        let env = Env(HashMap::new());
        Ctx { client: Client::for_agent(port, &caller.name, &caller.id), cwd: PathBuf::new(), env, client_name: Default::default(), remote: Some(caller), resolved: Default::default() }
    }
}

/// The name of a line of tools.json (one tool a line).
fn tool_name(line: &str) -> Option<String> {
    serde_json::from_str::<Value>(line).ok()?.get("name").and_then(Value::as_str).map(str::to_string)
}

fn tool_lines() -> impl Iterator<Item = &'static str> {
    TOOLS_JSON.lines().filter(|l| l.starts_with('{')).map(|l| l.trim_end_matches(','))
}

fn known_tool(name: &str) -> bool {
    static T: std::sync::OnceLock<std::collections::HashSet<String>> = std::sync::OnceLock::new();
    T.get_or_init(|| tool_lines().filter_map(tool_name).collect()).contains(name)
}

/// The tools/list array of a process on this Mac: every tool. `prs`: `offers_prs`.
fn own_tools_list(prs: bool) -> &'static str {
    static T: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    static NO_PRS: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    if prs {
        T.get_or_init(|| tool_lines().collect::<Vec<_>>().join(","))
    } else {
        NO_PRS.get_or_init(|| tool_lines().map(without_prs).collect::<Vec<_>>().join(","))
    }
}

/// follow_up without its pull request part; any other tool as it is.
fn without_prs(line: &str) -> String {
    if tool_name(line).as_deref() != Some("follow_up") {
        return line.to_string();
    }
    let mut v: Value = serde_json::from_str(line).unwrap_or_default();
    if let Some(p) = v.pointer_mut("/inputSchema/properties/waitsFor/properties").and_then(Value::as_object_mut) {
        p.shift_remove("pullRequest");
        p.shift_remove("events");
    }
    v.to_string()
}

/// Whether waiting for a pull request can work where this process runs: a folder with version history, on a computer
/// with GitHub's `gh`. The board refuses it otherwise too (`runloop/followup_waits.rs`).
fn offers_prs(cwd: &std::path::Path, path: &str) -> bool {
    cwd.ancestors().any(|d| d.join(".git").exists()) && ckanban_board::provider::claude::install::which("gh", path).is_some()
}

/// The tools/list array a remote agent gets: only `REMOTE_ALLOWED`.
fn remote_tools_list() -> &'static str {
    static T: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    T.get_or_init(|| {
        tool_lines().filter(|l| tool_name(l).is_some_and(|n| REMOTE_ALLOWED.contains(&n.as_str()))).collect::<Vec<_>>().join(",")
    })
}

/// The tools/list array of an ask_ticket answer (`CKANBAN_ASK`): only the reading tools in `ASK_TOOLS`.
fn ask_tools_list() -> &'static str {
    static T: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    T.get_or_init(|| {
        tool_lines().filter(|l| tool_name(l).is_some_and(|n| ASK_TOOLS.contains(&n.as_str()))).collect::<Vec<_>>().join(",")
    })
}

use ckanban_board::runloop::ask::ASK_TOOLS;

/// `ckanban-rs mcp`: serves stdin/stdout until stdin ends, then waits for the calls still running.
pub fn main() -> std::process::ExitCode {
    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("ckanban-rs: {e}");
            return std::process::ExitCode::from(1);
        }
    };
    rt.block_on(serve());
    std::process::ExitCode::SUCCESS
}

async fn serve() {
    let env = Env::from_process();
    let root = crate::settings::data_root();
    let config = std::fs::read_to_string(root.join("config.json")).ok();
    let port = crate::settings::board_port(env.get("CKANBAN_PORT"), config.as_deref());
    let cwd = std::env::current_dir().unwrap_or_default();
    let ctx = Arc::new(Ctx { client: Client::new(port, &env), cwd, env, client_name: Default::default(), remote: None, resolved: Default::default() });
    let out = Arc::new(Mutex::new(tokio::io::stdout()));
    let mut stdin = tokio::io::stdin();
    let mut buf: Vec<u8> = vec![];
    let mut chunk = vec![0u8; 64 * 1024];
    let mut pending = vec![];
    loop {
        let n = match stdin.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        buf.extend_from_slice(&chunk[..n]);
        while let Some(nl) = buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = buf.drain(..=nl).collect();
            handle_line(&line[..line.len() - 1], &ctx, &out, &mut pending);
        }
    }
    handle_line(&buf, &ctx, &out, &mut pending);
    for p in pending {
        let _ = p.await;
    }
}

fn handle_line(line: &[u8], ctx: &Arc<Ctx>, out: &Arc<Mutex<tokio::io::Stdout>>, pending: &mut Vec<tokio::task::JoinHandle<()>>) {
    let text = String::from_utf8_lossy(line);
    if js::trim(&text).is_empty() {
        return;
    }
    let msg: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(_) => {
            let out = out.clone();
            pending.push(tokio::spawn(async move { write(&out, r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse error"}}"#.into()).await }));
            return;
        }
    };
    let msgs = match msg {
        Value::Array(a) => a,
        m => vec![m],
    };
    for m in msgs {
        let ctx = ctx.clone();
        let out = out.clone();
        pending.push(tokio::spawn(async move {
            if let Some(reply) = handle_message(&m, &ctx).await {
                write(&out, reply).await;
            }
        }));
    }
}

async fn write(out: &Arc<Mutex<tokio::io::Stdout>>, line: String) {
    let mut o = out.lock().await;
    let _ = o.write_all(format!("{line}\n").as_bytes()).await;
    let _ = o.flush().await;
}

/// `JSON.stringify` of a string.
fn q(s: &str) -> String {
    Value::String(s.to_string()).to_string()
}

/// One JSON-RPC message: the reply line, or None for notifications (handleMessage). Shared by the stdio server and
/// the remote agents' HTTP endpoint (`crate::remote_agents::endpoint`).
pub async fn handle_message(msg: &Value, ctx: &Ctx) -> Option<String> {
    // A batch entry that isn't an object makes Bun's handler throw before it can answer: no reply.
    msg.as_object()?;
    let id = match js::get(msg, "id") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v),
    };
    let id_json = id.map_or("null".to_string(), Value::to_string);
    let reply = |result: String| Some(format!(r#"{{"jsonrpc":"2.0","id":{id_json},"result":{result}}}"#));
    let params = js::get(msg, "params").cloned().unwrap_or(Value::Null);
    if let Some(name) = client_name_of(&params) {
        let _ = ctx.client_name.set(name);
    }
    match js::get(msg, "method").and_then(Value::as_str) {
        Some("initialize") => {
            let asked = js::s(&params, "protocolVersion");
            let version = asked.filter(|a| PROTOCOL_VERSIONS.contains(a)).unwrap_or(PROTOCOL_VERSIONS[0]);
            let server_version = option_env!("CKANBAN_VERSION").unwrap_or("dev");
            reply(format!(
                r#"{{"protocolVersion":{},"capabilities":{{"tools":{{}}}},"serverInfo":{{"name":"ckanban","version":{}}},"instructions":{}}}"#,
                q(version),
                q(server_version),
                q(INSTRUCTIONS)
            ))
        }
        Some("ping") => reply("{}".into()),
        Some("tools/list") => reply(format!(
            r#"{{"tools":[{}]}}"#,
            if ctx.ask().is_some() {
                ask_tools_list().to_owned()
            } else if ctx.remote.is_some() {
                remote_tools_list().to_owned()
            } else {
                own_tools_list(offers_prs(&ctx.cwd, &std::env::var("PATH").unwrap_or_default())).to_owned()
            }
        )),
        Some("tools/call") => {
            let name = match js::get(&params, "name") {
                None | Some(Value::Null) => String::new(),
                v => js::show(v),
            };
            reply(call_tool(&name, js::get(&params, "arguments"), ctx).await)
        }
        _ => {
            id?;
            let method = js::show(js::get(msg, "method"));
            Some(format!(r#"{{"jsonrpc":"2.0","id":{id_json},"error":{{"code":-32601,"message":{}}}}}"#, q(&format!("method not found: {method}"))))
        }
    }
}

/// The client's name in `initialize` params (`clientInfo.name`) or a request's `_meta` (newer protocol), kept to
/// lowercase letters, digits and `-` (at most 40), so it is safe in a header.
fn client_name_of(params: &Value) -> Option<String> {
    let info = js::get(params, "clientInfo").or_else(|| js::get(params, "_meta").and_then(|m| js::get(m, "io.modelcontextprotocol/clientInfo")));
    let name: String = info.and_then(|i| js::s(i, "name"))?.to_lowercase().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(40).collect();
    (!name.is_empty()).then_some(name)
}

/// A tool result as Bun writes it: one text block, isError only when true.
fn result_text(text: &str, is_error: bool) -> String {
    let e = if is_error { r#","isError":true"# } else { "" };
    format!(r#"{{"content":[{{"type":"text","text":{}}}]{e}}}"#, q(text))
}

/// callTool: runs the tool; a thrown error becomes an error result.
async fn call_tool(name: &str, args: Option<&Value>, ctx: &Ctx) -> String {
    if !known_tool(name) {
        return result_text(&format!("unknown tool {name}"), true);
    }
    if ctx.remote.is_some() && !REMOTE_ALLOWED.contains(&name) {
        return result_text(&format!("{name} isn't available to remote agents. Ask the user to do it on the board."), true);
    }
    let empty = Value::Object(Default::default());
    let args = match args {
        None | Some(Value::Null) => &empty,
        Some(a) => a,
    };
    let out = async {
        if let Some((_, target)) = ctx.ask() {
            ask_check(name, args, target)?;
        }
        run_tool(name, args, ctx).await
    }
    .await;
    match out {
        Ok(t) => result_text(&t, false),
        Err(Fail::Msg(m)) => result_text(&m, true),
    }
}

async fn run_tool(name: &str, a: &Value, cx: &Ctx) -> R<String> {
    if let Some(words) = not_shown(name, cx).await {
        return Ok(words.into());
    }
    match cx.home_chat() {
        Some(bot) if (CARD_TOOLS.contains(&name) || BOX_TOOLS.contains(&name)) && cx.on_chat_page().await => on_page(name, a, cx, bot).await,
        _ => run_plain(name, a, cx).await,
    }
}

/// A form, card or box in a teammate's chat on the Chat page: the tool checks the call as anywhere, then the board keeps
/// what it shows with the reply (`chatpage/cards.rs`).
async fn on_page(name: &str, a: &Value, cx: &Ctx, bot: &str) -> R<String> {
    let mut a = a.clone();
    // The card says which board it is for, by its slug.
    if opt_str(&a, "profile").is_some() {
        a["profile"] = cx.slug(&a).await?.into();
    }
    // Asked at once with its text: there is no ticket here to compare it with.
    let words = if name == "propose_snippet" { SHOWN.to_string() } else { run_plain(name, &a, cx).await? };
    cx.client.show_card(bot, name, &a, &words).await?;
    Ok(words)
}

async fn run_plain(name: &str, a: &Value, cx: &Ctx) -> R<String> {
    if let Some(r) = artifact::run(name, a, cx).await {
        return r;
    }
    if let Some(r) = tickets::run(name, a, cx).await {
        return r;
    }
    if let Some(r) = workflow::run(name, a, cx).await {
        return r;
    }
    if let Some(r) = family::run(name, a, cx).await {
        return r;
    }
    if let Some(r) = send_cards::run(name, a, cx).await {
        return r;
    }
    if let Some(r) = forms::run(name, a, cx).await {
        return r;
    }
    if let Some(r) = huddles::run(name, a, cx).await {
        return r;
    }
    if let Some(r) = schedules::run(name, a, cx).await {
        return r;
    }
    if let Some(r) = keys::run(name, a, cx).await {
        return r;
    }
    if let Some(r) = connect::run(name, a, cx).await {
        return r;
    }
    if let Some(r) = proposals::run(name, a, cx).await {
        return r;
    }
    if let Some(r) = reads::run(name, a, cx).await {
        return r;
    }
    if let Some(r) = control::run(name, a, cx).await {
        return r;
    }
    if let Some(r) = memory::run(name, a, cx).await {
        return r;
    }
    err(format!("unknown tool {name}"))
}

/// An ask_ticket answer (`CKANBAN_ASK`) reads its one ticket: only the `ASK_TOOLS`, and only about `target` (the
/// daemon checks the same on every request).
fn ask_check(name: &str, args: &Value, target: &str) -> R<()> {
    if !ASK_TOOLS.contains(&name) {
        return err(format!("{name} doesn't work in an ask_ticket answer: only search_chat, read_chat, get_ticket and get_family, about ticket {target}"));
    }
    for key in ["id", "ticket"] {
        if let Some(other) = opt_str(args, key).filter(|v| *v != target) {
            return err(format!("this ask_ticket answer may only read ticket {target}, not {other}"));
        }
    }
    Ok(())
}

// ---- What every group uses (src/mcp/shared.ts and the profile lookup of src/cli/client.ts) ----

/// Set on board-started claude processes, also an ask_ticket fork that has no other board variable.
pub const OUTPUT_DIR_ENV: &str = "CKANBAN_OUTPUT_DIR";

impl Ctx {
    /// CKANBAN_TICKET, the board run this process belongs to.
    pub fn run_env(&self) -> Option<&str> {
        self.env.get(RUN_ENV)
    }
    /// The ticket a board run belongs to (runTicketId).
    pub fn run_ticket(&self) -> Option<&str> {
        self.run_env().and_then(|v| v.split('/').nth(1)).filter(|s| !s.is_empty())
    }
    /// The board a board run belongs to (runProfile).
    pub fn run_profile(&self) -> Option<&str> {
        self.run_env().and_then(|v| v.split('/').next()).filter(|s| !s.is_empty())
    }
    /// A Claude session outside the board: no board run, quick chat, huddle agent or ask_ticket fork
    /// (`CKANBAN_OUTPUT_DIR` alone, `board/crates/runloop/src/runloop/ask.rs`) started this process.
    /// Its `x-ckanban-source` for a chat message: `outside:<client name>` (`outside` when the client gave none).
    pub fn outside_source(&self) -> Option<String> {
        let board = [RUN_ENV, client::QUICK_CHAT_ENV, client::HUDDLE_AGENT_ENV, OUTPUT_DIR_ENV, client::ASK_ENV].iter().any(|k| self.env.get(k).is_some());
        // A remote agent's chat messages carry its own name (`client::AGENT_HEADER`).
        if board || self.remote.is_some() {
            return None;
        }
        Some(self.client_name.get().map_or_else(|| "outside".to_string(), |n| format!("outside:{n}")))
    }
    /// A normal quick chat this process runs in (`CKANBAN_QUICK_CHAT` = "<board>/<chat id>", no board run): its board
    /// and chat.
    pub fn quick_chat(&self) -> Option<(&str, &str)> {
        if self.run_env().is_some() {
            return None;
        }
        let (board, id) = self.env.get(client::QUICK_CHAT_ENV)?.split_once('/')?;
        (!board.is_empty() && !id.is_empty()).then_some((board, id))
    }
    /// The board a chat's tools mean when none is named: where it works. For a teammate with a home board that isn't the
    /// board its chat is saved on (`quick_chat`).
    pub fn chat_board(&self) -> Option<&str> {
        let (saved_on, _) = self.quick_chat()?;
        Some(self.env.get(client::CHAT_BOARD_ENV).filter(|b| !b.is_empty()).unwrap_or(saved_on))
    }
    /// The teammate whose own ongoing chat this process runs in (chat id `home<teammate's id>`).
    pub fn home_chat(&self) -> Option<&str> {
        self.quick_chat()?.1.strip_prefix("home").filter(|b| !b.is_empty())
    }
    /// A teammate's visit to another board, or its exchange with another teammate, sent from the Chat page (chat id `trip...`).
    pub fn on_visit(&self) -> bool {
        self.quick_chat().is_some_and(|(_, id)| ckanban_board::quickchat::service::trip::is_trip(id))
    }
    /// Whether this process answers in a teammate's own chat while the Chat page is on: what it
    /// shows is kept by that page. When the board can't say, it counts as on: a card nobody sees is worse than an error.
    pub async fn on_chat_page(&self) -> bool {
        self.home_chat().is_some() && self.client.chat_page().await.map_or(true, |p| p.get("on") != Some(&Value::Bool(false)))
    }
    /// An ask_ticket answer this process serves (`CKANBAN_ASK` = "<board>/<ticket>/<secret>"): the board and the one
    /// ticket it may read.
    pub fn ask(&self) -> Option<(&str, &str)> {
        let mut it = self.env.get(client::ASK_ENV)?.splitn(3, '/');
        let (board, id) = (it.next()?, it.next()?);
        (!board.is_empty() && !id.is_empty()).then_some((board, id))
    }
    pub fn caller(&self) -> client::Caller {
        client::Caller { run: self.run_env().map(str::to_string), agent: self.env.get(client::HUDDLE_AGENT_ENV).map(str::to_string) }
    }

    /// slugFor: `profile`, else the run's or quick chat's board, else the board whose folder holds the working folder.
    pub async fn slug(&self, args: &Value) -> R<String> {
        // An ask_ticket answer stays on its ticket's board.
        if let Some((board, _)) = self.ask() {
            return match js::s(args, "profile").filter(|p| !js::trim(p).is_empty()) {
                Some(p) if p != board => err(format!("this ask_ticket answer may only read board {board}")),
                _ => Ok(board.to_string()),
            };
        }
        let explicit = js::s(args, "profile").filter(|p| !js::trim(p).is_empty()).map(str::to_string).or_else(|| self.run_profile().or_else(|| self.chat_board()).map(str::to_string));
        let profiles = self.client.list_profiles().await?;
        let list = profiles.as_array().cloned().unwrap_or_default();
        let slug = if self.remote.is_some() {
            remote_profile(&list, explicit.as_deref()).await?
        } else {
            resolve_profile(&list, explicit.as_deref(), &self.cwd).await?
        };
        if let Ok(mut r) = self.resolved.lock() {
            *r = Some(slug.clone());
        }
        Ok(slug)
    }
}

/// `str(args, key)`: a non-blank string, else "<key> is required".
pub fn req_str<'a>(args: &'a Value, key: &str) -> R<&'a str> {
    match js::s(args, key) {
        Some(v) if !js::trim(v).is_empty() => Ok(v),
        _ => err(format!("{key} is required")),
    }
}

/// `str(args, key, false)`: a non-blank string or None.
pub fn opt_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    js::s(args, key).filter(|v| !js::trim(v).is_empty())
}

/// realpathSync, else path.resolve.
fn real(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| resolve(p))
}

/// path.resolve of one path: absolute against the working folder, `.` and `..` folded.
fn resolve(p: &Path) -> PathBuf {
    let full = if p.is_absolute() { p.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(p) };
    let mut out = PathBuf::from("/");
    for c in full.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(x) => out.push(x),
            _ => {}
        }
    }
    out
}

fn contains(parent: &str, child: &str) -> bool {
    child == parent || child.starts_with(&if parent.ends_with('/') { parent.to_string() } else { format!("{parent}/") })
}

/// The profile with the deepest `path` containing `dir` (deepestProfile).
fn deepest<'a>(profiles: &'a [Value], dir: &str) -> Option<&'a Value> {
    let mut best: Option<&Value> = None;
    let mut best_len: isize = -1;
    for p in profiles {
        let path = real(Path::new(&js::sh(p, "path"))).to_string_lossy().to_string();
        if contains(&path, dir) && path.len() as isize > best_len {
            best = Some(p);
            best_len = path.len() as isize;
        }
    }
    best
}

/// Main checkout of the git repo `dir` is in (mainCheckout).
async fn main_checkout(dir: &str) -> Option<String> {
    let out = tokio::process::Command::new("git")
        .args(["rev-parse", "--path-format=absolute", "--git-common-dir"])
        .current_dir(dir)
        .stderr(std::process::Stdio::null())
        .output()
        .await
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let common = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if common.is_empty() || !Path::new(&common).is_absolute() {
        return None;
    }
    let parent = Path::new(&common).parent().unwrap_or(Path::new("/"));
    Some(real(parent).to_string_lossy().to_string())
}

/// resolveProfile: the explicit slug or name, else the folder's board (worktrees count as their main checkout).
async fn resolve_profile(profiles: &[Value], explicit: Option<&str>, cwd: &Path) -> R<String> {
    if let Some(want) = explicit.map(js::trim).filter(|w| !w.is_empty()) {
        let lower = want.to_lowercase();
        let hit = profiles.iter().find(|p| js::s(p, "slug") == Some(want)).or_else(|| profiles.iter().find(|p| js::sh(p, "name").to_lowercase() == lower));
        return match hit {
            Some(p) => Ok(js::sh(p, "slug")),
            // A teammate's own board that isn't there yet: what is sent there makes it.
            None if own_board::bot_of(want).is_some() => Ok(want.to_string()),
            None => err(format!("no profile \"{want}\". {}", text::profile_list(profiles))),
        };
    }
    let cwd = real(cwd).to_string_lossy().to_string();
    if let Some(p) = deepest(profiles, &cwd) {
        return Ok(js::sh(p, "slug"));
    }
    if let Some(main) = main_checkout(&cwd).await.filter(|m| *m != cwd) {
        if let Some(p) = deepest(profiles, &main) {
            return Ok(js::sh(p, "slug"));
        }
    }
    err(format!("no profile matches {cwd}; pass a profile. {}", text::profile_list(profiles)))
}

/// A remote agent's board: the one it names, else the only board; it has no folder to match.
async fn remote_profile(profiles: &[Value], explicit: Option<&str>) -> R<String> {
    if explicit.is_some_and(|w| !js::trim(w).is_empty()) {
        return resolve_profile(profiles, explicit, Path::new("/")).await;
    }
    let users: Vec<&Value> = profiles.iter().filter(|p| js::s(p, "ofTeammate").is_none()).collect();
    match users[..] {
        [only] => Ok(js::sh(only, "slug")),
        _ => err(format!("pass a profile. {}", text::profile_list(profiles))),
    }
}

/// depList: dependsOn as trimmed ids.
pub fn dep_list(args: &Value) -> R<Option<Vec<String>>> {
    let Some(v) = js::get(args, "dependsOn") else { return Ok(None) };
    let Some(a) = v.as_array() else { return err("dependsOn must be a list of ticket ids or keys") };
    Ok(Some(a.iter().filter_map(Value::as_str).filter(|d| !js::trim(d).is_empty()).map(|d| js::trim(d).to_string()).collect()))
}

/// needsList: device names, trimmed and lowercase.
pub fn needs_list(args: &Value) -> R<Option<Vec<String>>> {
    let Some(v) = js::get(args, "needs") else { return Ok(None) };
    match v.as_array() {
        Some(a) if a.iter().all(Value::is_string) => {
            Ok(Some(a.iter().filter_map(Value::as_str).map(|n| js::trim(n).to_lowercase()).filter(|n| !n.is_empty()).collect()))
        }
        _ => err("needs must be a list of device names, e.g. [\"chrome-whatsapp\"]"),
    }
}

/// Most tags on one ticket (TAGS_MAX in src/board/tags.ts) and the longest tag (TAG_MAX_LEN).
const TAGS_MAX: usize = 10;
const TAG_MAX_LEN: isize = 24;

/// normalizeTag in src/board/tags.ts: trimmed, leading #s dropped, lowercase, whitespace runs become one dash, at most
/// TAG_MAX_LEN characters, trailing dashes dropped.
fn normalize_tag(v: &str) -> String {
    let t = js::trim(js::trim(v).trim_start_matches('#')).to_lowercase();
    let mut out = String::new();
    let mut space = false;
    for c in t.chars() {
        if c.is_whitespace() || c == '\u{feff}' {
            if !space {
                out.push('-');
            }
            space = true;
        } else {
            out.push(c);
            space = false;
        }
    }
    js::slice(&out, 0, Some(TAG_MAX_LEN)).trim_end_matches('-').to_string()
}

/// tagsList: tag names, normalised and deduplicated.
pub fn tags_list(args: &Value, key: &str) -> R<Option<Vec<String>>> {
    let Some(v) = js::get(args, key) else { return Ok(None) };
    match v.as_array() {
        Some(a) if a.iter().all(Value::is_string) => {
            let mut out: Vec<String> = vec![];
            for t in a.iter().filter_map(Value::as_str).map(normalize_tag).filter(|t| !t.is_empty()) {
                if !out.contains(&t) {
                    out.push(t);
                }
            }
            out.truncate(TAGS_MAX);
            Ok(Some(out))
        }
        _ => err(format!("{key} must be a list of tag names, e.g. [\"post\"]")),
    }
}

/// A ticket that is a tool ticket (hiddenTool in web/src/features/family/family.ts).
pub fn hidden_tool(t: Option<&Value>) -> bool {
    t.is_some_and(|t| js::t(t, "tool"))
}

/// A tool ticket that talks to the user itself (withYouTool).
pub fn with_you_tool(t: Option<&Value>) -> bool {
    t.is_some_and(|t| js::t(t, "tool") && js::s(t, "kind") == Some("with_you"))
}

/// What a card tool answers (SHOWN). The chat draws every card after the turn's last reply (chatTimeline in web/src/features/chat).
pub const SHOWN: &str = "Shown to the user as a card. It shows under your reply. End your turn and wait for their reply.";

/// The tools that only show the user a form or a card. A teammate's chat shows them on the Chat page (`on_page`). While
/// that is off, and on a visit, nothing draws them: there they do nothing (no photo is copied either) and say so.
/// `BOX_TOOLS` aren't here: they have answers that need no box ("already saved"), and the Team page shows their boxes.
const CARD_TOOLS: [&str; 9] = [
    "ask_questions",
    "propose_ticket",
    "propose_branch",
    "propose_delete",
    "propose_teammate",
    "propose_squad",
    "propose_huddle",
    "propose_automation",
    "propose_snippet",
];
const BOX_TOOLS: [&str; 2] = ["ask_keys", "ask_connection"];
const NOT_ON_VISIT: &str = "Not shown: the user isn't in this visit or exchange. End your last message with the question and its choices: it is asked in the chat where the user writes, and their answer comes back here.";
const NOT_SHOWN: &str = "Not shown: this chat has no forms or cards. Ask in your reply, one question at a time, with the choices as suggested answers.";

/// What `ask_keys` and `ask_connection` answer on a visit. An error result, so no box counts as waiting.
pub const NO_BOX_ON_VISIT: &str = "No box shown: the user isn't in this visit or exchange. Never ask for a key itself. Say in your last message which key or service is missing on this board and for what: a ticket on this board can ask for it.";

/// Where Connections is, as the tools say it, and the same for someone on the Chat page, which has no ⋯ menu on a phone.
const CONNECTIONS_MENU: &str = "Connections (the ⋯ menu)";
const CONNECTIONS_HERE: &str = "Connections (Menu on a phone, the ⋯ at the bottom left on a computer)";

/// A tool's text with the way to Connections that is right where the user reads it.
pub fn way_to_connections(text: &str, on_chat_page: bool) -> String {
    if on_chat_page { text.replace(CONNECTIONS_MENU, CONNECTIONS_HERE) } else { text.to_string() }
}

/// What a card tool answers where nothing draws its card. None: another tool or another caller.
async fn not_shown(name: &str, cx: &Ctx) -> Option<&'static str> {
    if !CARD_TOOLS.contains(&name) {
        return None;
    }
    if cx.on_visit() {
        return Some(NOT_ON_VISIT);
    }
    (cx.home_chat().is_some() && !cx.on_chat_page().await).then_some(NOT_SHOWN)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(env: &[(&str, &str)]) -> Ctx {
        let env = Env(env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect());
        Ctx { client: Client::new(1, &env), cwd: PathBuf::new(), env, client_name: Default::default(), remote: None, resolved: Default::default() }
    }

    #[test]
    fn key_and_connect_boxes_show_in_ticket_chats_and_normal_quick_chats_only() {
        let place = |env: &[(&str, &str)]| keys::box_place(&ctx(env), "nobox").map_err(|e| e.text().to_string());
        // A normal quick chat: its own board, no ticket.
        let q = ctx(&[(client::QUICK_CHAT_ENV, "kanban/abc123")]);
        assert_eq!(q.quick_chat(), Some(("kanban", "abc123")));
        assert_eq!(place(&[(client::QUICK_CHAT_ENV, "kanban/abc123")]), Ok(("kanban".into(), None)));
        // A ticket's run: its board and ticket.
        assert_eq!(place(&[(RUN_ENV, "kanban/t_1")]), Ok(("kanban".into(), Some("t_1".into()))));
        // Outside the board, a huddle helper, or a malformed chat id: no box.
        assert_eq!(place(&[]), Err("nobox".into()));
        assert_eq!(place(&[(RUN_ENV, "kanban/t_1"), (client::HUDDLE_AGENT_ENV, "h/a")]), Err("nobox".into()));
        assert_eq!(place(&[(client::QUICK_CHAT_ENV, "kanban")]), Err("nobox".into()));
        assert_eq!(place(&[(client::QUICK_CHAT_ENV, "/abc")]), Err("nobox".into()));
    }

    #[test]
    fn a_teammates_own_chat_is_told_from_other_chats() {
        assert_eq!(ctx(&[(client::QUICK_CHAT_ENV, "kanban/homeb1")]).home_chat(), Some("b1"));
        assert_eq!(ctx(&[(client::QUICK_CHAT_ENV, "kanban/abc123")]).home_chat(), None);
        assert_eq!(ctx(&[(RUN_ENV, "kanban/t_1"), (client::QUICK_CHAT_ENV, "kanban/homeb1")]).home_chat(), None);
    }

    #[test]
    fn client_name_from_initialize_or_meta() {
        assert_eq!(client_name_of(&serde_json::json!({ "clientInfo": { "name": "claude-code" } })).as_deref(), Some("claude-code"));
        let meta = serde_json::json!({ "_meta": { "io.modelcontextprotocol/clientInfo": { "name": "Claude AI" } } });
        assert_eq!(client_name_of(&meta).as_deref(), Some("claudeai"));
        assert_eq!(client_name_of(&serde_json::json!({ "clientInfo": { "name": "\r\n" } })), None);
        assert_eq!(client_name_of(&Value::Null), None);
    }

    #[test]
    fn outside_source_only_without_a_board_identity() {
        let c = ctx(&[]);
        assert_eq!(c.outside_source().as_deref(), Some("outside"));
        c.client_name.set("claude-code".into()).unwrap();
        assert_eq!(c.outside_source().as_deref(), Some("outside:claude-code"));
        for k in [RUN_ENV, client::QUICK_CHAT_ENV, client::HUDDLE_AGENT_ENV, OUTPUT_DIR_ENV] {
            assert_eq!(ctx(&[(k, "kanban/t_1")]).outside_source(), None, "{k}");
        }
    }

    #[test]
    fn pull_requests_are_offered_only_where_they_can_work() {
        let props = |list: &str| {
            let v: Value = serde_json::from_str(&format!("[{list}]")).unwrap();
            let t = v.as_array().unwrap().iter().find(|t| t["name"] == "follow_up").unwrap().clone();
            t["inputSchema"]["properties"]["waitsFor"]["properties"].as_object().unwrap().keys().cloned().collect::<Vec<_>>()
        };
        assert_eq!(props(own_tools_list(true)), ["restart", "ticket", "board", "pullRequest", "events"]);
        assert_eq!(props(own_tools_list(false)), ["restart", "ticket", "board"]);
        assert_eq!(own_tools_list(true).matches("\"name\":\"").count(), own_tools_list(false).matches("\"name\":\"").count());
        assert!(!own_tools_list(false).contains("With pullRequest"));
        let d = std::env::temp_dir().join(format!("ck-prs-{}", std::process::id()));
        std::fs::create_dir_all(d.join("a/b")).unwrap();
        assert!(!offers_prs(&d.join("a/b"), "/nonexistent"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn tools_json_is_complete() {
        let list: Vec<Value> = serde_json::from_str(TOOLS_JSON).unwrap();
        assert_eq!(list.len(), 101);
        assert!(["update_board", "restart_board", "run_control"].iter().all(|n| known_tool(n)));
        let own: Vec<Value> = serde_json::from_str(&format!("[{}]", own_tools_list(true))).unwrap();
        assert_eq!(own, list, "a run sees every tool");
    }

    #[test]
    fn remote_agents_get_only_the_allowlist() {
        let list: Vec<Value> = serde_json::from_str(&format!("[{}]", remote_tools_list())).unwrap();
        let names: Vec<&str> = list.iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names.len(), REMOTE_ALLOWED.len());
        for n in REMOTE_ALLOWED {
            assert!(known_tool(n), "{n} is a tool");
        }
        for n in names {
            assert!(!n.starts_with("huddle_") && !n.contains("huddle") && !n.contains("job_") && n != "delete_ticket" && n != "update_job", "{n}");
        }
    }

    #[test]
    fn tags_normalise() {
        assert_eq!(normalize_tag(" ##Post  Ideas! "), "post-ideas!");
        assert_eq!(normalize_tag("a ".repeat(20).as_str()), "a-a-a-a-a-a-a-a-a-a-a-a");
        assert_eq!(normalize_tag("xhs"), "xhs");
    }

    #[test]
    fn folder_contains() {
        assert!(contains("/a/b", "/a/b/c"));
        assert!(!contains("/a/b", "/a/bc"));
        assert_eq!(resolve(Path::new("/a/./b/../c")), PathBuf::from("/a/c"));
    }
}
