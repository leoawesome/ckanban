//! A live run, whatever provider runs it: the `RunHandle` the board keeps, and the small queue between that handle and
//! the provider's own run task.
//!
//! The handle never waits on the run: each method only queues a `Cmd` and wakes the run's task, which applies it in
//! its own order (a message, a stop of one background task, a stop of the whole run). The task hands its end over a
//! `watch`, so any number of clones can `wait()` for it. A provider starts a run with `spawn_run`, reads `Cmd`s from
//! `Ctl::take` when woken, and sets `Ctl::open` while it can take messages.

use std::collections::VecDeque;
use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::{Notify, oneshot, watch};

/// How long a monitor-mode huddle session stays open between turns before it exits.
pub const MONITOR_IDLE_MS: u64 = 30 * 60_000;
/// Board setting "Stall after": minutes without stream output before a run counts as stalled (0: never).
pub const DEFAULT_STALL_MINUTES: u64 = 20;

/// A background task the run is waiting on (a background agent, a workflow, a long shell): `BackgroundTask` in
/// `src/core/types.ts`. Ids are the provider's own, opaque to the board.
#[derive(Debug, Clone, PartialEq)]
pub struct BackgroundTask {
    pub id: String,
    pub description: String,
    /// When the board first saw it.
    pub started_at: String,
}

impl BackgroundTask {
    pub fn to_json(&self) -> Value {
        json!({ "id": self.id, "description": self.description, "startedAt": self.started_at })
    }
}

/// How a run ended. `events` are the board's run events (the run log's format, see the module README), without the
/// partial-message deltas.
#[derive(Debug, Clone)]
pub struct RunOutput {
    /// The process's exit code (128 + signal when killed); a provider without a process of its own per run gives 0
    /// for a turn that ended and 1 for one that failed.
    pub code: i32,
    /// The last 2048 characters of the provider's error output.
    pub stderr: String,
    pub events: Vec<Value>,
}

pub type OnEvent = Box<dyn FnMut(&Value) + Send>;
pub type OnWaiting = Box<dyn FnMut(Option<&[BackgroundTask]>) + Send>;
/// The background tasks still running, whenever that list changes (empty: none left).
pub type OnTasks = Box<dyn FnMut(&[BackgroundTask]) + Send>;
pub type OnStall = Box<dyn FnMut(bool) + Send>;

pub type ControlReply = oneshot::Sender<Result<(), String>>;

/// What the handle asks of the run's task.
pub enum Cmd {
    /// A user message (steering while it works). local: a built-in command that is never echoed back.
    Write { text: String, local: bool },
    /// Stop one background task and keep the run going.
    StopTask { task_id: String, reply: ControlReply },
    EndWhenIdle,
    KeepWaiting,
    /// Send now: end the current turn early so the messages waiting for it go next (AIs that can't steer).
    Interrupt,
    Stop,
}

pub struct Shared {
    /// The run takes messages now (Claude's stdin is open).
    pub open: bool,
    pub queue: VecDeque<Cmd>,
}

pub struct Ctl {
    pub shared: Mutex<Shared>,
    pub wake: Notify,
    pub stopped: AtomicBool,
    pub pid: AtomicU32,
}

impl Ctl {
    pub fn push(&self, c: Cmd) {
        self.shared.lock().queue.push_back(c);
        self.wake.notify_one();
    }

    /// Everything the handle queued so far.
    pub fn take(&self) -> Vec<Cmd> {
        self.shared.lock().queue.drain(..).collect()
    }
}

/// Starts a run's task on the tokio runtime and returns its handle at once. open: the run takes messages from the
/// start (a first message is on its way), so one sent before the provider is up is queued behind it.
pub fn spawn_run<F, Fut>(open: bool, task: F) -> RunHandle
where
    F: FnOnce(Arc<Ctl>) -> Fut,
    Fut: Future<Output = RunOutput> + Send + 'static,
{
    let ctl = Arc::new(Ctl { shared: Mutex::new(Shared { open, queue: VecDeque::new() }), wake: Notify::new(), stopped: AtomicBool::new(false), pid: AtomicU32::new(0) });
    let (tx, rx) = watch::channel(None);
    let fut = task(ctl.clone());
    tokio::spawn(async move {
        let out = fut.await;
        let _ = tx.send(Some(Arc::new(out)));
    });
    RunHandle { ctl, done: rx }
}

/// A live run (`RunHandle`). Cheap to clone; every clone controls the same run.
#[derive(Clone)]
pub struct RunHandle {
    ctl: Arc<Ctl>,
    done: watch::Receiver<Option<Arc<RunOutput>>>,
}

impl RunHandle {
    /// Waits for the run to end (`done`).
    pub async fn wait(&self) -> Arc<RunOutput> {
        let mut rx = self.done.clone();
        let got = rx.wait_for(Option::is_some).await;
        match got {
            Ok(v) => v.clone().expect("checked"),
            Err(_) => Arc::new(RunOutput { code: -1, stderr: "the run's task ended".into(), events: Vec::new() }),
        }
    }

    /// The run has ended.
    pub fn finished(&self) -> bool {
        self.done.borrow().is_some()
    }

    /// Hands the run another user message while it works; it reads it at its next step. False once input is closed.
    /// local: a built-in slash command (/compact) that is never echoed back, so it doesn't hold input open.
    pub fn send(&self, text: &str, local: bool) -> bool {
        if self.stopped() {
            return false;
        }
        let mut g = self.ctl.shared.lock();
        if !g.open {
            return false;
        }
        g.queue.push_back(Cmd::Write { text: text.to_string(), local });
        drop(g);
        self.ctl.wake.notify_one();
        true
    }

    /// A run started with `idle_ms`: stop keeping input open, and end it now if the run is idle.
    pub fn end_when_idle(&self) {
        self.ctl.push(Cmd::EndWhenIdle);
    }

    /// Stops one background task (a workflow, a background agent) and keeps the run going. Ok, or the error the
    /// provider gave (also when input is closed or it doesn't answer).
    pub async fn stop_task(&self, task_id: &str) -> Result<(), String> {
        if self.stopped() {
            return Err("the run is stopping".into());
        }
        let (tx, rx) = oneshot::channel();
        {
            let mut g = self.ctl.shared.lock();
            if !g.open {
                return Err("the run is finishing".into());
            }
            g.queue.push_back(Cmd::StopTask { task_id: task_id.to_string(), reply: tx });
        }
        self.ctl.wake.notify_one();
        rx.await.unwrap_or_else(|_| Err("the run ended".into()))
    }

    /// A stalled run: the user chose Keep waiting, so the watchdog starts counting again.
    pub fn keep_waiting(&self) {
        self.ctl.push(Cmd::KeepWaiting);
    }

    /// Send now, for an AI that reads messages only between turns (`Capabilities::steer` off): ends the current turn
    /// early so the messages waiting for it start the next one; the run and its conversation go on. Nothing to do for
    /// an AI that steers, or when no message waits.
    pub fn interrupt(&self) {
        if !self.stopped() && !self.finished() {
            self.ctl.push(Cmd::Interrupt);
        }
    }

    pub fn stopped(&self) -> bool {
        self.ctl.stopped.load(Ordering::SeqCst)
    }

    /// The process id of the run once started, if it has a process of its own (its process group has the same id).
    pub fn pid(&self) -> Option<u32> {
        Some(self.ctl.pid.load(Ordering::SeqCst)).filter(|p| *p != 0)
    }

    /// Stops the run: input closed, the run's work taken down. A stop before the run has started counts too: it is
    /// stopped as soon as it starts.
    pub fn stop(&self) {
        if self.ctl.stopped.swap(true, Ordering::SeqCst) || self.finished() {
            return;
        }
        self.ctl.push(Cmd::Stop);
    }
}

/// A run's identity vars: each run gets its own, never the ones of a run the daemon was started from.
pub const RUN_IDENTITY_ENV: [&str; 6] = ["CKANBAN_TEAM_TOKEN", "CKANBAN_CHAT_BOARD", "CKANBAN_TICKET", "CKANBAN_HUDDLE_AGENT", "CKANBAN_OUTPUT_DIR", "CKANBAN_ASK"];

/// `inheritedEnv`: the environment minus run identity vars, so a child can't act as a run it doesn't belong to.
pub fn inherited_env(env: impl IntoIterator<Item = (String, String)>) -> Vec<(String, String)> {
    env.into_iter().filter(|(k, _)| !RUN_IDENTITY_ENV.contains(&k.as_str())).collect()
}

/// The exit code Bun gives: the code, or 128 + the signal that ended it.
pub fn exit_code(s: std::process::ExitStatus) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    s.code().or_else(|| s.signal().map(|n| 128 + n)).unwrap_or(-1)
}

