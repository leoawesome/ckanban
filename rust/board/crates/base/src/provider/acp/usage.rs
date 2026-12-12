//! An ACP agent's plan usage: the share of each usage window used ("21% of the weekly limit, resets 17 Dec"), kept for
//! `GET /api/providers` (`usage`) in the shape Codex's meter serves (`provider/codex/usage.rs`).
//!
//! A dialect with a meter names the command that prints it (`Dialect::usage_args`: `agy usage --json`,
//! `grok usage --json`) and reads its answer (`Dialect::read_usage`). A background poll (`watch`) runs that command
//! once at start (so Settings shows it), then every `POLL_EVERY` while it answers with a plan, every `SLOW_EVERY` when
//! it fails, is signed out or the agent is missing (no process then, a few file checks), but only while the usage is
//! wanted: a run on this AI went on, or someone looked at the usage (the usage popover, Settings), within `WANTED_FOR`
//! (`Meter::want`, `Meter::touch`). A board with no such tickets doesn't start `grok usage` every few minutes. A run
//! that hits the account's limit asks for one poll now (`Meter::refresh`, at most once per `REFRESH_GAP`). A request
//! only reads what is kept.

use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::Notify;

use super::Dialect;
use super::dialect::probe_output;

/// How often the plan is asked while the agent answers with one.
pub const POLL_EVERY: Duration = Duration::from_secs(5 * 60);
/// How often a missing, signed-out or failing agent is asked again.
pub const SLOW_EVERY: Duration = Duration::from_secs(30 * 60);
/// The first poll, after the board's own start work (the catalog probes every AI at start too).
const FIRST_POLL: Duration = Duration::from_secs(30);
/// From this share used, a window warns (as Codex's).
pub const WARN_AT: f64 = super::super::codex::usage::WARN_AT;
/// How long one usage command may take: `grok usage --json` takes 7 to 13 seconds, and over 30 on a busy Mac when it
/// first starts Grok's background service. It runs in the background, so a long wait costs nothing.
const POLL_WAIT: Duration = Duration::from_secs(90);
/// A limit asks for a poll at most this often (several runs can stop at the same limit).
pub const REFRESH_GAP: Duration = Duration::from_secs(60);
/// How long a run on this AI, or a look at its usage, keeps the polls going.
pub const WANTED_FOR: Duration = Duration::from_secs(60 * 60);

/// One usage window as the agent reports it.
#[derive(Debug, Clone, PartialEq)]
pub struct Window {
    pub id: String,
    /// "weekly", "monthly", "Gemini Models weekly".
    pub label: String,
    /// Known only for fixed lengths (a week, a day); a month has none.
    pub window_minutes: Option<u64>,
    pub used_percent: f64,
    pub resets_at_ms: Option<f64>,
}

/// What one poll found.
#[derive(Debug, Clone, PartialEq)]
pub enum Poll {
    /// The agent isn't on this computer.
    NotFound,
    /// It didn't answer, or not with usage (what is kept stays).
    NoAnswer,
    SignedOut,
    /// Its plan's windows, and the plan's name when it gives one.
    Plan { plan: Option<String>, windows: Vec<Window> },
}

#[derive(Default)]
struct Kept {
    plan: Option<String>,
    windows: Option<Vec<Window>>,
    at_ms: f64,
    /// The last poll, for the next poll's time.
    seen: Option<Instant>,
    /// The last poll's answer (None before the first).
    state: Option<Poll>,
    /// The last limit's ask for a poll.
    refreshed: Option<Instant>,
    /// The last run on this AI or look at its usage (`want`, `touch`).
    wanted: Option<Instant>,
}

/// The kept plan usage, and the bell a limit rings for a poll now.
#[derive(Default)]
pub struct Meter {
    kept: Mutex<Kept>,
    wake: Notify,
}

impl Meter {
    pub fn new() -> Arc<Meter> {
        Arc::new(Meter::default())
    }

    /// A poll's answer.
    pub fn polled(&self, p: Poll) {
        let mut k = self.kept.lock();
        k.seen = Some(Instant::now());
        match &p {
            // Kept as it was; asked again slowly.
            Poll::NoAnswer => {}
            Poll::Plan { plan, windows } => {
                k.plan = plan.clone();
                k.windows = Some(windows.clone());
                k.at_ms = ckanban_core::time::now_ms();
            }
            Poll::NotFound | Poll::SignedOut => {
                k.plan = None;
                k.windows = None;
            }
        }
        k.state = Some(p);
    }

    /// How long until the next poll.
    pub fn next_poll_in(&self) -> Duration {
        let k = self.kept.lock();
        let Some(seen) = k.seen else { return Duration::ZERO };
        let every = match k.state {
            Some(Poll::Plan { .. }) | None => POLL_EVERY,
            _ => SLOW_EVERY,
        };
        every.saturating_sub(seen.elapsed())
    }

    /// A run on this AI goes on: the polls keep going for `WANTED_FOR` (no poll now).
    pub fn touch(&self) {
        self.kept.lock().wanted = Some(Instant::now());
    }

    /// Someone looks at the usage, or a run on this AI starts: as `touch`, and a poll now when the kept answer is older
    /// than `POLL_EVERY` (the polls stopped while nobody wanted them). True when it asked for one.
    pub fn want(&self) -> bool {
        let stale = {
            let mut k = self.kept.lock();
            k.wanted = Some(Instant::now());
            // Before the first poll, the start's own poll comes soon anyway.
            k.seen.is_some_and(|s| s.elapsed() >= POLL_EVERY)
        };
        if stale {
            self.wake.notify_one();
        }
        stale
    }

    /// A run or a look within `WANTED_FOR`.
    pub fn wanted(&self) -> bool {
        self.kept.lock().wanted.is_some_and(|w| w.elapsed() < WANTED_FOR)
    }

    /// A run hit the account's limit: poll once now, unless a limit asked within `REFRESH_GAP`. True when it asked.
    pub fn refresh(&self) -> bool {
        {
            let mut k = self.kept.lock();
            if k.refreshed.is_some_and(|t| t.elapsed() < REFRESH_GAP) {
                return false;
            }
            k.refreshed = Some(Instant::now());
        }
        // A permit is kept when the watch isn't waiting yet, so the ask is never lost.
        self.wake.notify_one();
        true
    }

    /// The usage as `GET /api/providers` serves it (see `shape`); null when the agent is missing, signed out or not
    /// asked yet.
    pub fn usage(&self) -> Value {
        let k = self.kept.lock();
        match &k.windows {
            Some(w) => shape(w, k.plan.as_deref(), ckanban_core::time::now_ms(), k.at_ms),
            None => Value::Null,
        }
    }

    /// When a reached limit resets (ms): the latest reset among the full windows; None when none is full.
    pub fn limit_reset(&self) -> Option<f64> {
        let now = ckanban_core::time::now_ms();
        let k = self.kept.lock();
        k.windows.as_ref()?.iter().filter(|w| w.used_percent >= 100.0).filter_map(|w| w.resets_at_ms).filter(|r| *r > now).reduce(f64::max)
    }
}

/// The windows as served, as Codex's meter:
/// `{kind:"plan", plan, windows:[{id, label, windowMinutes, usedPercent, resetsAt (ISO|null), warn, full}], warnAt,
/// warn, limitReached, limitType:null, checkedAt (ISO), from:"poll"}`. A window whose reset time has passed shows 0%.
pub fn shape(windows: &[Window], plan: Option<&str>, now_ms: f64, at_ms: f64) -> Value {
    let windows: Vec<Value> = windows
        .iter()
        .map(|w| {
            let passed = w.resets_at_ms.is_some_and(|r| r <= now_ms);
            let used = if passed { 0.0 } else { w.used_percent };
            json!({
                "id": w.id,
                "label": w.label,
                "windowMinutes": w.window_minutes,
                "usedPercent": used,
                "resetsAt": w.resets_at_ms.filter(|_| !passed).map(ckanban_core::time::iso),
                "warn": used >= WARN_AT,
                "full": used >= 100.0,
            })
        })
        .collect();
    let any = |k: &str| windows.iter().any(|w| w[k] == true);
    json!({
        "kind": "plan",
        "plan": plan,
        "warn": any("warn"),
        "limitReached": any("full"),
        "limitType": null,
        "windows": windows,
        "warnAt": WARN_AT,
        "checkedAt": ckanban_core::time::iso(at_ms),
        "from": "poll",
    })
}

/// A period word's length in minutes ("weekly" 10080, "daily" 1440); None for a month or a word it doesn't know.
pub fn period_minutes(period: &str) -> Option<u64> {
    match period {
        "weekly" => Some(10080),
        "daily" => Some(1440),
        _ => None,
    }
}

/// A share rounded to two decimals (agy's 0.7892760038 remaining is 21.07% used).
pub fn round2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

/// The JSON object in a command's output (`probe_output` adds stderr after stdout).
pub fn json_in(text: &str) -> Option<Value> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    serde_json::from_str(text.get(start..=end)?).ok()
}

/// Words a usage command prints when it isn't signed in.
pub fn signed_out_words(text: &str) -> bool {
    let l = text.to_lowercase();
    ["sign in", "not logged in", "not signed in", "grok login", "authentication required", "auth token is invalid", "unauthenticated"].iter().any(|w| l.contains(w))
}

/// One poll: the dialect's usage command, read by the dialect.
pub async fn poll(dialect: &dyn Dialect) -> Poll {
    let Some(args) = dialect.usage_args() else { return Poll::NoAnswer };
    let Some(program) = dialect.program() else { return Poll::NotFound };
    let path = super::runner::path_for_runs(&std::env::var("PATH").unwrap_or_default(), &dialect.extra_path());
    match probe_output(&program, &args, &path, POLL_WAIT).await {
        Some(text) => dialect.read_usage(&text),
        None => Poll::NoAnswer,
    }
}

/// Keeps `meter` fresh in the background for as long as the board runs (on a tokio runtime; off every request path).
/// A dialect without a meter starts nothing.
pub fn watch(meter: Arc<Meter>, dialect: Arc<dyn Dialect>) {
    if dialect.usage_args().is_none() {
        return;
    }
    tokio::spawn(async move {
        // The first poll after the start work, or sooner when a limit asks.
        tokio::select! {
            _ = tokio::time::sleep(FIRST_POLL) => {}
            _ = meter.wake.notified() => {}
        }
        loop {
            let p = poll(dialect.as_ref()).await;
            meter.polled(p);
            tokio::select! {
                _ = tokio::time::sleep(meter.next_poll_in()) => {
                    // Time for the next poll, but nobody wants it: wait for a run, a look or a limit.
                    if !meter.wanted() {
                        meter.wake.notified().await;
                    }
                }
                _ = meter.wake.notified() => {}
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn win(used: f64, reset: Option<f64>) -> Window {
        Window { id: "gemini-weekly".into(), label: "weekly".into(), window_minutes: Some(10080), used_percent: used, resets_at_ms: reset }
    }

    #[test]
    fn serves_each_window_in_codex_s_shape() {
        let v = shape(&[win(85.0, Some(4_000_000_000_000.0))], Some("Team"), 1_000.0, 1_000.0);
        assert_eq!(v["kind"], "plan");
        assert_eq!(v["plan"], "Team");
        assert_eq!(v["from"], "poll");
        assert_eq!(v["limitType"], Value::Null);
        assert_eq!(v["windows"][0]["label"], "weekly");
        assert_eq!(v["windows"][0]["windowMinutes"], 10080);
        assert_eq!(v["windows"][0]["usedPercent"], 85.0);
        assert_eq!(v["windows"][0]["resetsAt"], ckanban_core::time::iso(4_000_000_000_000.0));
        assert_eq!(v["warn"], true);
        assert_eq!(v["limitReached"], false);
        // A reset in the past: the window starts again at 0%.
        let old = shape(&[win(100.0, Some(500.0))], None, 1_000.0, 0.0);
        assert_eq!(old["windows"][0]["usedPercent"], 0.0);
        assert_eq!(old["windows"][0]["resetsAt"], Value::Null);
        assert_eq!(old["limitReached"], false);
        assert_eq!(shape(&[win(100.0, None)], None, 1_000.0, 0.0)["limitReached"], true);
    }

    #[test]
    fn polls_fill_and_clear_the_meter_and_set_the_next_poll() {
        let m = Meter::default();
        assert_eq!(m.usage(), Value::Null);
        assert_eq!(m.next_poll_in(), Duration::ZERO);
        let far = ckanban_core::time::now_ms() + 3_600_000.0;
        m.polled(Poll::Plan { plan: None, windows: vec![win(100.0, Some(far))] });
        assert_eq!(m.usage()["windows"][0]["usedPercent"], 100.0);
        assert_eq!(m.limit_reset(), Some(far));
        assert!(m.next_poll_in() > POLL_EVERY - Duration::from_secs(5));
        // A failed poll keeps the answer and asks again slowly.
        m.polled(Poll::NoAnswer);
        assert_eq!(m.usage()["windows"][0]["usedPercent"], 100.0);
        assert!(m.next_poll_in() > SLOW_EVERY - Duration::from_secs(5));
        m.polled(Poll::SignedOut);
        assert_eq!(m.usage(), Value::Null);
        assert_eq!(m.limit_reset(), None);
        assert!(m.next_poll_in() > SLOW_EVERY - Duration::from_secs(5));
    }

    #[test]
    fn polls_go_on_only_while_wanted() {
        use futures_util::FutureExt;
        let m = Meter::default();
        assert!(!m.wanted());
        // Before the first poll: wanted, but the start's poll comes anyway.
        assert!(!m.want());
        assert!(m.wanted());
        m.polled(Poll::Plan { plan: None, windows: vec![] });
        // A fresh answer: no poll now.
        assert!(!m.want());
        assert!(m.wake.notified().now_or_never().is_none());
        // An old one (the polls stopped): a look asks for one now.
        m.kept.lock().seen = Instant::now().checked_sub(POLL_EVERY + Duration::from_secs(1));
        m.kept.lock().wanted = None;
        assert!(!m.wanted());
        m.touch();
        assert!(m.wanted());
        assert!(m.wake.notified().now_or_never().is_none());
        assert!(m.want());
        assert!(m.wake.notified().now_or_never().is_some());
        // A run or a look long ago no longer counts.
        m.kept.lock().wanted = Instant::now().checked_sub(WANTED_FOR + Duration::from_secs(1));
        assert!(!m.wanted());
    }

    #[test]
    fn a_limit_asks_for_one_poll_at_a_time() {
        let m = Meter::default();
        assert!(m.refresh());
        assert!(!m.refresh());
    }

    #[test]
    fn reads_the_json_in_a_command_s_output() {
        assert_eq!(json_in("note\n{\"a\":1}\n\nwarning"), Some(json!({ "a": 1 })));
        assert_eq!(json_in("no json here"), None);
        assert!(signed_out_words("Error: Please sign in first"));
        assert!(!signed_out_words("network unreachable"));
        assert_eq!(round2(100.0 * (1.0 - 0.7892760038375854)), 21.07);
    }
}
