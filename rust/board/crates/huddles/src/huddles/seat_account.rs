//! A helper seat's Claude account in a huddle: the teammate's pick (`account`, kept in `savedAi.account` when the
//! seat joins) and what happens when that account can't run. Plain functions over the participant and a snapshot of
//! the accounts (`Acct`); `seats.rs` applies them after `seat_ai::decide` picked Claude, before every helper run.
//!
//! - No pick, one account, or an account removed since: the run uses the account the board's other runs use (as
//!   before this choice existed).
//! - The picked account has usage left and is signed in: the run uses it.
//! - It is out of usage or signed out (the same rule as a hand-picked AI, `seat_ai`): it waits only when the account
//!   is back within 30 minutes and the huddle has something else going on; otherwise the seat moves to another
//!   account with usage left at once and stays there for the rest of the huddle (`acctFallback` on the participant),
//!   with exactly one note. A wait uses the seat's `aiState` ("waiting", with `account`), so the AI's hold, timer and
//!   status rules apply unchanged.
//! - No other account can run: the account the board's other runs use; when every account is out, Claude itself is
//!   at its limit and `seat_ai` already paused the seat or moved it to another AI before this is asked.

use serde_json::{Value, json};

use super::model::{Obj, opt_s};
use super::seat_ai::{MIN_RECHECK_MS, WAIT_MAX_MS};

/// One Claude account as the seat sees it now.
#[derive(Debug, Clone, PartialEq)]
pub struct Acct {
    pub id: String,
    /// "A", "B"...
    pub name: String,
    /// Out of usage until then (ms); None: it has usage left.
    pub out_until: Option<f64>,
    pub signed_in: bool,
}

impl Acct {
    pub fn usable(&self) -> bool {
        self.out_until.is_none() && self.signed_in
    }
}

/// What the account step does.
#[derive(Debug, Clone, PartialEq)]
pub enum AStep {
    /// Run on this account (None: the one the board's other runs use).
    Run(Option<String>),
    /// Wait for the picked account until then (ms).
    Wait(f64),
}

#[derive(Debug, Clone, PartialEq)]
pub struct ADecision {
    pub step: AStep,
    /// The seat's `aiState` while it waits.
    pub wait_state: Option<Value>,
    /// The seat's `acctFallback` to write (Some: it moved, or moved again); None: leave it as it is.
    pub fallback: Option<Value>,
    pub note: Option<String>,
    /// "@reviewer: Claude account B can run again. Back on account B.": after a wait.
    pub back: Option<String>,
    /// The seat waited for its account (its `aiState` was that wait): an AI-level "can run again" line is not true.
    pub was_waiting: bool,
}

fn text<'a>(o: &'a Obj, k: &str) -> Option<&'a str> {
    o.get(k).and_then(Value::as_str).map(str::trim).filter(|x| !x.is_empty())
}

/// The account the seat's teammate picked (`savedAi.account`).
pub fn saved_account(p: &Obj) -> Option<&str> {
    p.get("savedAi").and_then(Value::as_object).and_then(|s| text(s, "account"))
}

/// "Claude account B hit its usage limit" / "Claude account B isn't signed in".
fn why(a: &Acct) -> String {
    if a.out_until.is_some() { format!("Claude account {} hit its usage limit", a.name) } else { format!("Claude account {} isn't signed in", a.name) }
}

/// The seat's account now. `list`: every account, in the user's order; `stalled`: nothing else in the huddle is going
/// on (a wait would stall it); `clock`: "14:20" for a time.
pub fn decide(p: &Obj, list: &[Acct], now: f64, stalled: bool, clock: &dyn Fn(f64) -> String) -> ADecision {
    let handle = opt_s(p, "handle").unwrap_or("");
    let st = p.get("aiState").and_then(Value::as_object);
    let was_waiting = st.is_some_and(|s| text(s, "state") == Some("waiting") && text(s, "account").is_some());
    let plain = |step: AStep| ADecision { step, wait_state: None, fallback: None, note: None, back: None, was_waiting };
    let get = |id: &str| list.iter().find(|a| a.id == id);
    let Some(saved) = saved_account(p).filter(|_| list.len() >= 2).and_then(get) else { return plain(AStep::Run(None)) };
    let other = || list.iter().find(|a| a.id != saved.id && a.usable());
    // Moved for the rest of the huddle: stays off the picked account; on another one if the one it moved to can't run.
    if let Some(to) = p.get("acctFallback").and_then(Value::as_object).and_then(|f| text(f, "to")) {
        if get(to).is_some_and(Acct::usable) {
            return plain(AStep::Run(Some(to.to_string())));
        }
        return match other() {
            Some(o) => {
                let mut f = p.get("acctFallback").and_then(Value::as_object).cloned().unwrap_or_default();
                f.insert("to".into(), Value::from(o.id.clone()));
                f.insert("toName".into(), Value::from(o.name.clone()));
                ADecision { fallback: Some(Value::Object(f)), ..plain(AStep::Run(Some(o.id.clone()))) }
            }
            None => plain(AStep::Run(None)),
        };
    }
    if saved.usable() {
        let back = was_waiting.then(|| format!("@{handle}: Claude account {0} can run again. Back on account {0}.", saved.name));
        return ADecision { back, ..plain(AStep::Run(Some(saved.id.clone()))) };
    }
    let reason = why(saved);
    // This reason's wait note is out and no run has worked since (`aiHeld`): a retry that ends the same way says
    // nothing new.
    let told = text(p, "aiHeld") == Some(reason.as_str());
    let since = st.filter(|_| was_waiting).and_then(|s| text(s, "since")).map(str::to_string).unwrap_or_else(|| ckanban_core::time::iso(now));
    if let Some(r) = saved.out_until.filter(|r| *r - now <= WAIT_MAX_MS)
        && !stalled
    {
        let until = if r > now { r } else { now + MIN_RECHECK_MS };
        let note = (!was_waiting && !told).then(|| {
            format!(
                "@{handle}: {reason}. Waiting for it until {} (you picked account {} for @{handle}); if nothing else is going on meanwhile, it carries on with another account.",
                clock(until),
                saved.name
            )
        });
        let state = json!({
            "state": "waiting", "since": since, "until": ckanban_core::time::iso(until), "reason": reason, "from": "claude", "to": null, "account": saved.id,
        });
        return ADecision { step: AStep::Wait(until), wait_state: Some(state), fallback: None, note, back: None, was_waiting };
    }
    match other() {
        Some(o) => {
            let note = format!("@{handle}: {reason}. On account {} for the rest of this huddle.", o.name);
            let f = json!({ "from": saved.id, "to": o.id, "toName": o.name, "reason": reason, "since": ckanban_core::time::iso(now) });
            ADecision { step: AStep::Run(Some(o.id.clone())), wait_state: None, fallback: Some(f), note: Some(note), back: None, was_waiting }
        }
        None => plain(AStep::Run(None)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: f64 = 1_800_000_000_000.0;

    fn clock(at: f64) -> String {
        format!("+{}m", ((at - NOW) / 60_000.0).round())
    }

    fn acct(id: &str, name: &str, out: Option<f64>, signed_in: bool) -> Acct {
        Acct { id: id.into(), name: name.into(), out_until: out, signed_in }
    }

    fn seat(account: Option<&str>, extra: Value) -> Obj {
        let mut p = json!({ "handle": "reviewer", "kind": "agent", "savedAi": { "provider": "claude", "model": null, "effort": null, "picked": false, "from": "teammate", "account": account } })
            .as_object()
            .cloned()
            .unwrap();
        p.extend(extra.as_object().cloned().unwrap());
        p
    }

    fn both(b_out: Option<f64>) -> Vec<Acct> {
        vec![acct("default", "A", None, true), acct("b", "B", b_out, true)]
    }

    #[test]
    fn no_pick_or_one_account_uses_the_boards_account() {
        assert_eq!(decide(&seat(None, json!({})), &both(None), NOW, false, &clock).step, AStep::Run(None));
        assert_eq!(decide(&seat(Some("b"), json!({})), &both(None)[..1], NOW, false, &clock).step, AStep::Run(None));
        // An account removed since.
        assert_eq!(decide(&seat(Some("c"), json!({})), &both(None), NOW, false, &clock).step, AStep::Run(None));
    }

    #[test]
    fn the_picked_account_runs_when_it_can() {
        let d = decide(&seat(Some("b"), json!({})), &both(None), NOW, false, &clock);
        assert_eq!((d.step, d.note, d.fallback), (AStep::Run(Some("b".into())), None, None));
    }

    #[test]
    fn out_for_long_moves_to_the_other_account_with_one_note_and_stays() {
        let d = decide(&seat(Some("b"), json!({})), &both(Some(NOW + 3.0 * 3_600_000.0)), NOW, false, &clock);
        assert_eq!(d.step, AStep::Run(Some("default".into())));
        assert_eq!(d.note.as_deref(), Some("@reviewer: Claude account B hit its usage limit. On account A for the rest of this huddle."));
        let f = d.fallback.unwrap();
        assert_eq!((f["from"].as_str(), f["to"].as_str()), (Some("b"), Some("default")));
        // Next run, B back: it stays on A, no new note.
        let d = decide(&seat(Some("b"), json!({ "acctFallback": f })), &both(None), NOW, false, &clock);
        assert_eq!((d.step, d.note, d.fallback), (AStep::Run(Some("default".into())), None, None));
    }

    #[test]
    fn signed_out_moves_at_once() {
        let list = vec![acct("default", "A", None, true), acct("b", "B", None, false)];
        let d = decide(&seat(Some("b"), json!({})), &list, NOW, false, &clock);
        assert_eq!(d.step, AStep::Run(Some("default".into())));
        assert_eq!(d.note.as_deref(), Some("@reviewer: Claude account B isn't signed in. On account A for the rest of this huddle."));
    }

    #[test]
    fn back_within_30_minutes_waits_then_goes_back_with_one_line() {
        let until = NOW + 10.0 * 60_000.0;
        let d = decide(&seat(Some("b"), json!({})), &both(Some(until)), NOW, false, &clock);
        assert_eq!(d.step, AStep::Wait(until));
        assert_eq!(
            d.note.as_deref(),
            Some("@reviewer: Claude account B hit its usage limit. Waiting for it until +10m (you picked account B for @reviewer); if nothing else is going on meanwhile, it carries on with another account.")
        );
        let st = d.wait_state.unwrap();
        assert_eq!((st["state"].as_str(), st["account"].as_str()), (Some("waiting"), Some("b")));
        // Asked again while still out: no second note.
        let waiting = seat(Some("b"), json!({ "aiState": st.clone(), "aiHeld": "Claude account B hit its usage limit" }));
        let d = decide(&waiting, &both(Some(until)), NOW + 60_000.0, false, &clock);
        assert!(matches!(d.step, AStep::Wait(_)) && d.note.is_none());
        // B is back: on B, with the "can run again" line.
        let d = decide(&waiting, &both(None), until, false, &clock);
        assert_eq!(d.step, AStep::Run(Some("b".into())));
        assert_eq!(d.back.as_deref(), Some("@reviewer: Claude account B can run again. Back on account B."));
        assert!(d.was_waiting);
    }

    #[test]
    fn a_wait_that_would_stall_the_huddle_moves_instead() {
        let d = decide(&seat(Some("b"), json!({})), &both(Some(NOW + 10.0 * 60_000.0)), NOW, true, &clock);
        assert_eq!(d.step, AStep::Run(Some("default".into())));
        assert!(d.note.unwrap().ends_with("On account A for the rest of this huddle."));
    }

    #[test]
    fn no_other_account_leaves_it_to_the_board() {
        let list = vec![acct("default", "A", None, false), acct("b", "B", Some(NOW + 3.0 * 3_600_000.0), true)];
        let d = decide(&seat(Some("b"), json!({})), &list, NOW, false, &clock);
        assert_eq!((d.step, d.note), (AStep::Run(None), None));
    }
}
