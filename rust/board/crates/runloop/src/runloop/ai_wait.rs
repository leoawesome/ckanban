//! Scheduled and Ready tickets waiting for their AI. Old account pins are ignored.
//!
//! Cheap: the pass looks only at tickets in the in-memory lists, and asks the AIs' states (kept probe, at most one
//! read per pass) only when a ticket waits.

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{RunLoop, obj};
use super::limit::clock_time;
use crate::index::desk;
use crate::index::ticket::Tk;
use crate::provider::choice::AiInfo;
use crate::provider::{CLAUDE, provider_name};

/// Why an AI can't take a run now.
#[derive(Debug, Clone, PartialEq)]
pub struct Blocked {
    /// One plain line for the schedule's History and the card ("Claude is at its limit until 14:00, the run waits
    /// for it").
    pub why: String,
    /// When its limit resets (epoch ms), when it is at its limit and that is known.
    pub reset: Option<f64>,
    /// At its usage limit (else not signed in or not installed).
    pub limit: bool,
}

/// The words for an AI that isn't ready or is at its limit; None when it can run. `ai` None: the board knows nothing
/// of it (treated as not installed).
pub fn ai_blocked_text(id: &str, ai: Option<&AiInfo>, now: f64) -> Option<Blocked> {
    let name = provider_name(id);
    if crate::provider::in_use::removed(id) {
        return Some(Blocked { why: format!("{} Switch this ticket to another teammate", crate::provider::in_use::gone_words(id)), reset: None, limit: false });
    }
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

impl RunLoop {
    pub fn ai_blocked(&self, provider: &str, infos: &mut Option<Vec<AiInfo>>) -> Option<Blocked> {
        let now = self.now();
        let list = infos.get_or_insert_with(|| self.ai_infos());
        ai_blocked_text(provider, list.iter().find(|i| i.id == provider), now)
    }

    /// The `waitsForAi` a new ticket gets when its AI can't run now (None: it can).
    pub fn wait_for_ai(&self, provider: &str) -> Option<(Value, String)> {
        let b = self.ai_blocked(provider, &mut None)?;
        Some((wait_json(provider, &b, self.now()), b.why))
    }

    /// One pass over the tickets waiting for their AI (`waitsForAi`): those that can run now lose the mark
    /// and the board's dispatch starts them; the others get their words refreshed when they changed.
    pub(super) fn ai_waits_tick(&self) {
        let now = self.now();
        let mut infos: Option<Vec<AiInfo>> = None;
        let mut signed_in = None;
        for slug in self.boards() {
            let marked: Vec<Arc<Tk>> = self.tickets.list(&slug).tickets.iter().filter(|t| waits_for_ai(t)).cloned().collect();
            if marked.is_empty() {
                continue;
            }
            // Only a ticket still in Ready waits: one the user started, moved or finished meanwhile loses the mark.
            let (waiting, moved): (Vec<Arc<Tk>>, Vec<Arc<Tk>>) = marked.into_iter().partition(|t| t.status == "ready");
            for t in moved {
                // Its start tries the online copy right now and may go back to waiting (`online_wait`).
                if desk::waits_for_online(&t.json) && self.is_running(&slug, &t.id) {
                    continue;
                }
                self.patch_quiet(&slug, &t.id, obj(json!({ "waitsForAi": null })));
            }
            let mut freed = false;
            for t in waiting {
                if self.is_running(&slug, &t.id) {
                    continue;
                }
                if desk::waits_for_online(&t.json) {
                    self.online_wait_tick(&slug, &t);
                    continue;
                }
                let w = t.get("waitsForAi").cloned().unwrap_or(Value::Null);
                let provider = w.get("provider").and_then(Value::as_str).unwrap_or(CLAUDE).to_string();
                // A time the user picked (`POST desk/wait`): it waits till then and then starts, whatever the meters say.
                let picked = w.get("userSet").and_then(Value::as_bool).unwrap_or(false).then(|| w.get("resetAt").and_then(Value::as_str).map(super::followup::iso_ms)).flatten();
                if picked.is_some_and(|r| r > now) {
                    continue;
                }
                // The time the user picked came: it starts now, whatever the meters say (`dispatch` would wait again).
                if picked.is_some() {
                    if self.folder_busy(&slug, &t) || self.restart_pending() || self.shutting_down() {
                        continue;
                    }
                    self.patch_quiet(&slug, &t.id, obj(json!({ "waitsForAi": null, "lastActivity": null })));
                    self.note(&slug, &t.id, "The time you picked came: the run starts.");
                    self.start(&slug, &t.id, None, None);
                    continue;
                }
                // Unknown is enough to try a new run, but cannot end a sign-in or installation wait.
                // A desk that had nobody can use any AI that is now signed in.
                if w.get("limit") == Some(&Value::Bool(false)) {
                    let confirmed = signed_in.get_or_insert_with(|| {
                        let setups = self.catalog.get().and_then(|c| c.kept()).unwrap_or_default();
                        confirmed_sign_ins(&setups)
                    });
                    let nobody = w.get("nobody") == Some(&Value::Bool(true));
                    if !confirmed.iter().any(|id| nobody || *id == provider) {
                        continue;
                    }
                }
                // A desk that waited to start (`start_wait`): the same check says when it can.
                if w.get("desk") == Some(&Value::Bool(true)) {
                    match self.start_wait(&slug, &t) {
                        Some(n) => {
                            if n.get("why") != w.get("why") {
                                let why = n.get("why").cloned().unwrap_or(Value::Null);
                                self.patch_quiet(&slug, &t.id, obj(json!({ "waitsForAi": n, "lastActivity": why })));
                            }
                        }
                        None => {
                            let mut free = obj(json!({ "waitsForAi": null, "lastActivity": null }));
                            // Made while no AI was signed in, on a board without a teammate: the AI that is there now.
                            let profile = self.profile(&slug);
                            if self.tickets.picked_provider(&slug, &t, profile.as_ref()).is_none()
                                && let Some(ai) = self.tickets.ai_before_setup(&slug, profile.as_ref())
                            {
                                free.insert("provider".into(), Value::from(ai));
                            }
                            self.patch_quiet(&slug, &t.id, free);
                            self.note(&slug, &t.id, "Its teammate can work now: the run starts.");
                            freed = true;
                        }
                    }
                    continue;
                }
                let still = self.ai_blocked(&provider, &mut infos).filter(|b| {
                    // An AI whose plan meter still says "at its limit" after the reset it named: the reset wins.
                    !(b.limit && w.get("resetAt").and_then(Value::as_str).map(super::followup::iso_ms).is_some_and(|r| r <= now))
                });
                match still {
                    Some(b) => {
                        if w.get("why").and_then(Value::as_str) != Some(b.why.as_str()) {
                            self.patch_quiet(&slug, &t.id, obj(json!({ "waitsForAi": wait_json(&provider, &b, now), "lastActivity": b.why })));
                        }
                    }
                    None => {
                        self.patch_quiet(&slug, &t.id, obj(json!({ "waitsForAi": null, "lastActivity": null })));
                        let who = provider_name(&provider);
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

impl RunLoop {
    /// `dispatch` asks inside the board's choice.
    pub(super) fn start_wait(&self, slug: &str, t: &Tk) -> Option<Value> {
        let ais = self.ai_infos_kept()?;
        let seat = self.seat_of(slug, t);
        let now = self.now();
        let (b, nobody) = if !ais.iter().any(|i| i.ready) {
            (Blocked { why: "No AI is signed in on this Mac: the ticket starts once one is".into(), reset: None, limit: false }, true)
        } else {
            let b = self.cant_work(&seat, &ais, now).filter(|b| b.limit)?;
            (Blocked { why: format!("{}, the run waits for it", b.why), ..b }, false)
        };
        let mut w = wait_json(seat.ai, &b, now);
        w["desk"] = Value::Bool(true);
        if nobody {
            w["nobody"] = Value::Bool(true);
        }
        Some(w)
    }
}

fn confirmed_sign_ins(setups: &[Value]) -> Vec<&'static str> {
    crate::provider::PROVIDER_IDS.iter().copied().filter(|id| {
        setups.iter().any(|e| e["id"] == *id && e["installed"] == true && e["signedIn"] == true) && !crate::provider::in_use::removed(id)
    }).collect()
}

/// The ticket waits for its AI (`waitsForAi` set): `dispatch` leaves it.
pub fn waits_for_ai(t: &Tk) -> bool {
    t.get("waitsForAi").is_some_and(Value::is_object)
}

fn wait_json(provider: &str, b: &Blocked, now: f64) -> Value {
    let mut m = Map::new();
    m.insert("provider".into(), json!(provider));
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
    fn only_an_installed_ai_with_a_positive_answer_can_end_a_sign_in_wait() {
        let entry = |id: &str, installed: bool, signed: Value| json!({ "id": id, "installed": installed, "signedIn": signed });
        let unknown = entry("codex", true, Value::Null);
        assert!(super::super::handoff::setup_state("codex", Some(&unknown)).0);
        assert_eq!(confirmed_sign_ins(&[unknown, entry("claude", true, json!(false)), entry("gemini", false, json!(true)), entry("grok", true, json!(true))]), ["grok"]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_missing_probe_cannot_clear_a_sign_in_wait() {
        use super::super::test_board::{board, ticket};
        let b = board();
        let wait = json!({ "provider": "codex", "why": "Waiting for sign-in", "limit": false });
        let id = ticket(&b, "Ferns", json!({ "status": "ready", "waitsForAi": wait }));
        b.runs.ai_waits_tick();
        assert_eq!(b.runs.get("b", &id).unwrap().get("waitsForAi"), Some(&wait));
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

}
