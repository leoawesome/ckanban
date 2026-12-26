//! The helper in Rust (P1a, P1b, `src/helper/`): what waits on the user and how they hear of it. Rust owns its files
//! in board mode: `waits.json`, `messages.json`, `helper-state.json`, `helper.json`, `push.json`, and is the only
//! writer of `notify.json`.
//!
//! - `watch`: which tickets wait on the user (the Notifier's watching half) and notify_user.
//! - `core`: wait records, the message store, the routing switch, direct sends, digests and night holds.
//! - `runner`: the helper's wakes (a side call), its decisions carried out, reminders, summaries, taps, status.
//! - `decide`, `summary`, `settings`, `text`, `local`: the pure rules, checked against Bun's answers.
//! - `waits`, `messages`, `notify_settings`, `push`: the files.
//! - `channels`, `webpush`: sending (the Mac banner, phone push, ntfy or a JSON address).
//! - `notify`: Settings' notifications (the view, changes, the test sends).
//! - `reminders`: the phone alert of a one-time reminder from the Chat page (no wait record, no Inbox message).
//! - `routes`: `/api/messages...`, `/api/helper...`, `/api/notify...`, `/api/push...`, a ticket's `POST .../notify`.

pub mod alerts;
pub mod board;
pub mod channels;
pub mod core;
pub mod decide;
pub mod local;
pub mod messages;
pub mod notify;
pub mod notify_settings;
pub mod push;
pub mod reminders;
pub mod routes;
pub mod runner;
pub mod send_alerts;
pub mod settings;
pub mod summary;
pub mod text;
pub mod waits;
pub mod watch;
pub mod webpush;
pub mod wired;

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};

use self::board::HelperBoard;
use self::channels::Sender;
use self::core::HelperCore;
use self::runner::{Emit, HelperRunner, SideFn};
use self::watch::Watcher;
use crate::bus::Bus;
use crate::index::attention::{ticket_attention, with_snooze};

/// How long the alert count waits after a write before it is worked out again (writes come in bursts).
pub const ALERTS_SETTLE: Duration = Duration::from_millis(200);

/// The whole helper: its core, runner and watcher.
pub struct Helper {
    pub core: Arc<HelperCore>,
    pub runner: Arc<HelperRunner>,
    pub watch: Arc<Watcher>,
    pub emit: Emit,
    /// Settings' notifications and phone push (P1b), plugged in by the board.
    pub notify: std::sync::OnceLock<Arc<notify::Notify>>,
}

/// How often things look: the watcher and the core's safety nets, the runner's reminders and wakes.
#[derive(Clone, Copy, Debug)]
pub struct Timing {
    pub watch: Duration,
    pub runner: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Timing { watch: Duration::from_millis(1000), runner: Duration::from_millis(10_000) }
    }
}

impl Helper {
    /// `on_closed`: records just closed.
    pub fn new(root: &Path, board: Arc<dyn HelperBoard>, sender: Arc<dyn Sender>, side: SideFn, bus: Arc<Bus>, on_closed: Option<waits::Closed>) -> Arc<Helper> {
        let now: Arc<dyn Fn() -> f64 + Send + Sync> = Arc::new(ckanban_core::time::now_ms);
        Self::with_clock(root, board, sender, side, bus, on_closed, now)
    }

    pub fn with_clock(root: &Path, board: Arc<dyn HelperBoard>, sender: Arc<dyn Sender>, side: SideFn, bus: Arc<Bus>, on_closed: Option<waits::Closed>, now: Arc<dyn Fn() -> f64 + Send + Sync>) -> Arc<Helper> {
        let b = bus.clone();
        let emit: Emit = Arc::new(move |v: Value| b.emit_json(v));
        let b = bus.clone();
        // The open-alert count: `alerts`, and `unread` for old pages.
        let on_alerts: messages::Unread = Arc::new(move |n| b.emit_json(json!({ "type": "messages.updated", "unread": n, "alerts": n })));
        let core = HelperCore::new(root, board.clone(), sender, now.clone(), Some(on_alerts), on_closed);
        let clock = now.clone();
        let snoozed: runner::SnoozedUntil = Arc::new(move |slug: &str, id: &str| {
            let t = board.ticket(slug, id)?;
            let until = t.get("snooze").and_then(|z| z.get("until")).and_then(Value::as_str)?;
            let now = clock();
            if ckanban_core::time::parse_date(until).is_none_or(|u| u <= now) {
                return None;
            }
            let s = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| board.session(s));
            let list = board.list(slug);
            let host = board.host(slug, id);
            let a = ticket_attention(&list, &t, s.as_ref(), board.running(slug, id), host.as_ref(), &|x| board.running(slug, x), &|| board.schedule_ids(slug));
            with_snooze(&t, s.as_ref(), a, now, host.as_ref()).1.map(|(_, until)| until)
        });
        let runner = HelperRunner::new(core.clone(), side, emit.clone(), snoozed);
        let watch = Watcher::new(core.clone());
        Arc::new(Helper { core, runner, watch, emit, notify: std::sync::OnceLock::new() })
    }

    /// `HelperCore::set_alerts_job`, and the open pages hear it when that changed: one opened right after a start asked
    /// before anybody was known.
    pub fn set_alerts_job(&self, by: Option<Value>, off: Option<String>) {
        if self.core.set_alerts_job(by, off) {
            (self.emit)(json!({ "type": "helper.updated" }));
        }
    }

    /// Follows the board (bus events), takes stock once the board is loaded (`loaded` blocks until then), then
    /// ticks. Returns what stops it.
    pub fn start(self: &Arc<Self>, bus: Arc<Bus>, timing: Timing, loaded: Arc<dyn Fn() + Send + Sync>) -> impl FnOnce() + Send + 'static {
        let w = self.watch.clone();
        let sub = bus.on(move |e| w.on_event(e));
        let counter = self.count_alerts();
        let me = self.clone();
        let task = tokio::spawn(async move {
            let w = me.watch.clone();
            let _ = tokio::task::spawn_blocking(move || {
                loaded();
                w.stock_take();
            })
            .await;
            let runner = me.runner.start(timing.runner);
            let mut t = tokio::time::interval(timing.watch);
            t.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let _keep = Abort(runner);
            let core_busy = Arc::new(std::sync::atomic::AtomicBool::new(false));
            loop {
                t.tick().await;
                let w = me.watch.clone();
                let fire = tokio::task::spawn_blocking(move || w.look()).await.unwrap_or_default();
                // One after another, in the order the tick found them (each claims its record before it sends).
                if !fire.is_empty() {
                    let core = me.core.clone();
                    tokio::spawn(async move {
                        for wait in fire {
                            core.route(wait).await;
                        }
                    });
                }
                for sent in me.watch.went_out() {
                    let core = me.core.clone();
                    tokio::spawn(async move { core.tell_sent(sent).await });
                }
                // One safety-net tick at a time (a slow send must not let the next one send the same digest).
                if !core_busy.swap(true, std::sync::atomic::Ordering::SeqCst) {
                    let (core, busy) = (me.core.clone(), core_busy.clone());
                    tokio::spawn(async move {
                        // Cleared even if the tick panics, so the safety net keeps running.
                        struct Clear(Arc<std::sync::atomic::AtomicBool>);
                        impl Drop for Clear {
                            fn drop(&mut self) {
                                self.0.store(false, std::sync::atomic::Ordering::SeqCst);
                            }
                        }
                        let _clear = Clear(busy);
                        core.tick().await;
                    });
                }
            }
        });
        move || {
            task.abort();
            counter.abort();
            bus.off(sub);
        }
    }

    /// Keeps `messages.updated` in step with the open-alert count: a message or wait record write wakes it, it
    /// waits `ALERTS_SETTLE` so a burst of writes is counted once, works the count out off the runtime and emits only
    /// when the number changed. Once a minute too, for what ends with time alone (a practice alert after a day).
    fn count_alerts(self: &Arc<Self>) -> tokio::task::JoinHandle<()> {
        let core = self.core.clone();
        tokio::spawn(async move {
            loop {
                let c = core.clone();
                let _ = tokio::task::spawn_blocking(move || c.recount_alerts()).await;
                tokio::select! {
                    _ = core.alerts_dirty.notified() => {}
                    _ = tokio::time::sleep(Duration::from_secs(60)) => {}
                }
                tokio::time::sleep(ALERTS_SETTLE).await;
            }
        })
    }
}

struct Abort(tokio::task::JoinHandle<()>);

impl Drop for Abort {
    fn drop(&mut self) {
        self.0.abort();
    }
}
