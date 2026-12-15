//! A run that waits for its own AI or Claude account. A schedule that runs on "only B" or on another AI than Claude
//! makes its ticket even when that AI or account can't run now (at its usage limit, not signed in): the ticket waits
//! in Ready with `waitsForAi` (`{provider, account?, why, resetAt?, since}`), `dispatch` leaves it there, and each
//! limit-watcher pass (`ai_waits_tick`, 30 s) starts it once that AI or account can run. It never switches AI or
//! account. Claude on either account is today's rule (no wait here: the accounts switch by themselves).
//!
//! The `accountPin` field (a Claude account id) keeps every run of the ticket on that account: `run_setup` names it,
//! and a run cut off by its limit waits for that account's reset instead of carrying on with another
//! (`accounts.rs`).
//!
//! Cheap: the pass looks only at tickets in the in-memory lists, and asks the AIs' states (kept probe, at most one
//! read per pass) only when a ticket waits.

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{RunLoop, obj};
use super::limit::clock_time;
use crate::index::ticket::Tk;
use crate::provider::choice::AiInfo;
use crate::provider::{CLAUDE, provider_name};
use ckanban_core::claude_accounts::{self as accounts, Accounts};

/// Why an AI or account can't take a run now.
#[derive(Debug, Clone, PartialEq)]
pub struct Blocked {
    /// One plain line for the schedule's History and the card ("Claude B is at its limit until 14:00, the run waits
    /// for it").
    pub why: String,
    /// When its limit resets (epoch ms), when it is at its limit and that is known.
    pub reset: Option<f64>,
    /// At its usage limit (else not signed in or not installed).
    pub limit: bool,
}

/// The ticket's Claude account pin (`accountPin`), if any.
pub fn account_pin(t: &Tk) -> Option<String> {
    t.get("accountPin").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}

/// The words for an AI that isn't ready or is at its limit; None when it can run. `ai` None: the board knows nothing
/// of it (treated as not installed).
pub fn ai_blocked_text(id: &str, ai: Option<&AiInfo>, now: f64) -> Option<Blocked> {
    let name = provider_name(id);
    let Some(ai) = ai else { return Some(Blocked { why: format!("{name} isn't installed on this Mac, the run waits"), reset: None, limit: false }) };
    if !ai.ready {
        let why = ai.why.as_deref().unwrap_or("");
        let what = if why.contains("installed") { "isn't installed on this Mac" } else { "isn't signed in" };
        return Some(Blocked { why: format!("{name} {what}, the run waits"), reset: None, limit: false });
    }
    if ai.at_limit {
        let reset = ai.reset_at.as_deref().map(super::followup::iso_ms).filter(|r| r.is_finite());
        return Some(limit_text(&name, reset, now));
    }
    None
}

fn limit_text(name: &str, reset: Option<f64>, now: f64) -> Blocked {
    let why = match reset.filter(|r| *r > now) {
        Some(r) => format!("{name} is at its limit until {}, the run waits for it", clock_time(r, now)),
        None => format!("{name} is at its limit, the run waits for it"),
    };
    Blocked { why, reset, limit: true }
}

/// Claude account `id` as `Accounts` and the Keychain see it: None when it can run. `signed_in`: asks whether it is
/// signed in (the Keychain), only when it isn't out of usage.
pub fn account_blocked(a: &Accounts, id: &str, now: f64, out_until: Option<f64>, signed_in: impl FnOnce() -> bool) -> Option<Blocked> {
    let name = format!("Claude {}", a.get(id).map(|x| x.name.as_str()).unwrap_or(id));
    let marked = a.out.get(id).copied().filter(|r| *r > now);
    let until = marked.into_iter().chain(out_until).reduce(f64::max);
    if until.is_some() {
        return Some(limit_text(&name, until, now));
    }
    if !signed_in() {
        return Some(Blocked { why: format!("{name} isn't signed in, the run waits"), reset: None, limit: false });
    }
    None
}

impl RunLoop {
    /// Why a run on `provider` (and, for Claude, pinned account `account`) can't start now; None when it can, and
    /// always for Claude on either account (today's switch applies). `infos`: the AIs' states, read once when needed.
    pub fn ai_blocked(&self, provider: &str, account: Option<&str>, infos: &mut Option<Vec<AiInfo>>) -> Option<Blocked> {
        let now = self.now();
        if provider == CLAUDE {
            let id = account?;
            let a = Accounts::load(&self.root);
            return account_blocked(&a, id, now, accounts::full_until(&self.root, id, now), || accounts::signed_in(&self.root, id));
        }
        let list = infos.get_or_insert_with(|| self.ai_infos());
        ai_blocked_text(provider, list.iter().find(|i| i.id == provider), now)
    }

    /// The `waitsForAi` a new ticket gets when its AI or account can't run now (None: it can).
    pub fn wait_for_ai(&self, provider: &str, account: Option<&str>) -> Option<(Value, String)> {
        let b = self.ai_blocked(provider, account, &mut None)?;
        Some((wait_json(provider, account, &b, self.now()), b.why))
    }

    /// One pass over the tickets waiting for their AI or account (`waitsForAi`): those that can run now lose the mark
    /// and the board's dispatch starts them; the others get their words refreshed when they changed.
    pub(super) fn ai_waits_tick(&self) {
        let now = self.now();
        let mut infos: Option<Vec<AiInfo>> = None;
        for slug in self.boards() {
            let marked: Vec<Arc<Tk>> = self.tickets.list(&slug).tickets.iter().filter(|t| waits_for_ai(t)).cloned().collect();
            if marked.is_empty() {
                continue;
            }
            // Only a ticket still in Ready waits: one the user started, moved or finished meanwhile loses the mark.
            let (waiting, moved): (Vec<Arc<Tk>>, Vec<Arc<Tk>>) = marked.into_iter().partition(|t| t.status == "ready");
            for t in moved {
                self.patch_quiet(&slug, &t.id, obj(json!({ "waitsForAi": null })));
            }
            let mut freed = false;
            for t in waiting {
                if self.is_running(&slug, &t.id) {
                    continue;
                }
                let w = t.get("waitsForAi").cloned().unwrap_or(Value::Null);
                let provider = w.get("provider").and_then(Value::as_str).unwrap_or(CLAUDE).to_string();
                let account = w.get("account").and_then(Value::as_str).map(str::to_string);
                let still = self.ai_blocked(&provider, account.as_deref(), &mut infos).filter(|b| {
                    // An AI whose plan meter still says "at its limit" after the reset it named: the reset wins.
                    !(b.limit && account.is_none() && w.get("resetAt").and_then(Value::as_str).map(super::followup::iso_ms).is_some_and(|r| r <= now))
                });
                match still {
                    Some(b) => {
                        if w.get("why").and_then(Value::as_str) != Some(b.why.as_str()) {
                            self.patch_quiet(&slug, &t.id, obj(json!({ "waitsForAi": wait_json(&provider, account.as_deref(), &b, now), "lastActivity": b.why })));
                        }
                    }
                    None => {
                        self.patch_quiet(&slug, &t.id, obj(json!({ "waitsForAi": null, "lastActivity": null })));
                        let who = match account.as_deref() {
                            Some(id) => format!("Claude {}", Accounts::load(&self.root).get(id).map(|a| a.name.clone()).unwrap_or_else(|| id.to_string())),
                            None => provider_name(&provider).to_string(),
                        };
                        self.note(&slug, &t.id, &format!("{who} can run now: the run starts."));
                        freed = true;
                    }
                }
            }
            if freed {
                self.dispatch(&slug);
            }
        }
    }
}

/// The ticket waits for its AI or account (`waitsForAi` set): `dispatch` leaves it.
pub fn waits_for_ai(t: &Tk) -> bool {
    t.get("waitsForAi").is_some_and(Value::is_object)
}

fn wait_json(provider: &str, account: Option<&str>, b: &Blocked, now: f64) -> Value {
    let mut m = Map::new();
    m.insert("provider".into(), json!(provider));
    if let Some(a) = account {
        m.insert("account".into(), json!(a));
    }
    m.insert("why".into(), json!(b.why));
    m.insert("limit".into(), json!(b.limit));
    m.insert("resetAt".into(), b.reset.map(|r| json!(ckanban_core::time::iso(r))).unwrap_or(Value::Null));
    m.insert("since".into(), json!(ckanban_core::time::iso(now)));
    Value::Object(m)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ai(id: &'static str, ready: bool, why: Option<&str>, at_limit: bool, reset: Option<&str>) -> AiInfo {
        AiInfo { id, ready, why: why.map(str::to_string), at_limit, reset_at: reset.map(str::to_string), models: vec![] }
    }

    #[test]
    fn another_ai_that_cannot_run_says_why_in_plain_words() {
        let now = 0.0;
        assert_eq!(ai_blocked_text("codex", Some(&ai("codex", true, None, false, None)), now), None);
        assert_eq!(ai_blocked_text("codex", Some(&ai("codex", false, Some("Codex isn't signed in."), false, None)), now).unwrap().why, "Codex isn't signed in, the run waits");
        assert_eq!(ai_blocked_text("gemini", Some(&ai("gemini", false, Some("Gemini isn't installed on this Mac."), false, None)), now).unwrap().why, "Gemini isn't installed on this Mac, the run waits");
        let b = ai_blocked_text("codex", Some(&ai("codex", true, None, true, None)), now).unwrap();
        assert_eq!((b.why.as_str(), b.limit), ("Codex is at its limit, the run waits for it", true));
        let b = ai_blocked_text("codex", Some(&ai("codex", true, None, true, Some("2030-01-01T14:00:00.000Z"))), ckanban_core::time::now_ms()).unwrap();
        assert!(b.why.starts_with("Codex is at its limit until "), "{}", b.why);
        assert!(b.why.ends_with(", the run waits for it"), "{}", b.why);
    }

    #[test]
    fn a_pinned_account_out_of_usage_or_signed_out_waits() {
        let a = Accounts::from_json(&json!({ "accounts": [{ "id": "default", "name": "A" }, { "id": "b", "name": "B" }], "out": { "b": 5.0e15 } }));
        let now = ckanban_core::time::now_ms();
        let b = account_blocked(&a, "b", now, None, || true).unwrap();
        assert!(b.why.starts_with("Claude B is at its limit until "), "{}", b.why);
        assert!(b.limit);
        assert_eq!(account_blocked(&a, "default", now, None, || true), None);
        assert_eq!(account_blocked(&a, "default", now, None, || false).unwrap().why, "Claude A isn't signed in, the run waits");
        // Saved usage numbers that say it is full count too.
        assert!(account_blocked(&a, "default", now, Some(now + 3_600_000.0), || true).unwrap().limit);
    }
}
