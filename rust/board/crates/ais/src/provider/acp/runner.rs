//! One ACP run: the agent's process of its own (own process group), driven over JSON-RPC, behind the board's usual
//! `RunHandle` (`run::spawn_run`).
//!
//! Order: `initialize` → `authenticate` when the dialect names a method (Grok's cached sign-in) → `session/new` (or `session/resume` for `Conversation::Resume`: no replay of the history) →
//! `session/set_model` when the ticket's model and effort pick one (`Dialect::model_id`; an agent may forget its model
//! on resume, so it is set on every run) → `session/prompt` with the first message (the board's instructions after it,
//! `rpc::prompt_text`). A prompt is one turn: its answer ends it. ACP has no way to add to a running prompt, so a
//! message sent mid-run waits and is the next prompt once this one ends. With nothing waiting after a prompt, input
//! ends (or stays open `keep_open_ms`), the agent exits, the run ends.
//!
//! Stop: `session/cancel` (the prompt answers `cancelled` at once), up to `CANCEL_WAIT` for that, then input closed;
//! the agent gets `EXIT_WAIT` to exit before its process group is killed. Commands it started in groups of their own
//! are swept as in Codex runs (its process tree listed at the stop, and every process tagged with the run's
//! `RUN_TAG_ENV`).
//!
//! Every request the agent sends is answered at once (`rpc::answer`: permission asks by the run's rights).

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio::time::Instant;

use super::dialect::Dialect;
use super::rpc;
use super::translate::Translator;
use crate::provider::codex::runner::{RUN_TAG_ENV, descendants, kill_group, new_tag, sweep_run};
use crate::provider::run::{Cmd, Ctl, RunHandle, RunOutput, exit_code, inherited_env};
use crate::provider::guest;
use crate::provider::wall::{self, Wall};
use crate::provider::{Conversation, RunSetup, RunWatch};
use crate::runs::js;

/// Where a board tool server finds the daemon.
const PORT_ENV: &str = "CKANBAN_PORT";

/// How long the agent may take to answer the handshake, the session's start (its tool servers start first) and the
/// model's choice.
const START_WAIT: Duration = Duration::from_secs(120);
/// After `session/cancel`, how long the prompt has to end before input is closed anyway.
const CANCEL_WAIT: Duration = Duration::from_secs(5);
/// After input is closed, how long the agent has to exit before its group is killed (TERM, then KILL after as long).
const EXIT_WAIT: Duration = Duration::from_secs(5);
const STDERR_TAIL: usize = 2048;

/// Starts an ACP run (on a tokio runtime).
pub fn start(dialect: Arc<dyn Dialect>, program: String, setup: RunSetup, watch: RunWatch) -> RunHandle {
    let open = setup.prompt.is_some();
    crate::provider::run::spawn_run(open, move |ctl| run(dialect, program, setup, watch, ctl))
}

#[derive(Debug)]
enum Ask {
    Init,
    Auth,
    /// `session/new` or `session/resume`; `load`: `session/load`, tried once when a resume fails (its history replay is
    /// left out).
    Session { load: bool },
    Model,
    Prompt,
}

struct Run {
    d: Arc<dyn Dialect>,
    ctl: Arc<Ctl>,
    s: RunSetup,
    w: RunWatch,
    tr: Translator,
    events: Vec<Value>,
    writer: Option<mpsc::UnboundedSender<String>>,
    next_id: u64,
    asks: HashMap<u64, (Ask, Option<Instant>)>,
    /// The session is ready for prompts.
    ready: bool,
    /// A prompt runs.
    turn: bool,
    /// The board's instructions, sent with the run's first prompt.
    instructions: Option<String>,
    /// Messages for the next prompts.
    queued: VecDeque<String>,
    /// The run failed before or outside a prompt: these words end it.
    fail: Option<String>,
    /// The last prompt's end: failed (its words) or not.
    last_turn_failed: Option<String>,
    keep_ms: u64,
    idle_timer: Option<Instant>,
    stalled: bool,
    stall_at: Option<Instant>,
    stopping: bool,
    cancel_until: Option<Instant>,
    exit_at: Option<Instant>,
    kill_at: Option<Instant>,
    exited: bool,
    pid: u32,
    tree: HashSet<u32>,
    tree_taken: bool,
    tag: String,
    rights: rpc::Rights,
    daemon: Vec<(String, String)>,
    /// A `session/load` replays the conversation: those updates aren't this run's.
    loading: bool,
}

impl Run {
    fn send(&mut self, line: String) -> bool {
        match &self.writer {
            Some(w) => w.send(line).is_ok(),
            None => false,
        }
    }

    fn ask(&mut self, method: &str, params: Value, what: Ask, wait: Option<Duration>) {
        self.next_id += 1;
        let id = self.next_id;
        if self.send(rpc::request(id, method, params)) {
            self.asks.insert(id, (what, wait.map(|w| Instant::now() + w)));
        }
    }

    fn emit(&mut self, ev: Value) {
        if ev.get("type").and_then(Value::as_str) != Some("stream_event") {
            self.events.push(ev.clone());
        }
        (self.w.on_event)(&ev);
    }

    fn emit_all(&mut self, evs: Vec<Value>) {
        for e in evs {
            self.emit(e);
        }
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

    fn quiet(&self) -> bool {
        self.ready && !self.turn && self.queued.is_empty()
    }

    /// Ends the run: input closed, the agent given `EXIT_WAIT` to exit.
    fn close(&mut self) {
        if self.writer.is_none() {
            return;
        }
        let (cmds, carry_on) = {
            let mut g = self.ctl.shared.lock();
            // A message `send` accepted just now keeps the run going: it is the next prompt.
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
        self.writer = None;
        self.exit_at = Some(Instant::now() + EXIT_WAIT);
    }

    fn fail_now(&mut self, words: String) {
        if self.fail.is_none() {
            self.fail = Some(words);
        }
        self.close();
    }

    fn finish(&mut self) {
        if self.stopping || self.keep_ms == 0 {
            return self.close();
        }
        self.idle_timer = Some(Instant::now() + Duration::from_millis(self.keep_ms));
    }

    fn start_prompt(&mut self, text: String) {
        let sent = self.tr.sent(&text);
        let full = rpc::prompt_text(&text, self.instructions.take().as_deref());
        let p = rpc::prompt_params(&self.tr.session_id.clone(), &full);
        self.turn = true;
        self.idle_timer = None;
        self.emit(sent);
        self.ask("session/prompt", p, Ask::Prompt, None);
        let evs = self.tr.prompt_started();
        self.emit_all(evs);
    }

    fn next_turn(&mut self) {
        if self.stopping {
            return self.close();
        }
        match self.queued.pop_front() {
            Some(t) => self.start_prompt(t),
            None => self.finish(),
        }
    }

    fn cancel(&mut self) {
        if self.cancel_until.is_some() {
            return;
        }
        self.cancel_until = Some(Instant::now() + CANCEL_WAIT);
        let p = json!({ "sessionId": self.tr.session_id });
        self.send(rpc::notify("session/cancel", p));
    }

    fn drain(&mut self) {
        for c in self.ctl.take() {
            self.apply(c);
        }
    }

    fn apply(&mut self, c: Cmd) {
        match c {
            Cmd::Write { text, local } => {
                if self.stopping || self.writer.is_none() || local {
                    // Claude's own slash commands (/compact) have no match here.
                    return;
                }
                self.idle_timer = None;
                if !self.ready || self.turn {
                    self.queued.push_back(text);
                } else {
                    self.start_prompt(text);
                }
            }
            Cmd::StopTask { reply, .. } => {
                let _ = reply.send(Err(format!("{} runs have no background tasks the board can stop", self.d.name())));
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
            Cmd::Interrupt => {
                // Send now: the turn answers `cancelled` and `next_turn` starts the waiting message. No
                // `cancel_until`: unlike Stop, an AI that ignores the cancel keeps its run, and the message waits on.
                if self.turn && !self.queued.is_empty() && self.cancel_until.is_none() {
                    let p = json!({ "sessionId": self.tr.session_id });
                    self.send(rpc::notify("session/cancel", p));
                }
            }
            Cmd::Stop => {
                self.stopping = true;
                self.ctl.shared.lock().open = false;
                self.queued.clear();
                if self.turn {
                    self.cancel();
                } else {
                    self.close();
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
                let mut params = msg.get("params").cloned().unwrap_or(Value::Null);
                if let Some(call) = params.get("toolCall") {
                    params["toolCall"] = self.d.permission_call(call);
                }
                let answer = rpc::answer(&m, &params, &self.rights);
                // A guest's refusal shows in the run log and on the card's live line with its reason.
                if let Some(why) = rpc::guest_reason(&answer) {
                    self.emit(crate::provider::clean::note_event(&format!("Refused: {why}")));
                }
                self.send(rpc::reply(&id, answer));
            }
            (Some(m), None) => {
                if m == "session/update" && !self.loading {
                    let u = msg.pointer("/params/update").cloned().unwrap_or(Value::Null);
                    let d = self.d.clone();
                    let evs = self.tr.update(d.as_ref(), &u);
                    self.emit_all(evs);
                } else if let Some(n) = self.d.tools_starting(&m, msg.get("params").unwrap_or(&Value::Null)) {
                    let evs = self.tr.tools_starting(n);
                    self.emit_all(evs);
                }
            }
            (None, Some(id)) => {
                let Some(n) = id.as_u64() else { return };
                let Some((what, _)) = self.asks.remove(&n) else { return };
                let err = msg.get("error").map(rpc::error_words);
                self.answered(what, msg.get("result").unwrap_or(&Value::Null), err);
            }
            _ => {}
        }
    }

    fn answered(&mut self, what: Ask, result: &Value, err: Option<String>) {
        match what {
            Ask::Init => {
                if let Some(e) = err {
                    return self.fail_now(format!("{} didn't start: {e}", self.d.name()));
                }
                match self.d.auth_method(result) {
                    Some(m) => self.ask("authenticate", json!({ "methodId": m }), Ask::Auth, Some(START_WAIT)),
                    None => self.open_session(),
                }
            }
            Ask::Auth => {
                if let Some(e) = err {
                    return self.fail_now(format!("{} isn't signed in: {e}", self.d.name()));
                }
                self.open_session();
            }
            Ask::Session { load } => {
                if let Some(e) = err {
                    // agy: "Failed to read session <id>; retry, or load it with session/load".
                    if let (false, Some(Conversation::Resume(id))) = (load, &self.s.conversation) {
                        let p = rpc::session_params(&self.s, Some(id), &self.daemon);
                        self.loading = true;
                        return self.ask("session/load", p, Ask::Session { load: true }, Some(START_WAIT));
                    }
                    return self.fail_now(e);
                }
                self.loading = false;
                let id = result.get("sessionId").and_then(Value::as_str).map(str::to_string).or_else(|| match &self.s.conversation {
                    Some(Conversation::Resume(id)) => Some(id.clone()),
                    _ => None,
                });
                let Some(id) = id.filter(|i| !i.is_empty()) else { return self.fail_now(format!("{} started no conversation", self.d.name())) };
                let available: Vec<String> = result.pointer("/models/availableModels").and_then(Value::as_array).map(|a| a.iter().filter_map(|m| m.get("modelId").and_then(Value::as_str).map(str::to_string)).collect()).unwrap_or_default();
                let current = result.pointer("/models/currentModelId").and_then(Value::as_str).map(str::to_string);
                let cwd = self.s.cwd.to_string_lossy().into_owned();
                let pick = self.d.model_id(self.s.model.as_deref(), self.s.effort.as_deref(), &available, current.as_deref());
                let mut init = self.tr.init(&id, result, &cwd);
                if let Some(m) = &pick {
                    self.tr.model = m.clone();
                    init["model"] = m.clone().into();
                }
                self.emit(init);
                if self.stopping {
                    return self.close();
                }
                match pick.filter(|m| current.as_deref() != Some(m.as_str())) {
                    Some(m) => {
                        let p = json!({ "sessionId": id, "modelId": m });
                        self.ask("session/set_model", p, Ask::Model, Some(START_WAIT));
                    }
                    None => self.ready_now(),
                }
            }
            Ask::Model => {
                if let Some(e) = err {
                    return self.fail_now(format!("{} can't use the model {}: {e}", self.d.name(), self.tr.model));
                }
                self.ready_now();
            }
            Ask::Prompt => {
                self.turn = false;
                self.cancel_until = None;
                let evs = match err {
                    Some(e) => {
                        let kind = if self.d.limit(&e, ckanban_core::time::now_ms()).is_some() {
                            Some("limit")
                        } else if self.d.transient(&e) {
                            Some("transient")
                        } else {
                            None
                        };
                        self.last_turn_failed = Some(e.clone());
                        self.tr.failed(&e, kind)
                    }
                    None => {
                        let evs = self.tr.result(result);
                        let failed = evs.last().filter(|r| r.get("is_error") == Some(&Value::Bool(true))).and_then(|r| r.get("result")).and_then(Value::as_str).map(str::to_string);
                        self.last_turn_failed = failed;
                        evs
                    }
                };
                self.emit_all(evs);
                self.next_turn();
            }
        }
    }

    /// `session/new`, or `session/resume` for a conversation that goes on.
    fn open_session(&mut self) {
        let resume = match &self.s.conversation {
            Some(Conversation::Resume(id)) => Some(id.clone()),
            _ => None,
        };
        let p = rpc::session_params(&self.s, resume.as_deref(), &self.daemon);
        self.ask(if resume.is_some() { "session/resume" } else { "session/new" }, p, Ask::Session { load: false }, Some(START_WAIT));
    }

    fn ready_now(&mut self) {
        self.ready = true;
        if self.stopping {
            return self.close();
        }
        let first = self.s.prompt.take().or_else(|| self.queued.pop_front());
        match first {
            Some(t) => self.start_prompt(t),
            None => self.finish(),
        }
    }

    fn next_deadline(&self) -> Option<Instant> {
        [self.stall_at, self.idle_timer, self.cancel_until, self.exit_at, self.kill_at].into_iter().flatten().chain(self.asks.values().filter_map(|(_, at)| *at)).min()
    }

    async fn fire_timers(&mut self) {
        let now = Instant::now();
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
        if self.cancel_until.is_some_and(|t| t <= now) {
            self.cancel_until = None;
            self.remember_tree().await;
            self.close();
        }
        let due: Vec<u64> = self.asks.iter().filter(|(_, (_, at))| at.is_some_and(|a| a <= now)).map(|(id, _)| *id).collect();
        for id in due {
            if self.asks.remove(&id).is_some() {
                self.fail_now(format!("{} didn't answer in time", self.d.name()));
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

    async fn remember_tree(&mut self) {
        if self.exited || self.pid == 0 {
            return;
        }
        self.tree.extend(descendants(self.pid).await);
    }
}

/// The PATH a run gets: `base` with the dialect's folders after it, so a launchd daemon's short PATH still finds the
/// agent, `git`, `node` and the like.
pub fn path_for_runs(base: &str, extra: &[String]) -> String {
    let mut dirs: Vec<String> = base.split(':').filter(|d| !d.is_empty()).map(str::to_string).collect();
    for d in extra {
        if !dirs.iter().any(|x| x == d) {
            dirs.push(d.clone());
        }
    }
    dirs.join(":")
}

async fn run(d: Arc<dyn Dialect>, program: String, mut s: RunSetup, w: RunWatch, ctl: Arc<Ctl>) -> RunOutput {
    let extra = d.extra_path();
    let rights = rpc::rights(&s);
    let args = d.args(rights == rpc::Rights::Full);
    // A chat guest's agent starts inside the wall (`provider::wall`): it and its commands have the internet but never
    // the board's ports, and write anywhere but other tickets, the board and version history; its board tools call
    // the guest port.
    let mut own_env = Vec::new();
    let walled = if s.guest {
        let (d, a, s) = (d.clone(), args.clone(), s.clone());
        let mut wall = Wall {
            program: PathBuf::from(&program),
            own: Default::default(),
            folder: s.cwd.clone(),
            read_only: rights == rpc::Rights::ReadOnly,
            tools: s.tools.as_ref().and_then(|t| t.ckanban.first()).map(PathBuf::from),
            data: ckanban_core::DataDir::from_env().root,
            hidden: Default::default(),
            fence: Default::default(),
        };
        let started = tokio::task::spawn_blocking(move || {
            wall.hidden = guest::hidden(&s);
            wall.fence = guest::fence(&s);
            wall.own = d.own(&s, guest::own_ticket(&s, &wall.data).as_deref());
            (wall.own.env.clone(), wall.command(&a))
        });
        match started.await {
            Ok((env, c)) => {
                own_env = env;
                c
            }
            // Never without the wall by accident.
            Err(e) => return RunOutput { code: -1, stderr: format!("failed to set the guest's limits: {e}"), events: Vec::new() },
        }
    } else {
        None
    };
    let guest_port = walled.as_ref().and_then(|_| wall::ports()).map(|p| p.guest.to_string());
    let (start, args) = walled.unwrap_or_else(|| (program.clone(), args));
    let mut cmd = tokio::process::Command::new(&start);
    let temp = match s.identity.ticket.as_deref() {
        Some(t) if !s.env.contains_key("TMPDIR") => crate::runs::run_temp::RunTemp::make(t),
        _ => None,
    };
    let path_now = std::env::var("PATH").unwrap_or_default();
    let env = inherited_env(std::env::vars().map(|(k, v)| if k == "PATH" { (k, path_for_runs(&v, &extra)) } else { (k, v) }));
    // A chat guest gets none of the saved keys and the git guard (`guest::run_env`); it starts without the agent's
    // skip-permissions switch, so its asks reach `rpc::permitted`.
    cmd.args(args).current_dir(&s.cwd).env_clear().envs(env).envs(d.env()).envs(guest::run_env(&s)).envs(d.run_env()).envs(own_env);
    if !s.env.contains_key("PATH") && path_now.is_empty() {
        cmd.env("PATH", path_for_runs("", &extra));
    }
    // The run's identity reaches its shell commands as in Claude runs (the `ckanban` CLI knows it is in a run).
    for (k, v) in s.identity.vars() {
        cmd.env(k, v);
    }
    if let Some(t) = &temp {
        cmd.env("TMPDIR", t.path());
    }
    if let Some(p) = &guest_port {
        cmd.env(PORT_ENV, p);
    }
    let tag = new_tag();
    cmd.env(RUN_TAG_ENV, &tag);
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).process_group(0).kill_on_drop(false);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return RunOutput { code: -1, stderr: format!("failed to start {program}: {e}"), events: Vec::new() },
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
    let mut daemon = rpc::daemon_vars(std::env::vars());
    if let Some(p) = &guest_port {
        daemon.retain(|(k, _)| k != PORT_ENV);
        daemon.push((PORT_ENV.into(), p.clone()));
    }
    let guest = s.guest;
    if s.prompt.is_none() {
        ctl.shared.lock().open = false;
    }
    let instructions = s.instructions.take();
    let provider = d.id();
    let mut r = Run {
        d,
        ctl: ctl.clone(),
        s,
        w,
        tr: Translator::new(provider),
        events: Vec::new(),
        writer: Some(tx),
        next_id: 0,
        asks: HashMap::new(),
        ready: false,
        turn: false,
        instructions,
        queued: VecDeque::new(),
        fail: None,
        last_turn_failed: None,
        keep_ms,
        idle_timer: None,
        stalled: false,
        stall_at: None,
        stopping: false,
        cancel_until: None,
        exit_at: None,
        kill_at: None,
        exited: false,
        pid,
        tree: HashSet::new(),
        tree_taken: false,
        tag,
        rights,
        daemon,
        loading: false,
    };
    r.arm_stall();
    r.ask("initialize", rpc::initialize_params(), Ask::Init, Some(START_WAIT));
    ctl.pid.store(pid, Ordering::SeqCst);
    if ctl.stopped.load(Ordering::SeqCst) {
        r.drain();
    }

    let mut lines = BufReader::new(stdout);
    let mut buf: Vec<u8> = Vec::new();
    let mut stdout_done = false;
    let mut code = None;
    while !(stdout_done && code.is_some()) {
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
    // A message still streaming when the agent ended (it crashed mid-answer) is kept.
    let rest = r.tr.flush();
    r.emit_all(rest);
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
        // The agent ended before any prompt did (it crashed, or was killed).
        (None, None) if !r.events.iter().any(|e| e.get("type").and_then(Value::as_str) == Some("result")) && code != 0 && !r.stopping => (code, String::new()),
        _ => (0, String::new()),
    };
    // The agent's own log lines on stderr are noise once the run has its words.
    let stderr = if words.is_empty() { stderr } else { words };
    RunOutput { code, stderr: js::tail16(&stderr, STDERR_TAIL).to_string(), events: std::mem::take(&mut r.events) }
}
