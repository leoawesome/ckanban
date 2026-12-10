//! Codex's plan usage: the share of each usage window used ("42% of the 5 hour limit, resets 18:30"), kept for
//! `GET /api/providers` (`usage`) and for the reset time of a limit pause.
//!
//! Two sources fill it, and a request only reads what is kept:
//! - every Codex run: Codex sends `account/rateLimits/updated` after each model call (`CodexProvider::start` passes
//!   the run's `rate_limits` events here), free;
//! - a background poll (`watch`): one short `codex app-server` asked `account/read` and `account/rateLimits/read`,
//!   every `POLL_EVERY` when nothing newer came from a run, every `SLOW_EVERY` while Codex is missing, signed out or
//!   signed in with an API key (no plan windows then). Not found costs a few file checks, no process.

use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{Value, json};

/// How often the plan is asked while Codex is signed in and no run reported it meanwhile.
pub const POLL_EVERY: Duration = Duration::from_secs(5 * 60);
/// How often a missing, signed-out or API-key Codex is checked again.
pub const SLOW_EVERY: Duration = Duration::from_secs(30 * 60);
/// The first poll, after the board's own start work (the catalog probes Codex at start too).
const FIRST_POLL: Duration = Duration::from_secs(30);
/// From this share used, a window warns.
pub const WARN_AT: f64 = 80.0;
/// How long one poll may take in all.
const POLL_WAIT: Duration = Duration::from_secs(20);

/// What one poll found.
#[derive(Debug, Clone, PartialEq)]
pub enum Poll {
    /// `codex` isn't on this computer.
    NotFound,
    /// Found but didn't answer (no change to what is kept).
    NoAnswer,
    SignedOut,
    /// Signed in with an API key: no plan windows.
    ApiKey,
    /// Signed in to a plan: `account/rateLimits/read`'s `rateLimits`, and the plan's name.
    Plan { rate_limits: Value, plan: Option<String> },
}

#[derive(Default)]
struct Kept {
    /// Codex's last `rateLimits` (from a run or a poll), when it came and from where.
    rate_limits: Option<Value>,
    plan: Option<String>,
    from: &'static str,
    at_ms: f64,
    /// The last time anything was learned (a run's report or a poll), for the next poll's time.
    seen: Option<Instant>,
    /// The last poll's answer about the account (None before the first).
    state: Option<Poll>,
}

/// The kept plan usage.
#[derive(Default)]
pub struct Meter {
    kept: Mutex<Kept>,
}

impl Meter {
    pub fn new() -> Arc<Meter> {
        Arc::new(Meter::default())
    }

    /// A run's `rate_limits` event (`translate.rs`): kept as the latest answer.
    pub fn note_event(&self, ev: &Value) {
        if ev.get("type").and_then(Value::as_str) != Some("system") || ev.get("subtype").and_then(Value::as_str) != Some("rate_limits") {
            return;
        }
        let Some(rl) = ev.get("rate_limits").filter(|r| r.is_object()) else { return };
        let mut k = self.kept.lock();
        k.plan = rl.get("planType").and_then(Value::as_str).map(str::to_string).or(k.plan.take());
        k.rate_limits = Some(rl.clone());
        k.from = "run";
        k.at_ms = ckanban_core::time::now_ms();
        k.seen = Some(Instant::now());
        // A run that reports plan windows means a signed-in plan, whatever an older poll said.
        k.state = Some(Poll::Plan { rate_limits: Value::Null, plan: None });
    }

    /// A poll's answer.
    pub fn polled(&self, p: Poll) {
        let mut k = self.kept.lock();
        match &p {
            Poll::NoAnswer => {
                k.seen = Some(Instant::now());
                return;
            }
            Poll::Plan { rate_limits, plan } => {
                k.rate_limits = Some(rate_limits.clone());
                k.plan = plan.clone().or_else(|| rate_limits.get("planType").and_then(Value::as_str).map(str::to_string));
                k.from = "poll";
                k.at_ms = ckanban_core::time::now_ms();
            }
            Poll::NotFound | Poll::SignedOut | Poll::ApiKey => k.rate_limits = None,
        }
        k.seen = Some(Instant::now());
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

    /// The usage as `GET /api/providers` serves it (see `shape`); null when Codex is missing, signed out or not asked yet.
    pub fn usage(&self) -> Value {
        let k = self.kept.lock();
        let now = ckanban_core::time::now_ms();
        match (&k.state, &k.rate_limits) {
            (Some(Poll::ApiKey), _) => json!({ "kind": "apiKey", "plan": "API key", "windows": [], "warnAt": WARN_AT, "warn": false, "limitReached": false, "limitType": null, "checkedAt": null, "from": "poll" }),
            (_, Some(rl)) => shape(rl, k.plan.as_deref(), now, k.at_ms, k.from),
            _ => Value::Null,
        }
    }

    /// When the plan's limit resets (ms), from the kept answer (`limit_reset`).
    pub fn limit_reset(&self) -> Option<f64> {
        self.kept.lock().rate_limits.as_ref().and_then(limit_reset)
    }
}

/// A window's name: "5 hour", "weekly", "daily", "90 minute".
pub fn window_label(minutes: u64) -> String {
    match minutes {
        10080 => "weekly".into(),
        1440 => "daily".into(),
        m if m > 0 && m % 60 == 0 => format!("{} hour", m / 60),
        m => format!("{m} minute"),
    }
}

/// Codex's `rateLimits` as served:
/// `{kind:"plan", plan, windows:[{id, label, windowMinutes, usedPercent, resetsAt (ISO|null), warn, full}], warnAt,
/// warn, limitReached, limitType, checkedAt (ISO), from:"run"|"poll"}`. A window whose reset time has passed shows 0%
/// (what Codex would say now).
pub fn shape(rl: &Value, plan: Option<&str>, now_ms: f64, at_ms: f64, from: &str) -> Value {
    let windows: Vec<Value> = ["primary", "secondary"]
        .iter()
        .filter_map(|id| rl.get(*id).filter(|w| w.is_object()).map(|w| (*id, w)))
        .map(|(id, w)| {
            let minutes = w.get("windowDurationMins").and_then(Value::as_u64);
            let reset = w.get("resetsAt").and_then(Value::as_f64).map(|s| s * 1000.0);
            let passed = reset.is_some_and(|r| r <= now_ms);
            let used = if passed { 0.0 } else { w.get("usedPercent").and_then(Value::as_f64).unwrap_or(0.0) };
            json!({
                "id": id,
                "label": minutes.map(window_label),
                "windowMinutes": minutes,
                "usedPercent": used,
                "resetsAt": reset.filter(|_| !passed).map(ckanban_core::time::iso),
                "warn": used >= WARN_AT,
                "full": used >= 100.0,
            })
        })
        .collect();
    let limit_type = rl.get("rateLimitReachedType").and_then(Value::as_str);
    let any = |k: &str| windows.iter().any(|w| w[k] == true);
    json!({
        "kind": "plan",
        "plan": plan,
        "warn": any("warn"),
        "limitReached": any("full") || limit_type.is_some(),
        "limitType": limit_type,
        "windows": windows,
        "warnAt": WARN_AT,
        "checkedAt": ckanban_core::time::iso(at_ms),
        "from": from,
    })
}

/// When a reached limit resets (ms): the latest reset among the full windows; with none full but Codex saying a limit
/// is reached (`rateLimitReachedType`), the most used window's reset; else None.
pub fn limit_reset(rl: &Value) -> Option<f64> {
    let windows: Vec<(f64, f64)> = ["primary", "secondary"]
        .iter()
        .filter_map(|id| rl.get(*id))
        .filter_map(|w| Some((w.get("usedPercent").and_then(Value::as_f64).unwrap_or(0.0), w.get("resetsAt").and_then(Value::as_f64)? * 1000.0)))
        .collect();
    let full = windows.iter().filter(|(p, _)| *p >= 100.0).map(|(_, r)| *r).reduce(f64::max);
    if full.is_some() {
        return full;
    }
    rl.get("rateLimitReachedType").and_then(Value::as_str)?;
    windows.iter().max_by(|a, b| a.0.total_cmp(&b.0)).map(|(_, r)| *r)
}

/// One poll: a short app-server asked `account/read`, then `account/rateLimits/read` when signed in to a plan.
pub async fn poll(bin: &str) -> Poll {
    let Some(program) = super::setup::find(bin) else { return Poll::NotFound };
    let path = super::path_for_runs(&std::env::var("PATH").unwrap_or_default());
    let asked = tokio::time::timeout(POLL_WAIT, super::setup::ask_each(&program, &path, &["account/read", "account/rateLimits/read"])).await;
    let Ok(Some(answers)) = asked else { return Poll::NoAnswer };
    let account = answers.first().cloned().unwrap_or(Value::Null);
    let (signed_in, plan) = super::setup::account_of(&account);
    if !signed_in {
        return Poll::SignedOut;
    }
    if account.pointer("/account/type").and_then(Value::as_str) == Some("apiKey") {
        return Poll::ApiKey;
    }
    match answers.get(1).and_then(|r| r.get("rateLimits")).filter(|r| r.is_object()) {
        Some(rl) => Poll::Plan { rate_limits: rl.clone(), plan },
        None => Poll::NoAnswer,
    }
}

/// Keeps `meter` fresh in the background for as long as the board runs (on a tokio runtime; off every request path).
pub fn watch(meter: Arc<Meter>, bin: String) {
    tokio::spawn(async move {
        tokio::time::sleep(FIRST_POLL).await;
        loop {
            let wait = meter.next_poll_in();
            if !wait.is_zero() {
                tokio::time::sleep(wait).await;
                continue;
            }
            let p = poll(&bin).await;
            meter.polled(p);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rl(p: f64, s: f64, reached: Option<&str>) -> Value {
        json!({ "limitId": "codex", "primary": { "usedPercent": p, "windowDurationMins": 300, "resetsAt": 4_000_000_000u64 }, "secondary": { "usedPercent": s, "windowDurationMins": 10080, "resetsAt": 4_100_000_000u64 }, "planType": "team", "rateLimitReachedType": reached })
    }

    #[test]
    fn serves_each_window_with_its_name_reset_and_warning() {
        let v = shape(&rl(42.0, 85.0, None), Some("team"), 1_000.0, 1_000.0, "poll");
        assert_eq!(v["kind"], "plan");
        assert_eq!(v["plan"], "team");
        assert_eq!(v["windows"][0]["label"], "5 hour");
        assert_eq!(v["windows"][0]["usedPercent"], 42.0);
        assert_eq!(v["windows"][0]["warn"], false);
        assert_eq!(v["windows"][0]["resetsAt"], ckanban_core::time::iso(4_000_000_000_000.0));
        assert_eq!(v["windows"][1]["label"], "weekly");
        assert_eq!(v["windows"][1]["warn"], true);
        assert_eq!(v["warn"], true);
        assert_eq!(v["limitReached"], false);
        // A reset in the past: the window starts again at 0%.
        let old = shape(&rl(90.0, 10.0, None), None, 4_050_000_000_000.0, 0.0, "run");
        assert_eq!(old["windows"][0]["usedPercent"], 0.0);
        assert_eq!(old["windows"][0]["resetsAt"], Value::Null);
        assert_eq!(old["warn"], false);
    }

    #[test]
    fn a_limit_resets_with_the_full_window_or_the_most_used_one() {
        assert_eq!(limit_reset(&rl(100.0, 40.0, None)), Some(4_000_000_000_000.0));
        assert_eq!(limit_reset(&rl(100.0, 100.0, None)), Some(4_100_000_000_000.0));
        assert_eq!(limit_reset(&rl(30.0, 99.5, Some("rate_limit_reached"))), Some(4_100_000_000_000.0));
        assert_eq!(limit_reset(&rl(30.0, 40.0, None)), None);
    }

    #[test]
    fn runs_and_polls_fill_the_meter() {
        let m = Meter::default();
        assert_eq!(m.usage(), Value::Null);
        assert_eq!(m.next_poll_in(), Duration::ZERO);
        m.note_event(&json!({ "type": "system", "subtype": "rate_limits", "rate_limits": rl(42.0, 1.0, None) }));
        assert_eq!(m.usage()["windows"][0]["usedPercent"], 42.0);
        assert_eq!(m.usage()["from"], "run");
        assert!(m.next_poll_in() > POLL_EVERY - Duration::from_secs(5));
        m.polled(Poll::SignedOut);
        assert_eq!(m.usage(), Value::Null);
        assert!(m.next_poll_in() > SLOW_EVERY - Duration::from_secs(5));
        m.polled(Poll::ApiKey);
        assert_eq!(m.usage()["kind"], "apiKey");
        m.polled(Poll::Plan { rate_limits: rl(100.0, 1.0, Some("rate_limit_reached")), plan: Some("plus".into()) });
        assert_eq!(m.usage()["plan"], "plus");
        assert_eq!(m.usage()["limitReached"], true);
        assert_eq!(m.limit_reset(), Some(4_000_000_000_000.0));
        m.polled(Poll::NoAnswer);
        assert_eq!(m.usage()["from"], "poll");
    }
}
