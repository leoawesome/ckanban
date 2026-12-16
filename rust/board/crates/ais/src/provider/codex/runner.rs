//! One Codex run: a `codex app-server` child of its own (own process group), driven over JSON-RPC, behind the board's
//! usual `RunHandle` (`run::spawn_run`).
//!
//! Order: `initialize` → `initialized` → `account/read` (signed out: the run ends at once with plain words, instead
//! of Codex retrying a 401 for 20 seconds) → `thread/start` or `thread/resume` → `turn/start` with the first message.
//! A message sent while a turn runs becomes `turn/steer` (Codex answers it in the same turn); one sent before the
//! turn has its id, or refused as a steer, waits and starts the next turn. With nothing waiting after a turn, input
//! ends (or stays open `keep_open_ms`), Codex exits, the run ends.
//!
//! Stop: `turn/interrupt`, up to `INTERRUPT_WAIT` for the turn to end, then input closed; Codex gets `EXIT_WAIT` to
//! exit before its process group is killed. Shell commands Codex started don't die with it (they live in groups of
//! their own), so the board lists Codex's process tree before it closes and kills what is left of it afterwards.
//! A background job whose shell already exited (`server &`) is no longer in that tree: every Codex run carries its
//! own tag in its environment (`RUN_TAG_ENV`), which its commands inherit, and after a stop the board also kills the
//! user's processes that carry this run's tag (`tagged`). macOS hides the environment of its own system programs
//! (`/bin/sleep`), so those are found only through the tree.
//!
//! A chat the user just had open in a terminal (`codex resume`) stays locked by Codex's shared background server for
//! about a minute after the terminal closes (`thread/resume` answers "thread … already has an active writer"). The
//! run then asks again every `HELD_RETRY` for up to `HELD_WAIT`, with a live line saying why, and ends with
//! `HELD_ELSEWHERE` if Codex still holds it (the board keeps the messages for the next run).

use std::collections::{HashMap, HashSet, VecDeque};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio::time::Instant;

use super::rpc;
use super::translate::Translator;
use crate::provider::run::{Cmd, Ctl, RunHandle, RunOutput, exit_code, inherited_env};
use crate::provider::{Conversation, RunSetup, RunWatch};
use crate::runs::js;

/// How long Codex may take to answer the handshake and the thread's start (its tool servers start first).
const START_WAIT: Duration = Duration::from_secs(120);
/// How long other requests may wait for their answer.
const ASK_WAIT: Duration = Duration::from_secs(30);
/// After `turn/interrupt`, how long the turn has to end before input is closed anyway.
const INTERRUPT_WAIT: Duration = Duration::from_secs(5);
/// After input is closed, how long Codex has to exit before its group is killed (TERM, then KILL after as long again).
const EXIT_WAIT: Duration = Duration::from_secs(5);
const STDERR_TAIL: usize = 2048;
/// How long a run waits for Codex to let go of a chat another Codex (a terminal) was writing to.
const HELD_WAIT: Duration = Duration::from_secs(120);
/// How often it asks again meanwhile.
const HELD_RETRY: Duration = Duration::from_secs(3);
/// The live line while it waits.
pub const HELD_LINE: &str = "Waiting for Codex to let go of this chat (it was open in a terminal)";
/// Words for a run that gave up waiting (`CodexProvider::held_elsewhere` knows them).
pub const HELD_ELSEWHERE: &str = "Codex still has this chat open from a terminal, so the board couldn't add to it. Close Codex there (or wait a minute): your messages are kept and go out with the next run.";

/// Codex's answer when another Codex process is writing to the thread.
fn held_by_another_writer(e: &str) -> bool {
    e.contains("already has an active writer")
}

/// Codex's log lines carry terminal colour codes: the board shows plain text.
fn strip_colours(s: &str) -> String {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]").expect("colour codes"));
    RE.replace_all(s, "").into_owned()
}

fn live_line(text: &str) -> Value {
    json!({ "type": "system", "subtype": "live_line", "text": text })
}

/// The variable that tags every process of one Codex run (`<daemon pid>-<run number>-<start time>`), so Stop can find
/// a job whose shell is gone; another run's tag, or none, is never touched.
pub const RUN_TAG_ENV: &str = "CKANBAN_CODEX_RUN";

/// Words for "Codex isn't signed in" (`setup_hint` turns them into what to do).
pub const NOT_SIGNED_IN: &str = "Codex is not signed in on this Mac";

/// Starts a Codex run (on a tokio runtime).
pub fn start(bin: String, setup: RunSetup, watch: RunWatch) -> RunHandle {
    let open = setup.prompt.is_some();
    crate::provider::run::spawn_run(open, move |ctl| run(bin, setup, watch, ctl))
}

#[derive(Debug)]
enum Ask {
    Init,
    Account,
    Thread,
    Turn,
    Steer(String),
    Interrupt,
    Other,
}

struct Run {
    ctl: Arc<Ctl>,
    s: RunSetup,
    w: RunWatch,
    tr: Translator,
    events: Vec<Value>,
    writer: Option<mpsc::UnboundedSender<String>>,
    next_id: u64,
    asks: HashMap<u64, (Ask, Instant)>,
    /// The thread is ready for turns.
    ready: bool,
    /// A turn was asked for or runs; its id once Codex gave it.
    turn: bool,
    turn_id: Option<String>,
    /// Messages for the next turn (or for steering once the turn's id is known).
    queued: VecDeque<String>,
    /// The run failed before or outside a turn: these words end it.
    fail: Option<String>,
    /// The last turn's end: failed (its words) or not.
    last_turn_failed: Option<String>,
    keep_ms: u64,
    idle_timer: Option<Instant>,
    stalled: bool,
    stall_at: Option<Instant>,
    stopping: bool,
    interrupt_until: Option<Instant>,
    exit_at: Option<Instant>,
    kill_at: Option<Instant>,
    exited: bool,
    pid: u32,
    /// Codex's process tree as last listed (stop, end of input): what to sweep once it is gone.
    tree: HashSet<u32>,
    tree_taken: bool,
    /// This run's `RUN_TAG_ENV` value.
    tag: String,
    /// What the run may change (`rpc::rights`).
    rights: rpc::Rights,
    /// The tool servers the board put in the thread's settings: only their tool calls are approved.
    board_servers: Vec<String>,
    daemon: Map<String, Value>,
    /// `thread/resume`'s request, kept to ask again while another Codex holds the thread.
    resume_params: Option<Value>,
    /// Since when another Codex holds the thread, and when to ask again.
    held_since: Option<Instant>,
    held_retry_at: Option<Instant>,
}

impl Run {
    fn send(&mut self, line: String) -> bool {
        match &self.writer {
            Some(w) => w.send(line).is_ok(),
            None => false,
        }
    }

    fn ask(&mut self, method: &str, params: Value, what: Ask, wait: Duration) {
        self.next_id += 1;
        let id = self.next_id;
        if self.send(rpc::request(id, method, params)) {
            self.asks.insert(id, (what, Instant::now() + wait));
        }
    }

    fn emit(&mut self, ev: Value) {
        if ev.get("type").and_then(Value::as_str) != Some("stream_event") {
            self.events.push(ev.clone());
        }
        (self.w.on_event)(&ev);
    }

    fn arm_stall(&mut self) {
        if self.w.stall_ms > 0 {
            self.stall_at = Some(Instant::now() + Duration::from_millis(self.w.stall_ms));
        }
    }

    fn output_seen(&mut self) {
        self.arm_stall();
        if self.stalled {
            self.stalled = false;
            if let Some(f) = self.w.on_stall.as_mut() {
                f(false);
            }
        }
    }

    /// Nothing runs and nothing waits.
    fn quiet(&self) -> bool {
        self.ready && !self.turn && self.queued.is_empty()
    }

    /// Ends the run: input closed, Codex given `EXIT_WAIT` to exit.
    fn close(&mut self) {
        if self.writer.is_none() {
            return;
        }
        let (cmds, carry_on) = {
            let mut g = self.ctl.shared.lock();
            // A message `send` accepted just now keeps the run going (as Claude's runner writes it instead of
            // ending input): it starts the next turn. A stop or a failure ends the run anyway.
            let has_message = g.queue.iter().any(|c| matches!(c, Cmd::Write { local: false, .. }));
            let carry_on = has_message && !self.stopping && self.fail.is_none() && self.ready;
            if !carry_on {
                g.open = false;
            }
            (g.queue.drain(..).collect::<Vec<Cmd>>(), carry_on)
        };
        if carry_on {
            for c in cmds {
                self.apply(c);
            }
            return;
        }
        for c in cmds {
            if let Cmd::StopTask { reply, .. } = c {
                let _ = reply.send(Err("the run is finishing".into()));
            }
        }
        self.idle_timer = None;
        self.held_retry_at = None;
        self.writer = None;
        self.exit_at = Some(Instant::now() + EXIT_WAIT);
    }

    fn fail_now(&mut self, words: String) {
        if self.fail.is_none() {
            self.fail = Some(words);
        }
        self.close();
    }

    /// Idle with nothing waiting: end, or keep input open `keep_ms` for more messages first.
    fn finish(&mut self) {
        if self.stopping || self.keep_ms == 0 {
            return self.close();
        }
        self.idle_timer = Some(Instant::now() + Duration::from_millis(self.keep_ms));
    }

    fn start_turn(&mut self, text: String) {
        let thread = self.tr.thread_id.clone();
        let p = rpc::turn_params(&thread, &text, self.s.effort.as_deref(), &self.rights);
        self.turn = true;
        self.turn_id = None;
        self.idle_timer = None;
        self.ask("turn/start", p, Ask::Turn, START_WAIT);
    }

    fn steer(&mut self, text: String) {
        let (Some(turn), thread) = (self.turn_id.clone(), self.tr.thread_id.clone()) else {
            self.queued.push_back(text);
            return;
        };
        let p = json!({ "threadId": thread, "expectedTurnId": turn, "input": rpc::input(&text) });
        self.ask("turn/steer", p, Ask::Steer(text), ASK_WAIT);
    }

    /// The turn has its id: messages that waited for it steer it now.
    fn got_turn_id(&mut self, id: &str) {
        if id.is_empty() || self.turn_id.is_some() {
            return;
        }
        self.turn_id = Some(id.to_string());
        if self.stopping {
            self.interrupt();
            return;
        }
        let waiting: Vec<String> = self.queued.drain(..).collect();
        for t in waiting {
            self.steer(t);
        }
    }

    fn next_turn(&mut self) {
        if self.stopping {
            return self.close();
        }
        match self.queued.pop_front() {
            Some(t) => self.start_turn(t),
            None => self.finish(),
        }
    }

    fn interrupt(&mut self) {
        let (Some(turn), thread) = (self.turn_id.clone(), self.tr.thread_id.clone()) else { return };
        if self.asks.values().any(|(a, _)| matches!(a, Ask::Interrupt)) {
            return;
        }
        self.interrupt_until = Some(Instant::now() + INTERRUPT_WAIT);
        self.ask("turn/interrupt", json!({ "threadId": thread, "turnId": turn }), Ask::Interrupt, INTERRUPT_WAIT);
    }

    fn drain(&mut self) {
        for c in self.ctl.take() {
            self.apply(c);
        }
    }

    fn apply(&mut self, c: Cmd) {
        match c {
            Cmd::Write { text, local } => {
                if self.stopping || self.writer.is_none() {
                    return;
                }
                if local {
                    // Codex's own commands aren't Claude's; only /compact has a match.
                    if js::trim(&text) == "/compact" && self.ready {
                        let thread = self.tr.thread_id.clone();
                        self.ask("thread/compact/start", json!({ "threadId": thread }), Ask::Other, ASK_WAIT);
                    }
                    return;
                }
                self.idle_timer = None;
                if !self.ready {
                    self.queued.push_back(text);
                } else if self.turn {
                    self.steer(text);
                } else {
                    self.start_turn(text);
                }
            }
            Cmd::StopTask { reply, .. } => {
                let _ = reply.send(Err("Codex runs have no background tasks the board can stop".into()));
            }
            Cmd::EndWhenIdle => {
                self.keep_ms = 0;
                if self.idle_timer.is_some() && self.quiet() {
                    self.close();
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
                self.stopping = true;
                self.ctl.shared.lock().open = false;
                self.queued.clear();
                if self.turn && self.turn_id.is_some() {
                    self.interrupt();
                } else if !self.turn {
                    self.close();
                } else {
                    // A turn asked for but without its id yet: interrupted as soon as the id comes (`got_turn_id`),
                    // and input closed after `INTERRUPT_WAIT` either way.
                    self.interrupt_until = Some(Instant::now() + INTERRUPT_WAIT);
                }
            }
        }
    }

    fn handle_line(&mut self, line: &str) {
        if js::trim(line).is_empty() {
            return;
        }
        self.drain();
        self.output_seen();
        let Some(msg) = js::parse(line) else { return };
        let method = msg.get("method").and_then(Value::as_str).map(str::to_string);
        let id = msg.get("id").cloned().filter(|i| !i.is_null());
        match (method, id) {
            (Some(m), Some(id)) => {
                let params = msg.get("params").cloned().unwrap_or(Value::Null);
                let reply = match rpc::answer(&m, &params, !self.rights.may_edit(), self.s.planning, &self.board_servers) {
                    Ok(result) => json!({ "id": id, "result": result }),
                    Err((code, message)) => json!({ "id": id, "error": { "code": code, "message": message } }),
                };
                self.send(reply.to_string() + "\n");
            }
            (Some(m), None) => self.notification(&m, msg.get("params").unwrap_or(&Value::Null)),
            (None, Some(id)) => {
                let Some(n) = id.as_u64() else { return };
                let Some((what, _)) = self.asks.remove(&n) else { return };
                let err = msg.get("error").map(|e| e.get("message").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| e.to_string()));
                self.answered(what, msg.get("result").unwrap_or(&Value::Null), err);
            }
            _ => {}
        }
    }

    fn answered(&mut self, what: Ask, result: &Value, err: Option<String>) {
        match what {
            Ask::Init => {
                if let Some(e) = err {
                    return self.fail_now(format!("Codex didn't start: {e}"));
                }
                self.send(rpc::notify("initialized"));
                self.ask("account/read", json!({}), Ask::Account, START_WAIT);
            }
            Ask::Account => {
                let signed_out = err.is_none() && result.get("account").is_none_or(Value::is_null) && result.get("requiresOpenaiAuth").and_then(Value::as_bool) == Some(true);
                if signed_out {
                    return self.fail_now(NOT_SIGNED_IN.into());
                }
                let resume = match &self.s.conversation {
                    Some(Conversation::Resume(id)) => Some(id.clone()),
                    _ => None,
                };
                let p = rpc::thread_params(&self.s, &self.rights, resume.as_deref(), &self.daemon);
                self.board_servers = p.pointer("/config/mcp_servers").and_then(Value::as_object).map(|m| m.keys().cloned().collect()).unwrap_or_default();
                if resume.is_some() {
                    self.resume_params = Some(p.clone());
                }
                self.ask(if resume.is_some() { "thread/resume" } else { "thread/start" }, p, Ask::Thread, START_WAIT);
            }
            Ask::Thread => {
                if let Some(e) = err {
                    if held_by_another_writer(&e) && self.resume_params.is_some() && !self.stopping {
                        return self.held_elsewhere();
                    }
                    return self.fail_now(e);
                }
                // A Codex that doesn't know permissions would start without any limit.
                if self.s.guest && result.pointer("/activePermissionProfile/id").and_then(Value::as_str) != Some(rpc::GUEST_PROFILE) {
                    return self.fail_now(TOO_OLD_FOR_GUESTS.into());
                }
                if self.held_since.take().is_some() {
                    // The wait is over: the card's line goes back to the usual one.
                    self.emit(live_line("Codex is thinking…"));
                }
                let cwd = self.s.cwd.to_string_lossy().into_owned();
                let init = self.tr.init(result, &cwd);
                self.ready = true;
                self.emit(init);
                if self.stopping {
                    return self.close();
                }
                let first = self.s.prompt.take().or_else(|| self.queued.pop_front());
                match first {
                    Some(t) => self.start_turn(t),
                    None => self.finish(),
                }
            }
            Ask::Turn => match err {
                Some(e) => {
                    self.turn = false;
                    let ev = json!({ "type": "result", "subtype": "error_during_execution", "is_error": true, "result": e, "session_id": self.tr.thread_id, "codex_status": "failed" });
                    self.last_turn_failed = Some(e);
                    self.emit(ev);
                    self.next_turn();
                }
                None => {
                    let id = result.pointer("/turn/id").and_then(Value::as_str).unwrap_or("").to_string();
                    self.got_turn_id(&id);
                }
            },
            Ask::Steer(text) => {
                // The turn ended before the steer reached it: the message starts the next one.
                if err.is_some() {
                    if self.turn {
                        self.queued.push_back(text);
                    } else if !self.stopping {
                        self.start_turn(text);
                    }
                }
            }
            Ask::Interrupt | Ask::Other => {}
        }
    }

    fn notification(&mut self, method: &str, p: &Value) {
        match method {
            "turn/started" => {
                self.tr.turn_started();
                let id = p.pointer("/turn/id").and_then(Value::as_str).unwrap_or("").to_string();
                self.got_turn_id(&id);
            }
            "turn/completed" => {
                let status = p.pointer("/turn/status").and_then(Value::as_str).unwrap_or("");
                self.last_turn_failed = (status == "failed").then(|| {
                    let e = p.pointer("/turn/error").filter(|e| !e.is_null()).cloned().or_else(|| self.tr.last_error.clone()).unwrap_or(Value::Null);
                    super::translate::error_words(&e)
                });
                for ev in self.tr.notification(method, p) {
                    self.emit(ev);
                }
                self.turn = false;
                self.turn_id = None;
                self.interrupt_until = None;
                self.next_turn();
                return;
            }
            _ => {}
        }
        for ev in self.tr.notification(method, p) {
            self.emit(ev);
        }
    }

    /// `thread/resume` found the thread held by another Codex (a terminal's, just closed): ask again shortly, up to
    /// `HELD_WAIT`, then give up with plain words.
    fn held_elsewhere(&mut self) {
        let now = Instant::now();
        let since = match self.held_since {
            Some(s) => s,
            None => {
                self.held_since = Some(now);
                self.emit(live_line(HELD_LINE));
                now
            }
        };
        // Tests shorten the wait through the run's environment.
        let wait = self.s.env.get("CKANBAN_CODEX_HELD_WAIT_MS").and_then(|v| v.parse().ok()).map(Duration::from_millis).unwrap_or(HELD_WAIT);
        if now.duration_since(since) >= wait {
            return self.fail_now(HELD_ELSEWHERE.into());
        }
        // Waiting on Codex is not a stall.
        self.arm_stall();
        self.held_retry_at = Some(now + HELD_RETRY);
    }

    fn next_deadline(&self) -> Option<Instant> {
        [self.stall_at, self.idle_timer, self.interrupt_until, self.exit_at, self.kill_at, self.held_retry_at].into_iter().flatten().chain(self.asks.values().map(|(_, at)| *at)).min()
    }

    async fn fire_timers(&mut self) {
        let now = Instant::now();
        if self.held_retry_at.is_some_and(|t| t <= now) {
            self.held_retry_at = None;
            if let Some(p) = self.resume_params.clone().filter(|_| !self.stopping) {
                self.ask("thread/resume", p, Ask::Thread, START_WAIT);
            }
        }
        if self.stall_at.is_some_and(|t| t <= now) {
            self.stall_at = None;
            if self.idle_timer.is_some() {
                self.arm_stall();
            } else {
                self.stalled = true;
                if let Some(f) = self.w.on_stall.as_mut() {
                    f(true);
                }
            }
        }
        if self.idle_timer.is_some_and(|t| t <= now) {
            self.idle_timer = None;
            self.drain();
            if self.quiet() {
                self.close();
            }
        }
        if self.interrupt_until.is_some_and(|t| t <= now) {
            self.interrupt_until = None;
            self.remember_tree().await;
            self.close();
        }
        let due: Vec<u64> = self.asks.iter().filter(|(_, (_, at))| *at <= now).map(|(id, _)| *id).collect();
        for id in due {
            let Some((what, _)) = self.asks.remove(&id) else { continue };
            match what {
                Ask::Init | Ask::Account | Ask::Thread => self.fail_now("Codex didn't answer in time".into()),
                Ask::Turn => {
                    self.turn = false;
                    if !self.stopping {
                        self.last_turn_failed = Some("Codex didn't start the turn in time".into());
                    }
                    self.close();
                }
                Ask::Steer(text) => self.answered(Ask::Steer(text), &Value::Null, Some("no answer".into())),
                Ask::Interrupt | Ask::Other => {}
            }
        }
        if self.exit_at.is_some_and(|t| t <= now) {
            self.exit_at = None;
            if !self.exited {
                self.remember_tree().await;
                kill_group(self.pid, libc::SIGTERM);
                self.kill_at = Some(Instant::now() + EXIT_WAIT);
            }
        }
        if self.kill_at.is_some_and(|t| t <= now) {
            self.kill_at = None;
            if !self.exited {
                kill_group(self.pid, libc::SIGKILL);
            }
        }
    }

    /// Lists Codex's process tree now (while Codex is alive its children can still be found by parent).
    async fn remember_tree(&mut self) {
        if self.exited || self.pid == 0 {
            return;
        }
        self.tree.extend(descendants(self.pid).await);
    }
}

/// Sends `sig` to the process group `pid` leads (else to the process alone).
pub(crate) fn kill_group(pid: u32, sig: i32) {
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

/// Every process below `root` (`ps`, one call).
pub async fn descendants(root: u32) -> Vec<u32> {
    let Ok(out) = tokio::process::Command::new("ps").args(["-axo", "pid=,ppid="]).stdin(Stdio::null()).stderr(Stdio::null()).output().await else { return Vec::new() };
    let pairs: Vec<(u32, u32)> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| {
            let mut w = l.split_whitespace();
            Some((w.next()?.parse().ok()?, w.next()?.parse().ok()?))
        })
        .collect();
    let mut found = Vec::new();
    let mut todo = vec![root];
    while let Some(p) = todo.pop() {
        for (c, pp) in &pairs {
            if *pp == p && !found.contains(c) && *c != root {
                found.push(*c);
                todo.push(*c);
            }
        }
    }
    found
}

/// The processes of `tree` still alive whose parent is gone (re-parented to launchd) or is in the tree: what Codex
/// left behind. Each is killed with its own group (a shell command's children).
async fn sweep(tree: &HashSet<u32>) {
    if tree.is_empty() {
        return;
    }
    let Ok(out) = tokio::process::Command::new("ps").args(["-axo", "pid=,ppid=,pgid="]).stdin(Stdio::null()).stderr(Stdio::null()).output().await else { return };
    let left: Vec<(u32, u32)> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| {
            let mut w = l.split_whitespace();
            let (pid, ppid, pgid): (u32, u32, u32) = (w.next()?.parse().ok()?, w.next()?.parse().ok()?, w.next()?.parse().ok()?);
            (tree.contains(&pid) && (ppid == 1 || tree.contains(&ppid))).then_some((pid, pgid))
        })
        .collect();
    if left.is_empty() {
        return;
    }
    for (pid, pgid) in &left {
        if pid == pgid {
            kill_group(*pid, libc::SIGTERM);
        } else {
            unsafe { libc::kill(*pid as i32, libc::SIGTERM) };
        }
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    for (pid, pgid) in &left {
        if pid == pgid {
            kill_group(*pid, libc::SIGKILL);
        } else {
            unsafe { libc::kill(*pid as i32, libc::SIGKILL) };
        }
    }
}

/// Programs a run may start once for everyone (a build cache, a terminal multiplexer, key agents): they keep the
/// environment of the run that happened to start them, but other tickets and the user rely on them, so a stop never
/// kills them.
pub const SHARED_PROGRAMS: [&str; 9] = ["sccache", "tmux", "screen", "watchman", "gpg-agent", "ssh-agent", "dirmngr", "keyboxd", "Docker"];

/// The user's processes (other than this one and shared programs, `SHARED_PROGRAMS`) whose environment has
/// `RUN_TAG_ENV=tag`. Blocking (one `sysctl` or `/proc` read per process): call it on the blocking pool.
pub fn tagged(tag: &str) -> Vec<u32> {
    let me = std::process::id();
    let uid = unsafe { libc::getuid() };
    let mut found = Vec::new();
    // One `ps` for the pids of this user's processes (a few hundred to a few thousand: only read on a stop).
    let Ok(out) = std::process::Command::new("/bin/ps").args(["-axo", "pid=,uid="]).stdin(Stdio::null()).stderr(Stdio::null()).output() else { return found };
    for l in String::from_utf8_lossy(&out.stdout).lines() {
        let mut w = l.split_whitespace();
        let (Some(Ok(pid)), Some(Ok(u))) = (w.next().map(str::parse::<u32>), w.next().map(str::parse::<u32>)) else { continue };
        if u != uid || pid <= 1 || pid == me {
            continue;
        }
        if has_tag(pid, tag) {
            found.push(pid);
        }
    }
    found
}

/// `pid` still carries `RUN_TAG_ENV=tag` and isn't a shared program (checked again right before each signal, so a
/// pid freed and reused since the listing is left alone).
pub fn has_tag(pid: u32, tag: &str) -> bool {
    let want = format!("{RUN_TAG_ENV}={tag}");
    let Some((exe, env)) = exe_env_of(pid) else { return false };
    let name = exe.rsplit('/').next().unwrap_or("");
    !SHARED_PROGRAMS.contains(&name) && env.split(|b| *b == 0).any(|v| v == want.as_bytes())
}

/// A process's executable path and its environment as `NAME=value` strings separated by NUL (None when it can't
/// be read).
#[cfg(target_os = "macos")]
fn exe_env_of(pid: u32) -> Option<(String, Vec<u8>)> {
    // KERN_PROCARGS2: argc, the executable path, argv, then the environment, NUL separated.
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as i32];
    let mut size: libc::size_t = 0;
    if unsafe { libc::sysctl(mib.as_mut_ptr(), 3, std::ptr::null_mut(), &mut size, std::ptr::null_mut(), 0) } != 0 || size < 4 {
        return None;
    }
    let mut buf = vec![0u8; size];
    if unsafe { libc::sysctl(mib.as_mut_ptr(), 3, buf.as_mut_ptr().cast(), &mut size, std::ptr::null_mut(), 0) } != 0 {
        return None;
    }
    buf.truncate(size);
    let argc = i32::from_ne_bytes(buf.get(..4)?.try_into().ok()?).max(0) as usize;
    let path_len = buf.get(4..)?.iter().position(|b| *b == 0)?;
    let exe = String::from_utf8_lossy(&buf[4..4 + path_len]).into_owned();
    // Skip the path and its padding, then argc arguments: what is left is the environment.
    let mut i = 4 + path_len;
    while buf.get(i) == Some(&0) {
        i += 1;
    }
    for _ in 0..argc {
        i += buf.get(i..)?.iter().position(|b| *b == 0)? + 1;
    }
    Some((exe, buf.split_off(i.min(buf.len()))))
}

#[cfg(not(target_os = "macos"))]
fn exe_env_of(pid: u32) -> Option<(String, Vec<u8>)> {
    let exe = std::fs::read_link(format!("/proc/{pid}/exe")).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    Some((exe, std::fs::read(format!("/proc/{pid}/environ")).ok()?))
}

/// Signals each of `pids` that still carries the tag (on the blocking pool).
async fn signal_tagged(pids: Vec<u32>, tag: &str, sig: i32) -> Vec<u32> {
    let t = tag.to_string();
    tokio::task::spawn_blocking(move || {
        pids.into_iter()
            .filter(|p| {
                let ok = has_tag(*p, &t);
                if ok {
                    unsafe { libc::kill(*p as i32, sig) };
                }
                ok
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

/// After a stop: kills what is left of Codex's tree (`sweep`) and every process tagged with this run's `tag`.
pub(crate) async fn sweep_run(tree: &HashSet<u32>, tag: &str) {
    sweep(tree).await;
    let t = tag.to_string();
    let left = tokio::task::spawn_blocking(move || tagged(&t)).await.unwrap_or_default();
    if left.is_empty() {
        return;
    }
    let left = signal_tagged(left, tag, libc::SIGTERM).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    signal_tagged(left, tag, libc::SIGKILL).await;
}

/// A tag no other run of this daemon (or another daemon) has.
pub(crate) fn new_tag() -> String {
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = N.fetch_add(1, Ordering::SeqCst);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    format!("{}-{n}-{nanos}", std::process::id())
}

/// Codex's own browser and computer-use add-ons (plugins), switched off in every board run: they need the Codex desktop
/// app, so in a board run they fail ("The browser access host is unavailable") and their instructions make the model
/// write the app's `::browser-complete{...}` directive into the chat. `unified-computer-use` brings the `cua_repl` tool
/// server those instructions come with. Only these plugins: the user's other plugins and tool servers stay as set.
pub(crate) const PLUGINS_OFF: [&str; 3] = ["browser@openai-bundled", "computer-use@openai-bundled", "unified-computer-use@openai-bundled"];

/// `-c plugins.<id>.enabled=false` for each of `PLUGINS_OFF` (a dotted path: plugin ids have no dots; quoting the id
/// would make the quotes part of the key). This run's config only; the user's `~/.codex/config.toml` is not touched.
pub(crate) fn plugins_off() -> Vec<String> {
    PLUGINS_OFF.iter().flat_map(|id| ["-c".to_string(), format!("plugins.{id}.enabled=false")]).collect()
}

/// What a chat guest on a Codex without permission profiles ends with.
const TOO_OLD_FOR_GUESTS: &str = "this Codex can't keep a chat guest to its limits. Update Codex, then ask again.";

/// How long Codex may take to list its tool servers.
const LIST_WAIT: Duration = Duration::from_secs(20);

/// What a chat guest's Codex starts with: no plugins, no ChatGPT apps and none of the user's own tool servers (they run
/// outside Codex's sandbox, some run any code), so only the board's. Err: Codex couldn't say which servers it has.
async fn guest_only(bin: &str, cwd: &std::path::Path) -> Result<Vec<String>, String> {
    let mut off: Vec<String> = ["features.plugins=false", "features.apps=false"].iter().flat_map(|c| ["-c".to_string(), c.to_string()]).collect();
    let list = tokio::process::Command::new(bin).args(["mcp", "list", "--json"]).args(&off).current_dir(cwd).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output();
    let out = tokio::time::timeout(LIST_WAIT, list).await.map_err(|_| "it took too long")?.map_err(|e| e.to_string())?;
    let servers: Vec<Value> = serde_json::from_slice(&out.stdout).map_err(|_| "its answer can't be read")?;
    for name in servers.iter().filter_map(|s| s.get("name").and_then(Value::as_str)).filter(|n| *n != rpc::BOARD_SERVER) {
        // Codex takes only these in a server's name; another one couldn't be switched off here.
        if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
            return Err(format!("the tool server \"{name}\" can't be switched off"));
        }
        off.extend(["-c".to_string(), format!("mcp_servers.{name}.enabled=false")]);
    }
    Ok(off)
}

async fn run(bin: String, s: RunSetup, w: RunWatch, ctl: Arc<Ctl>) -> RunOutput {
    let own_tools = if s.guest {
        match guest_only(&bin, &s.cwd).await {
            Ok(a) => a,
            Err(e) => return RunOutput { code: -1, stderr: format!("Codex couldn't list its tool servers, which a guest must not use: {e}"), events: Vec::new() },
        }
    } else {
        Vec::new()
    };
    let path_now = std::env::var("PATH").unwrap_or_default();
    let mut cmd = tokio::process::Command::new(&bin);
    let temp = match s.identity.ticket.as_deref() {
        Some(t) if !s.env.contains_key("TMPDIR") => crate::runs::run_temp::RunTemp::make(t),
        _ => None,
    };
    let env = inherited_env(std::env::vars().map(|(k, v)| if k == "PATH" { (k, super::path_for_runs(&v)) } else { (k, v) }));
    // A chat guest gets none of the saved keys and the git guard (`guest::run_env`).
    cmd.arg("app-server").args(plugins_off()).args(own_tools).current_dir(&s.cwd).env_clear().envs(env).envs(crate::provider::guest::run_env(&s));
    if !s.env.contains_key("PATH") && path_now.is_empty() {
        cmd.env("PATH", super::path_for_runs(""));
    }
    // The run's identity reaches its shell commands as in Claude runs (the `ckanban` CLI knows it is in a run); tool
    // servers get only what `rpc::mcp_servers` lists for each.
    for (k, v) in s.identity.vars() {
        cmd.env(k, v);
    }
    if let Some(t) = &temp {
        cmd.env("TMPDIR", t.path());
    }
    let tag = new_tag();
    cmd.env(RUN_TAG_ENV, &tag);
    let rights = rpc::rights(&s, temp.is_some());
    // The outputs folder is the thread's folder for an outputs-only run: it must exist (else nothing is writable).
    let rights = match &rights {
        rpc::Rights::Outputs { dir, .. } if std::fs::create_dir_all(dir).is_err() => rpc::Rights::ReadOnly { network: true },
        _ => rights,
    };
    if s.guest {
        let t = temp.as_ref().map(|t| t.path().to_string_lossy().into_owned());
        let (setup, r) = (s.clone(), rights.clone());
        match tokio::task::spawn_blocking(move || rpc::guest_profile(&r, &crate::provider::guest::hidden(&setup), &crate::provider::guest::fence(&setup), t.as_deref())).await {
            Ok(p) => cmd.args(["-c", &format!("permissions.{}={p}", rpc::GUEST_PROFILE), "-c", &format!("default_permissions=\"{}\"", rpc::GUEST_PROFILE), "-c", rpc::NETWORK_PROXY_ON]),
            Err(e) => return RunOutput { code: -1, stderr: format!("failed to set the guest's limits: {e}"), events: Vec::new() },
        };
    }
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).process_group(0).kill_on_drop(false);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return RunOutput { code: -1, stderr: format!("failed to start {bin}: {e}"), events: Vec::new() },
    };
    let pid = child.id().unwrap_or(0);
    let stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = stderr.read_to_end(&mut buf).await;
        String::from_utf8_lossy(&buf).into_owned()
    });
    let mut stdin = child.stdin.take().expect("piped stdin");
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let c = ctl.clone();
    tokio::spawn(async move {
        while let Some(line) = rx.recv().await {
            if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                c.shared.lock().open = false;
                return;
            }
        }
    });
    let keep_ms = s.keep_open_ms;
    let daemon = rpc::daemon_vars(std::env::vars());
    let guest = s.guest;
    if s.prompt.is_none() {
        // Nothing to say: the thread starts (or resumes) and the run ends.
        ctl.shared.lock().open = false;
    }
    let mut r = Run {
        ctl: ctl.clone(),
        s,
        w,
        tr: Translator::default(),
        events: Vec::new(),
        writer: Some(tx),
        next_id: 0,
        asks: HashMap::new(),
        ready: false,
        turn: false,
        turn_id: None,
        queued: VecDeque::new(),
        fail: None,
        last_turn_failed: None,
        keep_ms,
        idle_timer: None,
        stalled: false,
        stall_at: None,
        stopping: false,
        interrupt_until: None,
        exit_at: None,
        kill_at: None,
        exited: false,
        pid,
        tree: HashSet::new(),
        tree_taken: false,
        tag,
        rights,
        board_servers: Vec::new(),
        daemon,
        resume_params: None,
        held_since: None,
        held_retry_at: None,
    };
    r.arm_stall();
    r.ask("initialize", rpc::initialize_params(), Ask::Init, START_WAIT);
    ctl.pid.store(pid, Ordering::SeqCst);
    if ctl.stopped.load(Ordering::SeqCst) {
        r.drain();
    }

    let mut lines = BufReader::new(stdout);
    let mut buf: Vec<u8> = Vec::new();
    let mut stdout_done = false;
    let mut code = None;
    while !(stdout_done && code.is_some()) {
        // Once a stop is asked, Codex's tree is listed while Codex still lives, so what it leaves behind can be swept.
        if r.stopping && !r.tree_taken {
            r.tree_taken = true;
            r.remember_tree().await;
        }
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
                r.writer = None;
            }
            _ = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => r.fire_timers().await,
        }
    }
    // A guest's turn is over when its agent ends: nothing it started works on in the folder.
    if r.stopping || guest {
        sweep_run(&r.tree, &r.tag).await;
    }
    let stderr = stderr_task.await.unwrap_or_default();
    if let Some(t) = temp {
        t.finish().await;
    }
    if r.stalled
        && let Some(f) = r.w.on_stall.as_mut()
    {
        f(false);
    }
    r.ctl.shared.lock().open = false;
    let code = code.unwrap_or(-1);
    let (code, words) = match (&r.fail, &r.last_turn_failed) {
        (Some(f), _) => (1, f.clone()),
        (None, Some(t)) => (1, t.clone()),
        // Codex ended before any turn did (it crashed, or was killed).
        (None, None) if !r.events.iter().any(|e| e.get("type").and_then(Value::as_str) == Some("result")) && code != 0 && !r.stopping => (code, String::new()),
        _ => (0, String::new()),
    };
    let stderr = strip_colours(&stderr);
    // Codex's own log about the held thread says nothing the plain words don't.
    let stderr = if words.is_empty() { stderr } else if js::trim(&stderr).is_empty() || words == HELD_ELSEWHERE { words } else { format!("{}\n{words}", js::trim(&stderr)) };
    RunOutput { code, stderr: js::tail16(&stderr, STDERR_TAIL).to_string(), events: std::mem::take(&mut r.events) }
}
