//! Running `claude -p` (`src/runs/runner.ts`): the command line (`build_args`), answers to Claude Code's control
//! requests (`control_response`), and `start_run`, which spawns Claude in its own process group and hands back a
//! `RunHandle`.
//!
//! One task per run owns everything about it (the child, its timers, the events read so far); the handle talks to it
//! through a small queue, so the handle's methods never wait on the run. Claude's stdin gets its own writer task, so a
//! Claude that stops reading can't block the reading of its output. Callbacks (`on_event`, `on_waiting`, `on_stall`)
//! run on the run's task, in order: they must not block (hand slow work to `spawn_blocking`).

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

use super::install as claude;
use crate::provider::run::{Cmd, Ctl, ControlReply};
use crate::runs::{connectors, js};
use ckanban_core::claude_accounts;
pub use ckanban_core::claude_accounts::Why;
pub use crate::provider::run::{BackgroundTask, OnEvent, OnStall, OnTasks, OnWaiting, RunHandle, RunOutput};

/// How long `stop_task` waits for Claude Code's answer.
pub const CONTROL_TIMEOUT_MS: u64 = 10_000;
/// Between turns, how long to wait for the turn Claude should start (its last task finished, or a message it hasn't said
/// back) before ending input anyway. Claude still answers what it was sent before its input ended.
pub const BACKGROUND_GRACE_MS: u64 = 10_000;
/// After Claude's turn ended with a result line, how long background tasks still running may go on before the board
/// stops them so the run can end (a watch that never ends, such as a `pgrep -f` loop matching its own shell).
pub const RESULT_TASK_GRACE_MS: u64 = 60_000;
pub use crate::provider::run::{DEFAULT_STALL_MINUTES, MONITOR_IDLE_MS, RUN_IDENTITY_ENV, exit_code, inherited_env};
/// After TERM, how long a stopped run gets before KILL.
const KILL_AFTER: Duration = Duration::from_secs(5);
const TASK_DONE: [&str; 4] = ["completed", "failed", "killed", "stopped"];
const STDERR_TAIL: usize = 2048;

/// The file edit tools, off in a run that only reads.
pub const NO_EDIT_TOOLS: &str = "Edit,Write,NotebookEdit";

/// Everything `buildArgs` takes; `Default` is a fresh session with nothing extra.
#[derive(Debug, Clone, Default)]
pub struct BuildArgs {
    pub session_id: String,
    pub resume: bool,
    pub model: Option<String>,
    /// Tools this run can't use (`NO_EDIT_TOOLS`); the unused tools are always added.
    pub disallowed: Vec<String>,
    /// Inline MCP config so every run has the board's tools.
    pub mcp: Option<String>,
    /// Board instructions for a run whose message is a slash command.
    pub system_prompt: Option<String>,
    /// Reasoning effort (--effort).
    pub effort: Option<String>,
    /// Ultracode on for this session.
    pub ultracode: bool,
    /// Narrower runs (ask_ticket's chat reader): more --settings, an allow-list of built-in tools, only the board's MCP servers.
    pub settings: Option<Map<String, Value>>,
    pub tools: Option<Vec<String>>,
    pub strict_mcp: bool,
    pub no_chrome: bool,
}

fn set(s: &Option<String>) -> Option<&str> {
    s.as_deref().filter(|x| !x.is_empty())
}

/// `buildArgs`.
pub fn build_args(o: &BuildArgs) -> Vec<String> {
    // Prompts go in on stdin so more messages can follow while Claude works; --replay-user-messages echoes each one
    // back when Claude picks it up; --include-partial-messages gives token-level events for live replies.
    let mut a: Vec<String> = [
        "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages",
        "--include-partial-messages", "--permission-mode", "bypassPermissions", "--disallowedTools",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    a.push(connectors::run_disallowed(&o.disallowed, o.ultracode).join(","));
    a.push(if o.resume { "--resume" } else { "--session-id" }.into());
    a.push(o.session_id.clone());
    if let Some(m) = set(&o.model) {
        a.extend(["--model".into(), m.into()]);
    }
    if let Some(e) = set(&o.effort) {
        a.extend(["--effort".into(), e.into()]);
    }
    {
        let mut s = o.settings.clone().unwrap_or_default();
        let skills = connectors::skill_overrides(s.get("skillOverrides"));
        s.insert("skillOverrides".into(), skills);
        if o.ultracode {
            s.insert("ultracode".into(), Value::Bool(true));
        }
        a.extend(["--settings".into(), js::stringify(&Value::Object(s))]);
    }
    if let Some(t) = &o.tools {
        a.extend(["--tools".into(), t.join(",")]);
    }
    if o.strict_mcp {
        a.push("--strict-mcp-config".into());
    }
    if let Some(m) = set(&o.mcp) {
        a.extend(["--mcp-config".into(), m.into()]);
    }
    if let Some(p) = set(&o.system_prompt) {
        a.extend(["--append-system-prompt".into(), p.into()]);
    }
    // Claude in Chrome: its permission asks reach the board as control requests (see control_response).
    a.extend([if o.no_chrome { "--no-chrome" } else { "--chrome" }.into(), "--permission-prompt-tool".into(), "stdio".into()]);
    a
}

const CHROME_TOOL: &str = "mcp__claude-in-chrome__";
/// Claude Code's own artifact tools: the built-in ones and its MCP server's (publishing can ask first).
const ARTIFACT_TOOLS: [&str; 3] = ["Artifact", "ArtifactComments", "ArtifactData"];
const ARTIFACT_MCP: &str = "mcp__claude-artifacts__";

/// A permission ask for an artifact tool a run may use unattended: publishing, reading and updating. Deleting a page
/// or asset (which asks even when permissions are bypassed) stays denied, as nobody is there to confirm it.
fn artifact_tool(tool: &str) -> bool {
    ARTIFACT_TOOLS.contains(&tool) || tool.strip_prefix(ARTIFACT_MCP).is_some_and(|t| !t.starts_with("delete_"))
}

/// The board's own tools: every run may use them (the daemon checks who calls).
const BOARD_TOOLS: &str = "mcp__ckanban__";

/// `controlResponse`: the board's answer to a control request from Claude. Permission asks for Claude in Chrome,
/// Claude Code's artifact tools and the board's own tools are allowed; every other ask is denied; anything else gets an error so Claude never waits on the board.
pub fn control_response(ev: &Value) -> Value {
    let req = ev.get("request");
    let id = ev.get("request_id");
    let mut response = Map::new();
    let subtype = req.and_then(|r| r.get("subtype"));
    if subtype.and_then(Value::as_str) != Some("can_use_tool") {
        response.insert("subtype".into(), "error".into());
        if let Some(id) = id {
            response.insert("request_id".into(), id.clone());
        }
        let what = subtype.map(js::to_string).unwrap_or_else(|| "undefined".into());
        response.insert("error".into(), Value::String(format!("unsupported control request: {what}")));
        return json!({ "type": "control_response", "response": Value::Object(response) });
    }
    let req = req.expect("checked above");
    let tool = req.get("tool_name").and_then(Value::as_str).unwrap_or("");
    let allow = tool.starts_with(CHROME_TOOL)
        || artifact_tool(tool)
        || tool.starts_with(BOARD_TOOLS);
    response.insert("subtype".into(), "success".into());
    if let Some(id) = id {
        response.insert("request_id".into(), id.clone());
    }
    let input = match req.get("input") {
        None | Some(Value::Null) => Value::Object(Map::new()),
        Some(v) => v.clone(),
    };
    response.insert(
        "response".into(),
        if allow {
            json!({ "behavior": "allow", "updatedInput": input })
        } else {
            json!({ "behavior": "deny", "message": "Permission prompts can't be answered in a board run." })
        },
    );
    json!({ "type": "control_response", "response": Value::Object(response) })
}

/// One user message on Claude's stdin (stream-json).
pub fn user_message(text: &str) -> String {
    js::stringify(&json!({ "type": "user", "message": { "role": "user", "content": [{ "type": "text", "text": text }] } })) + "\n"
}

/// Messages that waited for a turn get it together, and Claude says them back as one message with a text part for each
/// (seen in Claude Code 2.1.358). Split into one event per message, as the board sent them: everything that asks "was
/// this message read?" counts the events or looks for the exact text. The first keeps the uuid.
fn each_message(mut ev: Value) -> Vec<Value> {
    let merged = ev.get("type").and_then(Value::as_str) == Some("user")
        && js::truthy(ev.get("isReplay"))
        && ev.pointer("/message/content").and_then(Value::as_array).is_some_and(|c| c.len() > 1 && c.iter().all(|b| b.get("type").and_then(Value::as_str) == Some("text")));
    if !merged {
        return vec![ev];
    }
    let parts = ev["message"]["content"].take();
    let mut out = Vec::new();
    for part in parts.as_array().into_iter().flatten() {
        let mut one = ev.clone();
        one["message"]["content"] = json!([part]);
        if !out.is_empty()
            && let Some(o) = one.as_object_mut()
        {
            o.remove("uuid");
        }
        out.push(one);
    }
    out
}

/// Switches Claude Code's own claude.ai artifact tools on in a `claude -p` run (`mcp__claude-artifacts__*`): headless
/// runs count as SDK and get none without it. Undocumented (checked in Claude Code 2.1.337), so a later Claude Code
/// may drop it; the prompts then fall back to the board's helper.
pub const ARTIFACT_ENV: &str = "CLAUDE_CODE_ARTIFACT";
/// Claude Code opens a page it published in the browser unless this is "0".
const ARTIFACT_AUTO_OPEN_ENV: &str = "CLAUDE_CODE_ARTIFACT_AUTO_OPEN";

/// A run's artifact switch: on when the board's artifacts setting is (or the run works on an artifact), else
/// explicitly off so a value the daemon inherited doesn't turn it on. Published pages never open a browser tab.
pub fn artifact_env(env: &mut BTreeMap<String, String>, on: bool) {
    env.insert(ARTIFACT_ENV.into(), if on { "1" } else { "0" }.into());
    env.insert(ARTIFACT_AUTO_OPEN_ENV.into(), "0".into());
}

pub use crate::provider::artifacts_on;



/// What `start_run` takes (`startRun`'s options).
pub struct RunOptions {
    pub bin: String,
    pub cwd: PathBuf,
    pub args: Vec<String>,
    /// Added to the inherited environment (identity vars, the board's port...).
    pub env: BTreeMap<String, String>,
    /// First user message, written to stdin (needs --input-format stream-json in args). None: stdin closed.
    pub input: Option<String>,
    /// The first message is a local slash command (see `RunHandle::send`).
    pub input_local: bool,
    pub on_event: OnEvent,
    /// Claude ended its turn but background tasks it waits on are still running; None once it works or is done again.
    pub on_waiting: Option<OnWaiting>,
    /// The background tasks still running changed (empty once none are left or the run ends), whether Claude waits
    /// or works on a new message meanwhile.
    pub on_tasks: Option<OnTasks>,
    pub grace_ms: Option<u64>,
    /// How long tasks left after a result line may run before they are stopped (default `RESULT_TASK_GRACE_MS`).
    pub result_grace_ms: Option<u64>,
    /// Keep input open this long after Claude goes idle, so more messages reach the live session (huddle monitor
    /// mode); then end it. 0: end input as soon as Claude is idle with nothing unread.
    pub idle_ms: u64,
    /// Watchdog: no output for this long marks the run stalled (`on_stall(true)`); output resumes it. 0: off.
    pub stall_ms: u64,
    pub on_stall: Option<OnStall>,
    /// Set for a run that may move to another Claude account (`accounts.rs`).
    pub hop: Option<Hop>,
    /// Paid extra credit may not be used now ("Use extra credit" is off): the run stops once it says it uses it.
    pub no_credit: Option<Box<dyn Fn() -> bool + Send>>,
}

/// How a run that may go on with another account is run (`accounts.rs`): its last words about a limit or a lost sign-in
/// are kept back (`Cut`) while there is another account to go on with.
pub struct Hop {
    /// Another account could take over from here.
    pub can: Box<dyn Fn(Why) -> bool + Send>,
    /// The first message is the board's own "carry on": its echo isn't an event of the run.
    pub own_first: bool,
    /// What the run cost on the accounts before this one, added to every total it reports.
    pub spent: f64,
}

/// A process that ended because its account can't go on, before anyone was told.
pub struct Cut {
    pub why: Why,
    /// When Claude Code says the limit is over (epoch ms), if it does.
    pub reset: Option<f64>,
    pub message: String,
    /// The events kept back: told after all when no other account takes over.
    pub held: Vec<Value>,
    /// Messages written to Claude that it never picked up.
    pub unread: Vec<String>,
    /// Stopped by the board because it went on with extra credit; Claude Code itself said nothing of a limit.
    pub credit: Option<Credit>,
}

/// One process of a run: how it ended, its options back for the next one, and why it was cut off.
pub struct Leg {
    pub out: RunOutput,
    pub opts: RunOptions,
    pub cut: Option<Cut>,
    /// What this process said it cost, all of its turns.
    pub cost: f64,
    /// It went on with extra credit, as its last word on the limit said.
    pub credit: Option<Credit>,
}

impl RunOptions {
    pub fn new(bin: impl Into<String>, cwd: impl Into<PathBuf>, args: Vec<String>, on_event: OnEvent) -> Self {
        RunOptions {
            bin: bin.into(),
            cwd: cwd.into(),
            args,
            env: BTreeMap::new(),
            input: None,
            input_local: false,
            on_event,
            on_waiting: None,
            on_tasks: None,
            grace_ms: None,
            result_grace_ms: None,
            idle_ms: 0,
            stall_ms: 0,
            on_stall: None,
            hop: None,
            no_credit: None,
        }
    }
}

/// `startRun`: spawns Claude and returns its handle at once (on a tokio runtime).
pub fn start_run(opts: RunOptions) -> RunHandle {
    // With a first message, input counts as open at once (Bun's stdin is writable as soon as `startRun` returns): a
    // message sent before the process is up is queued behind the first one.
    let open = opts.input.is_some();
    crate::provider::run::spawn_run(open, move |ctl| run(opts, ctl))
}

/// Sends TERM or KILL to the run's process group (else to Claude alone). Only while Claude hasn't been reaped: after
/// that its pid may belong to another process.
fn kill_group(pid: u32, sig: i32) {
    let pid = pid as i32;
    if pid <= 0 {
        return;
    }
    unsafe {
        if libc::kill(-pid, sig) != 0 {
            libc::kill(pid, sig);
        }
    }
}

struct Run {
    ctl: Arc<Ctl>,
    opts: RunOptions,
    events: Vec<Value>,
    writer: Option<mpsc::UnboundedSender<String>>,
    /// Messages written but not yet picked up by Claude (no replay seen).
    unread: i64,
    /// Background tasks still running, in the order they were listed.
    tasks: Vec<BackgroundTask>,
    /// Between Claude's result and its next turn.
    idle: bool,
    waiting: bool,
    /// The task ids `on_tasks` last reported.
    told_tasks: Vec<String>,
    grace: Option<Instant>,
    /// The turn ended with a result line while tasks were still running: when to stop them.
    sweep: Option<Instant>,
    /// The text of Claude's last message in the main conversation (not a sub-agent's).
    last_text: String,
    keep_ms: u64,
    idle_timer: Option<Instant>,
    stalled: bool,
    stall_at: Option<Instant>,
    pending: HashMap<String, (ControlReply, Instant)>,
    requests: u64,
    kill_at: Option<Instant>,
    exited: bool,
    /// The account can't go on (`Hop`): kept back until the process has ended, or Claude works after all.
    cut: Option<Cut>,
    /// The run's last word on the plan's limit said it goes on with extra credit.
    on_credit: Option<Credit>,
    /// Input was closed to go on with another account: messages sent meanwhile wait for the next process.
    hopping: bool,
    /// The texts behind `unread` (only kept for a run that may move).
    sent: std::collections::VecDeque<String>,
    cost: f64,
}

/// Why Claude Code itself ended a turn of the main conversation, when another account could go on: its own message or
/// error result about a limit or a missing sign-in, never Claude's words.
pub(super) fn cut_by(ev: &Value) -> Option<(Why, String)> {
    if !crate::runs::retry::is_api_error(ev) || ev.get("parent_tool_use_id").is_some_and(|p| !p.is_null()) {
        return None;
    }
    let text = crate::runs::retry::own_words(ev);
    if crate::runs::retry::is_limit_text(&text) {
        Some((Why::Limit, text))
    } else if super::hints::login_words(&text) {
        Some((Why::SignedOut, text))
    } else {
        None
    }
}

/// The reset in the limit message's own data (epoch seconds there), in ms.
pub(super) fn reset_of(ev: &Value) -> Option<f64> {
    ["/api_error_params/rate_limit_info/resetsAt", "/rate_limit_info/resetsAt"].iter().find_map(|p| ev.pointer(p)).and_then(Value::as_f64).filter(|s| s.is_finite() && *s > 0.0).map(|s| s * 1000.0)
}

/// A run that goes on past the plan's limit with paid extra credit, as Claude Code's `rate_limit_event` says it.
#[derive(Debug, Clone, PartialEq)]
pub struct Credit {
    /// When the limit is over (epoch ms), if the event says.
    pub reset: Option<f64>,
    /// The limit covers only this model ("opus", or "" when the event doesn't name it); None: the whole account.
    pub model: Option<String>,
    /// The limit as Claude Code calls it: "session", "weekly", "Opus".
    pub name: String,
}

/// What a `rate_limit_event` says of extra credit: Some(None): not in use. None: another event.
pub fn credit_of(ev: &Value) -> Option<Option<Credit>> {
    if ev.get("type").and_then(Value::as_str) != Some("rate_limit_event") {
        return None;
    }
    let info = ev.get("rate_limit_info")?;
    if info.get("isUsingOverage").and_then(Value::as_bool) != Some(true) {
        return Some(None);
    }
    let kind = info.get("rateLimitType").and_then(Value::as_str).unwrap_or("");
    let secs = |v: Option<&Value>| v.and_then(Value::as_f64).filter(|s| s.is_finite() && *s > 0.0).map(|s| s * 1000.0);
    let windows = info.get("unifiedWindows").and_then(Value::as_object);
    // The full windows that stop this run: those of every model, and the one the event names.
    let full: Vec<(&str, Option<f64>)> = windows
        .into_iter()
        .flatten()
        .filter(|(k, w)| (claude_accounts::whole_account(k) || k.as_str() == kind) && w.get("status").and_then(Value::as_str) == Some("rejected"))
        .map(|(k, w)| (k.as_str(), secs(w.get("resetsAt"))))
        .collect();
    // "overage" is the credit's own limit: its reset is the credit's (the month's end), never the plan's.
    let named = secs(info.get("resetsAt")).filter(|_| kind != "overage");
    let reset = full.iter().filter_map(|(_, r)| *r).chain(named).reduce(f64::max);
    let whole = |k: &str| claude_accounts::whole_account(k);
    // The credit's own limit, or none, named and no full window told: the plan is used up, nobody says which part of it.
    let account = whole(kind) || full.iter().any(|(k, _)| whole(k)) || matches!(kind, "" | "overage");
    let week = kind == "seven_day" || full.iter().any(|(k, _)| *k == "seven_day");
    let family = claude_accounts::model_in(kind);
    let name = match family {
        _ if week => "weekly".to_string(),
        _ if whole(kind) || full.iter().any(|(k, _)| whole(k)) => "session".to_string(),
        Some(f) => format!("{}{}", f[..1].to_uppercase(), &f[1..]),
        None => "usage".to_string(),
    };
    Some(Some(Credit { reset, model: (!account).then(|| family.unwrap_or("").to_string()), name }))
}

impl Run {
    fn quiet(&self) -> bool {
        self.idle && self.unread == 0 && self.tasks.is_empty()
    }

    fn arm_stall(&mut self) {
        if self.opts.stall_ms > 0 {
            self.stall_at = Some(Instant::now() + Duration::from_millis(self.opts.stall_ms));
        }
    }

    fn output_seen(&mut self) {
        self.arm_stall();
        if self.stalled {
            self.stalled = false;
            if let Some(f) = self.opts.on_stall.as_mut() {
                f(false);
            }
        }
    }

    /// Claude is done and nothing is waiting: end input (so it exits), or wait idle_ms for more messages first.
    fn finish(&mut self) {
        if self.cut.is_some() {
            return self.close_to_hop();
        }
        if self.keep_ms == 0 {
            return self.close_input(false);
        }
        self.idle_timer = Some(Instant::now() + Duration::from_millis(self.keep_ms));
    }

    fn report(&mut self) {
        let live: &[BackgroundTask] = if self.writer.is_some() { &self.tasks } else { &[] };
        if live.len() != self.told_tasks.len() || live.iter().zip(&self.told_tasks).any(|(t, id)| &t.id != id) {
            self.told_tasks = live.iter().map(|t| t.id.clone()).collect();
            let list = live.to_vec();
            if let Some(f) = self.opts.on_tasks.as_mut() {
                f(&list);
            }
        }
        let now = self.idle && !self.tasks.is_empty() && self.writer.is_some();
        if !now && !self.waiting {
            return;
        }
        self.waiting = now;
        let tasks = self.tasks.clone();
        if let Some(f) = self.opts.on_waiting.as_mut() {
            f(if now { Some(&tasks) } else { None });
        }
    }

    fn write_line(&mut self, line: String) -> bool {
        match &self.writer {
            Some(w) => w.send(line).is_ok(),
            None => false,
        }
    }

    fn write(&mut self, text: &str, local: bool) -> bool {
        if !self.write_line(user_message(text)) {
            return false;
        }
        if !local {
            if self.opts.hop.is_some() {
                self.sent.push_back(text.to_string());
            }
            self.unread += 1;
            self.idle_timer = None;
            self.sweep = None;
            // Its turn hasn't had time to start.
            self.grace = None;
            self.await_turn();
        }
        true
    }

    /// Between turns with a message Claude hasn't said back: it starts a turn for it at once, or it won't at all.
    fn await_turn(&mut self) {
        if self.idle && self.unread > 0 && self.tasks.is_empty() && self.grace.is_none() && self.writer.is_some() {
            self.grace = Some(Instant::now() + Duration::from_millis(self.opts.grace_ms.unwrap_or(BACKGROUND_GRACE_MS)));
        }
    }

    /// Ends Claude's input. Unless forced (stop, exit), a message the handle queued just now keeps it open: it is
    /// written instead, as in Bun where a message sent before the close was already counted.
    fn close_input(&mut self, force: bool) {
        let cmds: Vec<Cmd> = {
            let mut g = self.ctl.shared.lock();
            let has_message = g.queue.iter().any(|c| matches!(c, Cmd::Write { local: false, .. }));
            if !force && has_message {
                let q: Vec<Cmd> = g.queue.drain(..).collect();
                drop(g);
                for c in q {
                    self.apply(c);
                }
                return;
            }
            g.open = false;
            g.queue.drain(..).collect()
        };
        for c in cmds {
            self.apply(c);
        }
        self.grace = None;
        self.sweep = None;
        self.idle_timer = None;
        self.writer = None;
    }

    /// Ends input so the process exits, with the run still taking messages: another account goes on.
    fn close_to_hop(&mut self) {
        self.hopping = true;
        self.grace = None;
        self.sweep = None;
        self.idle_timer = None;
        self.writer = None;
    }

    /// Tells an event: kept with the run's, then handed to `on_event`.
    fn tell(&mut self, ev: &Value) {
        // Partial-message deltas are only for the live view; don't keep thousands of them in memory.
        if ev.get("type").and_then(Value::as_str) != Some("stream_event") {
            self.events.push(ev.clone());
        }
        (self.opts.on_event)(ev);
    }

    /// The run goes on with extra credit and that is off: its process ends now, as for a reached limit. A run that is
    /// done already only ends.
    fn stop_credit(&mut self) {
        let Some(credit) = self.on_credit.clone().filter(|_| self.opts.no_credit.as_ref().is_some_and(|off| off())) else { return };
        if self.exited || self.kill_at.is_some() || self.cut.as_ref().is_some_and(|c| c.credit.is_some()) {
            return;
        }
        if self.quiet() {
            return self.close_input(true);
        }
        // What a limit kept back before is replaced by this one.
        self.cut = Some(Cut { why: Why::Limit, reset: credit.reset, message: String::new(), held: Vec::new(), unread: Vec::new(), credit: Some(credit) });
        self.close_to_hop();
        kill_group(self.ctl.pid.load(Ordering::SeqCst), libc::SIGTERM);
        self.kill_at = Some(Instant::now() + KILL_AFTER);
    }

    /// Keeps the event back when it says the account can't go on and another one could; true when it did.
    fn keep_back(&mut self, ev: &Value, ty: &str) -> bool {
        // Stopped for extra credit: how this process says it ended is not how the run ends.
        if self.cut.as_ref().is_some_and(|c| c.credit.is_some()) {
            return ty == "result" || crate::runs::retry::is_api_error(ev);
        }
        let Some(hop) = &self.opts.hop else { return false };
        if let Some((why, message)) = cut_by(ev)
            && (self.cut.is_some() || (hop.can)(why))
        {
            let cut = self.cut.get_or_insert_with(|| Cut { why, reset: None, message: message.clone(), held: Vec::new(), unread: Vec::new(), credit: None });
            (cut.why, cut.message) = (why, message);
            cut.reset = reset_of(ev).or(cut.reset);
            cut.held.push(ev.clone());
            return true;
        }
        // Claude works after all: what was kept back is told first.
        if (ty == "assistant" || ty == "result")
            && let Some(cut) = self.cut.take()
        {
            cut.held.iter().for_each(|e| self.tell(e));
        }
        false
    }

    /// Takes what the handle queued.
    fn drain(&mut self) {
        if self.hopping {
            // Messages wait for the next process; everything else is for this one.
            let others: Vec<Cmd> = {
                let mut g = self.ctl.shared.lock();
                let (wait, others) = g.queue.drain(..).partition(|c| matches!(c, Cmd::Write { .. }));
                g.queue = wait;
                others.into_iter().collect()
            };
            return others.into_iter().for_each(|c| self.apply(c));
        }
        let cmds: Vec<Cmd> = self.ctl.take();
        for c in cmds {
            self.apply(c);
        }
    }

    fn apply(&mut self, c: Cmd) {
        match c {
            Cmd::Write { text, local } => {
                self.write(&text, local);
            }
            Cmd::StopTask { task_id, reply } => {
                let request = json!({ "subtype": "stop_task", "task_id": task_id });
                self.requests += 1;
                let id = format!("ckanban-{}", self.requests);
                let line = js::stringify(&json!({ "type": "control_request", "request_id": id, "request": request })) + "\n";
                if !self.write_line(line) {
                    let _ = reply.send(Err("the run is finishing".into()));
                    return;
                }
                self.pending.insert(id, (reply, Instant::now() + Duration::from_millis(CONTROL_TIMEOUT_MS)));
            }
            Cmd::EndWhenIdle => {
                self.keep_ms = 0;
                if self.idle_timer.is_some() && self.quiet() {
                    self.close_input(false);
                }
            }
            Cmd::KeepWaiting => {
                if self.stalled {
                    self.stalled = false;
                    self.arm_stall();
                }
            }
            // Messages steer the turn already.
            Cmd::Interrupt => {}
            Cmd::Stop => {
                self.close_input(true);
                if !self.exited {
                    kill_group(self.ctl.pid.load(Ordering::SeqCst), libc::SIGTERM);
                    self.kill_at = Some(Instant::now() + KILL_AFTER);
                }
            }
        }
    }

    fn track_tasks(&mut self, ev: &Value) {
        if ev.get("type").and_then(Value::as_str) != Some("system") {
            return;
        }
        let done = |v: Option<&Value>| v.and_then(Value::as_str).is_some_and(|s| TASK_DONE.contains(&s));
        match ev.get("subtype").and_then(Value::as_str) {
            Some("background_tasks_changed") => {
                let Some(list) = ev.get("tasks").and_then(Value::as_array) else { return };
                // The full current list: keep first-seen times for tasks already known.
                let known = std::mem::take(&mut self.tasks);
                for t in list {
                    let id = match t.get("task_id") {
                        None | Some(Value::Null) => String::new(),
                        Some(v) => js::to_string(v),
                    };
                    if id.is_empty() {
                        continue;
                    }
                    let task = known.iter().find(|k| k.id == id).cloned().unwrap_or_else(|| BackgroundTask {
                        id: id.clone(),
                        description: if js::truthy(t.get("description")) { js::to_string(&t["description"]) } else { "Background task".into() },
                        started_at: ckanban_core::time::iso(ckanban_core::time::now_ms()),
                    });
                    match self.tasks.iter_mut().find(|k| k.id == id) {
                        Some(k) => *k = task,
                        None => self.tasks.push(task),
                    }
                }
            }
            Some("task_notification") if done(ev.get("status")) => {
                let id = ev.get("task_id").map(js::to_string).unwrap_or_else(|| "undefined".into());
                self.tasks.retain(|t| t.id != id);
            }
            Some("task_updated") if done(ev.pointer("/patch/status")) => {
                let id = ev.get("task_id").map(js::to_string).unwrap_or_else(|| "undefined".into());
                self.tasks.retain(|t| t.id != id);
            }
            _ => {}
        }
    }

    fn handle_line(&mut self, line: &str) {
        if js::trim(line).is_empty() {
            return;
        }
        // Messages the handle sent before this line count before anything is decided on it.
        self.drain();
        self.output_seen();
        let Some(ev) = js::parse(line) else { return };
        for ev in each_message(ev) {
            self.handle_event(ev);
        }
    }

    fn handle_event(&mut self, mut ev: Value) {
        let ty = ev.get("type").and_then(Value::as_str).unwrap_or("").to_string();
        // Permission asks and other requests to the host: answer them, they aren't part of the conversation.
        if ty == "control_request" {
            let answer = js::stringify(&control_response(&ev)) + "\n";
            self.write_line(answer);
            return;
        }
        // Claude Code's answer to a request the board sent.
        if ty == "control_response" {
            let r = ev.get("response");
            if let Some(id) = r.and_then(|r| r.get("request_id")).and_then(Value::as_str)
                && let Some((reply, _)) = self.pending.remove(id)
            {
                let r = r.expect("checked");
                let _ = reply.send(if r.get("subtype").and_then(Value::as_str) == Some("success") {
                    Ok(())
                } else {
                    Err(r.get("error").and_then(Value::as_str).unwrap_or("Claude Code refused").to_string())
                });
                return;
            }
        }
        if ty == "result"
            && let Some(total) = ev.get("total_cost_usd").and_then(Value::as_f64).filter(|c| c.is_finite() && *c > 0.0)
        {
            self.cost = total;
            if let Some(before) = self.opts.hop.as_ref().map(|h| h.spent).filter(|s| *s > 0.0) {
                ev["total_cost_usd"] = ckanban_core::jsnum::num(total + before);
            }
        }
        if let Some(now) = credit_of(&ev) {
            self.on_credit = now;
        }
        // Also when the switch was turned off after the event: seen at the run's next line. A finished turn counts first.
        if ty != "result" {
            self.stop_credit();
        }
        let mut quiet = self.keep_back(&ev, &ty);
        if !quiet && ty != "stream_event" {
            self.events.push(ev.clone());
        }
        if ty == "user" && js::truthy(ev.get("isReplay")) {
            self.unread = (self.unread - 1).max(0);
            self.sent.pop_front();
            if let Some(h) = self.opts.hop.as_mut()
                && std::mem::take(&mut h.own_first)
            {
                self.events.pop();
                quiet = true;
            }
        }
        self.track_tasks(&ev);
        if ty == "assistant" && ev.get("parent_tool_use_id").is_none_or(Value::is_null) {
            let blocks = ev.pointer("/message/content").and_then(Value::as_array);
            if let Some(t) = blocks.and_then(|b| b.iter().rev().find_map(|b| b.get("text").and_then(Value::as_str).filter(|t| !js::trim(t).is_empty()))) {
                self.last_text = t.to_string();
            }
        }
        if ty == "result" {
            self.idle = true;
        } else if ty == "assistant" || ty == "stream_event" || (ty == "system" && ev.get("subtype").and_then(Value::as_str) == Some("init")) {
            self.idle = false;
            self.grace = None;
            self.sweep = None;
            self.idle_timer = None;
        }
        // Claude is done and nothing is waiting: end input so the process exits. Unread messages keep it open (Claude
        // answers them in another turn); so do background tasks (Claude resumes on its own when they finish).
        if self.idle && self.unread == 0 && self.writer.is_some() {
            if self.tasks.is_empty() && ty == "result" {
                self.finish();
            } else if self.tasks.is_empty() && self.grace.is_none() && self.idle_timer.is_none() {
                // The last task finished after the result: Claude normally starts a turn for it at once.
                self.grace = Some(Instant::now() + Duration::from_millis(self.opts.grace_ms.unwrap_or(BACKGROUND_GRACE_MS)));
            } else if ty == "result" && !self.tasks.is_empty() && self.sweep.is_none() && (self.cut.is_some() || self.has_result_line(&ev)) {
                // Claude reported its result but left tasks running: they get a grace period, then the board stops
                // them. Without a result line Claude may still be waiting on real work, so it keeps waiting.
                self.sweep = Some(Instant::now() + Duration::from_millis(self.opts.result_grace_ms.unwrap_or(RESULT_TASK_GRACE_MS)));
            }
        }
        self.await_turn();
        if ty == "result" {
            self.stop_credit();
        }
        self.report();
        if !quiet {
            (self.opts.on_event)(&ev);
        }
    }

    /// The turn's final text (the result's, else Claude's last message) holds a valid CKANBAN_RESULT line.
    fn has_result_line(&self, result: &Value) -> bool {
        let text = result.get("result").and_then(Value::as_str).filter(|t| !t.is_empty()).unwrap_or(&self.last_text);
        crate::sessions::text::parse_result(text).is_some()
    }

    /// The result is in but tasks are still running: stop each one (a stop_task control request, written before
    /// input ends), log it on the run, and finish as with no tasks.
    fn stop_leftover_tasks(&mut self) {
        let tasks = std::mem::take(&mut self.tasks);
        for t in &tasks {
            // Nobody waits for the answer: input ends right after, which also ends whatever is left.
            let (reply, _) = oneshot::channel();
            self.apply(Cmd::StopTask { task_id: t.id.clone(), reply });
        }
        let names: Vec<&str> = tasks.iter().map(|t| t.description.as_str()).collect();
        let ev = json!({
            "type": "system",
            "subtype": "ckanban_tasks_stopped",
            "tasks": tasks.iter().map(BackgroundTask::to_json).collect::<Vec<_>>(),
            "text": format!("Stopped background tasks still running after the result: {}", names.join(", ")),
        });
        self.events.push(ev.clone());
        self.report();
        (self.opts.on_event)(&ev);
        self.finish();
    }

    fn next_deadline(&self) -> Option<Instant> {
        [self.stall_at, self.grace, self.sweep, self.idle_timer, self.kill_at].into_iter().flatten().chain(self.pending.values().map(|(_, at)| *at)).min()
    }

    fn fire_timers(&mut self) {
        let now = Instant::now();
        if self.stall_at.is_some_and(|t| t <= now) {
            self.stall_at = None;
            // Declared background tasks and an open idle window are silent on purpose: keep watching.
            if !self.tasks.is_empty() || self.idle_timer.is_some() {
                self.arm_stall();
            } else {
                self.stalled = true;
                if let Some(f) = self.opts.on_stall.as_mut() {
                    f(true);
                }
            }
        }
        if self.grace.is_some_and(|t| t <= now) {
            // A message queued just now starts the wait again (`write`).
            self.drain();
        }
        if self.grace.is_some_and(|t| t <= now) {
            self.grace = None;
            if self.idle && self.tasks.is_empty() {
                // No turn came for these: they were read without a word of it, and must not keep the run open.
                self.unread = 0;
                if self.cut.is_none() {
                    self.sent.clear();
                }
            }
            if self.quiet() {
                self.finish();
            }
        }
        if self.sweep.is_some_and(|t| t <= now) {
            self.sweep = None;
            self.drain();
            if self.idle && self.unread == 0 && !self.tasks.is_empty() && self.writer.is_some() {
                self.stop_leftover_tasks();
            }
        }
        if self.idle_timer.is_some_and(|t| t <= now) {
            self.idle_timer = None;
            self.drain();
            if self.quiet() {
                self.close_input(false);
            }
        }
        if self.kill_at.is_some_and(|t| t <= now) {
            self.kill_at = None;
            if !self.exited {
                kill_group(self.ctl.pid.load(Ordering::SeqCst), libc::SIGKILL);
            }
        }
        let due: Vec<String> = self.pending.iter().filter(|(_, (_, at))| *at <= now).map(|(id, _)| id.clone()).collect();
        for id in due {
            if let Some((reply, _)) = self.pending.remove(&id) {
                let _ = reply.send(Err("Claude Code didn't answer".into()));
            }
        }
    }
}

async fn run(opts: RunOptions, ctl: Arc<Ctl>) -> RunOutput {
    let mut temp = None;
    let leg = leg(opts, &ctl, &mut temp).await;
    if let Some(t) = temp {
        t.finish().await;
    }
    leg.out
}

/// One process of a run. `temp`: the ticket's temp folder, made by the run's first process and kept for the next ones
/// (the caller removes it).
pub async fn leg(mut opts: RunOptions, ctl: &Arc<Ctl>, temp: &mut Option<crate::runs::run_temp::RunTemp>) -> Leg {
    let failed = |opts: RunOptions, stderr: String| Leg { out: RunOutput { code: -1, stderr, events: Vec::new() }, opts, cut: None, cost: 0.0, credit: None };
    let Some(starting) = crate::provider::tools::ready_unless(crate::provider::CLAUDE, &ctl.stopped).await else {
        return failed(opts, "stopped before it started".into());
    };
    // Claude Code installed after the board started, or where the service's PATH doesn't look.
    if opts.bin == "claude" {
        claude::find_claude(claude::FindClaude::default()).await;
    }
    let mut cmd = tokio::process::Command::new(&opts.bin);
    // A ticket's process gets a temp folder of its own, removed when it ends (`run_temp.rs`).
    let ticket = opts.env.get("CKANBAN_TICKET").cloned().or_else(|| opts.env.get("CKANBAN_ASK").and_then(|a| crate::provider::ask_ticket(a)));
    if let Some(t) = ticket.as_deref()
        && temp.is_none()
        && !opts.env.contains_key("TMPDIR")
    {
        *temp = crate::runs::run_temp::RunTemp::make(t);
    }
    let env = inherited_env(std::env::vars().map(|(k, v)| if k == "PATH" { (k, claude::path_for_runs(&v)) } else { (k, v) }));
    cmd.args(&opts.args).current_dir(&opts.cwd).env_clear().envs(env).envs(&opts.env);
    if let Some(t) = temp.as_ref() {
        cmd.env("TMPDIR", t.path());
    }
    cmd.stdin(if opts.input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    // Own process group so stop() can take down tools Claude spawned (shells, dev servers).
    cmd.process_group(0);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let words = format!("failed to start {}: {e}", opts.bin);
            return failed(opts, words);
        }
    };
    drop(starting);
    let pid = child.id().unwrap_or(0);
    let stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = stderr.read_to_end(&mut buf).await;
        String::from_utf8_lossy(&buf).into_owned()
    });
    let mut writer = None;
    if let Some(mut stdin) = child.stdin.take() {
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let c = ctl.clone();
        tokio::spawn(async move {
            while let Some(line) = rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                    c.shared.lock().open = false;
                    return;
                }
            }
            // Every sender gone: closing stdin is Claude's end of input.
        });
        writer = Some(tx);
    }
    let input = opts.input.take();
    let keep_ms = opts.idle_ms;
    let mut r = Run {
        ctl: ctl.clone(),
        opts,
        events: Vec::new(),
        writer,
        unread: 0,
        tasks: Vec::new(),
        idle: false,
        waiting: false,
        told_tasks: Vec::new(),
        grace: None,
        sweep: None,
        last_text: String::new(),
        keep_ms,
        idle_timer: None,
        stalled: false,
        stall_at: None,
        pending: HashMap::new(),
        requests: 0,
        kill_at: None,
        exited: false,
        cut: None,
        on_credit: None,
        hopping: false,
        sent: Default::default(),
        cost: 0.0,
    };
    r.arm_stall();
    if let Some(text) = input {
        r.ctl.shared.lock().open = true;
        let local = r.opts.input_local;
        r.write(&text, local);
    }
    // Set once input is open, so `pid()` also says messages can be sent.
    ctl.pid.store(pid, Ordering::SeqCst);
    // A stop that came before Claude started.
    if ctl.stopped.load(Ordering::SeqCst) {
        r.drain();
    }

    let mut lines = BufReader::new(stdout);
    let mut buf: Vec<u8> = Vec::new();
    let mut stdout_done = false;
    let mut code = None;
    while !(stdout_done && code.is_some()) {
        let deadline = r.next_deadline();
        tokio::select! {
            _ = ctl.wake.notified() => r.drain(),
            got = lines.read_until(b'\n', &mut buf), if !stdout_done => {
                match got {
                    Ok(0) | Err(_) => {
                        stdout_done = true;
                        if !buf.is_empty() {
                            let line = String::from_utf8_lossy(&buf).into_owned();
                            buf.clear();
                            r.handle_line(&line);
                        }
                    }
                    Ok(_) => {
                        if buf.last() == Some(&b'\n') {
                            buf.pop();
                        }
                        let line = String::from_utf8_lossy(&buf).into_owned();
                        buf.clear();
                        r.handle_line(&line);
                    }
                }
            }
            status = child.wait(), if code.is_none() => {
                r.exited = true;
                code = Some(status.map(exit_code).unwrap_or(-1));
            }
            _ = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => r.fire_timers(),
        }
    }
    let stderr = stderr_task.await.unwrap_or_default();
    r.stall_at = None;
    for (_, (reply, _)) in r.pending.drain() {
        let _ = reply.send(Err("the run ended".into()));
    }
    if r.stalled {
        r.stalled = false;
        if let Some(f) = r.opts.on_stall.as_mut() {
            f(false);
        }
    }
    if r.cut.is_some() {
        r.close_to_hop();
    } else {
        r.close_input(true);
    }
    r.idle = false;
    r.report();
    let out = RunOutput { code: code.unwrap_or(-1), stderr: js::tail16(&stderr, STDERR_TAIL).to_string(), events: std::mem::take(&mut r.events) };
    let mut cut = r.cut.take();
    if let Some(c) = cut.as_mut() {
        c.unread = r.sent.drain(..).collect();
    }
    // A monitor told to end when idle stays told in the next process.
    r.opts.idle_ms = r.keep_ms;
    Leg { out, cut, cost: r.cost, credit: r.on_credit, opts: r.opts }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The event of rocketbots t_20261112_h6um, run 93, 2026-12-04.
    #[test]
    fn reads_extra_credit_from_the_event() {
        let ev = json!({ "type": "rate_limit_event", "rate_limit_info": { "status": "rejected", "resetsAt": 1796374800, "rateLimitType": "five_hour", "overageStatus": "allowed", "overageResetsAt": 1798761600, "isUsingOverage": true, "overageInUse": true, "unifiedWindows": {
            "five_hour": { "utilization": 1, "resetsAt": 1796374800, "status": "rejected", "surpassedThreshold": 1 }, "seven_day": { "utilization": 0.28, "resetsAt": 1796569200, "status": "allowed" } } } });
        let with = |change: &dyn Fn(&mut Value)| {
            let mut e = ev.clone();
            change(&mut e["rate_limit_info"]);
            credit_of(&e).expect("a limit event")
        };
        let session = Credit { reset: Some(1796374800000.0), model: None, name: "session".into() };
        assert_eq!(with(&|_| {}), Some(session.clone()));
        assert_eq!(with(&|i| i["isUsingOverage"] = json!(false)), None);
        assert_eq!(credit_of(&json!({ "type": "assistant" })), None);
        // The credit's own limit named: the plan's reset, not the credit's at the month's end.
        assert_eq!(with(&|i| (i["rateLimitType"], i["resetsAt"]) = (json!("overage"), json!(1798761600))), Some(session.clone()));
        // Both full: free only when the later one is over.
        assert_eq!(with(&|i| i["unifiedWindows"]["seven_day"]["status"] = json!("rejected")), Some(Credit { reset: Some(1796569200000.0), name: "weekly".into(), ..session.clone() }));
        // Nothing says which part of the plan is used up: all of it, with no reset taken from the credit's own.
        let bare = with(&|i| {
            (i["rateLimitType"], i["resetsAt"]) = (json!("overage"), json!(1798761600));
            i.as_object_mut().unwrap().remove("unifiedWindows");
        });
        assert_eq!(bare, Some(Credit { reset: None, model: None, name: "usage".into() }));
        // One model's week.
        let opus = with(&|i| {
            (i["rateLimitType"], i["resetsAt"]) = (json!("seven_day_opus"), json!(1796569200));
            i["unifiedWindows"]["five_hour"]["status"] = json!("allowed");
        });
        assert_eq!(opus, Some(Credit { reset: Some(1796569200000.0), model: Some("opus".into()), name: "Opus".into() }));
    }

    #[test]
    fn args_and_answers() {
        let a = build_args(&BuildArgs { session_id: "u1".into(), model: Some("sonnet".into()), ..Default::default() });
        assert_eq!(a[11], "Workflow,ScheduleWakeup,AskUserQuestion,ShareOnboardingGuide,CronCreate,CronDelete,CronList");
        assert_eq!(&a[12..16], ["--session-id", "u1", "--model", "sonnet"]);
        let ask = |tool: &str| {
            let ev = json!({ "request_id": "r", "request": { "subtype": "can_use_tool", "tool_name": tool, "input": { "id": "t_1" } } });
            control_response(&ev)["response"]["response"]["behavior"].as_str().unwrap_or("").to_string()
        };
        assert_eq!(ask("mcp__ckanban__move_ticket"), "allow");
        assert_eq!(ask("mcp__ckanban__delete_ticket"), "allow");
        assert_eq!(ask("mcp__ckanbanX__move_ticket"), "deny");
        assert_eq!(ask("Bash"), "deny");
        assert_eq!(ask("mcp__claude-artifacts__publish_files"), "allow");
        assert_eq!(ask("Artifact"), "allow");
        assert_eq!(ask("mcp__claude-artifacts__delete_artifact"), "deny");
        assert_eq!(ask("mcp__claude-artifactsX__publish_files"), "deny");
        let mut env = BTreeMap::new();
        artifact_env(&mut env, true);
        assert_eq!(env.get(ARTIFACT_ENV).map(String::as_str), Some("1"));
        artifact_env(&mut env, false);
        assert_eq!(env.get(ARTIFACT_ENV).map(String::as_str), Some("0"));
        assert_eq!(env.get("CLAUDE_CODE_ARTIFACT_AUTO_OPEN").map(String::as_str), Some("0"));
        assert!(artifacts_on(json!({ "artifacts": true }).as_object()) && !artifacts_on(json!({ "artifacts": false }).as_object()));
        // Not set means on: new boards and boards that never saved the setting.
        assert!(artifacts_on(json!({}).as_object()) && artifacts_on(json!({ "artifacts": null }).as_object()) && artifacts_on(None));
        let env = inherited_env([("PATH".to_string(), "/bin".to_string()), ("CKANBAN_TICKET".to_string(), "p/t".to_string())]);
        assert_eq!(env, vec![("PATH".to_string(), "/bin".to_string())]);
    }
}
